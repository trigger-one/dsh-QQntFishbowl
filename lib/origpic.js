/**
 * 看图取原图：从 QQ 的图片缓存里找到聊天里那张图的原图。
 *
 * 聊天图片的气泡截图只有屏幕上那么点像素（群里一张聊天记录截图可能只有 200x150），
 * 视觉模型当然读不出小字。QQ 自己其实把原图缓存在
 *
 *   <Tencent Files>\<QQ号>\nt_qq\nt_data\Pic\<YYYY-MM>\Ori\<md5>.<ext>
 *
 * 这里只做「找候选、比形状、选一张」的纯逻辑；解码与指纹在驱动侧完成。目录本身由
 * account.js 按实际环境解析（不同机器的 Tencent Files 根目录并不固定），本文件不写死路径。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 只看最近 10 分钟落盘的候选：聊天里刚发的图，缓存写入时间就在附近。 */
export const PIC_WINDOW_MS = 10 * 60 * 1000;
/** 一次最多比对多少张候选，避免把整个 Pic 目录扫一遍（实测一个月几百个文件）。 */
export const MAX_CANDIDATES = 50;
/** 超过 5MB 的图直接退回截图：解码慢，GIF 还可能很大。 */
export const MAX_ORIGINAL_BYTES = 5 * 1024 * 1024;
/** 沿用表情的严格档：距离 ≤60 才算同一张图。 */
export const STRICT_FP = 60;
/** 还要领先第二名 ≥12，避免「同角色不同姿势」这类歧义匹配。 */
export const LEAD_FP = 12;
/** 气泡截图与原图的宽高比允许的偏差。 */
export const ASPECT_TOLERANCE = 0.05;

/** QQ 图片缓存在账号目录下的相对路径（文档与设置页提示共用）。 */
export const PIC_RELATIVE = path.join('nt_qq', 'nt_data', 'Pic');

/** 覆盖 [fromMs, toMs] 的月份键（本地时间，QQ 按月建目录）。 */
export function monthKeys(fromMs, toMs) {
  const keys = [];
  const start = new Date(Number(fromMs) || Date.now());
  const end = new Date(Math.max(Number(toMs) || Date.now(), start.getTime()));
  const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  while (cursor.getTime() <= end.getTime() && keys.length < 6) {
    keys.push(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`);
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return keys;
}

/** 目录名 → 内容指纹（Ori 是 <md5>.jpg，Thumb 是 <md5>_720.png）。 */
function candidateKey(file) {
  return path.basename(file, path.extname(file)).replace(/_\d+$/u, '').toLowerCase();
}

/**
 * 列出时间窗口内的候选原图。Ori 优先，同一张图的缩略图不重复参与比对。
 * @returns {Array<{path:string,bytes:number,mtimeMs:number,kind:'ori'|'thumb'}>}
 */
export function listPicCandidates(accountDir, { fromMs = Date.now() - PIC_WINDOW_MS, toMs = Date.now(), limit = MAX_CANDIDATES, maxBytes = MAX_ORIGINAL_BYTES } = {}) {
  const base = String(accountDir ?? '').trim();
  if (!base) return [];
  const from = Number(fromMs) || 0;
  const to = Math.max(from, Number(toMs) || Date.now()) + 60_000; // 允许 1 分钟的时钟误差
  const seen = new Set();
  const found = [];
  for (const month of monthKeys(from, to)) {
    for (const kind of ['ori', 'thumb']) {
      const dir = path.join(base, PIC_RELATIVE, month, kind === 'ori' ? 'Ori' : 'Thumb');
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const file = path.join(dir, entry.name);
        const key = candidateKey(file);
        if (!key || seen.has(key)) continue;
        let stat = null;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) continue;
        if (stat.mtimeMs < from || stat.mtimeMs > to) continue;
        seen.add(key);
        found.push({ path: file, bytes: stat.size, mtimeMs: stat.mtimeMs, kind });
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, Math.max(1, Number(limit) || MAX_CANDIDATES));
}

/** 宽高比是否同图（气泡截图可能被裁掉一点边，允许 5% 偏差）。 */
export function aspectAccepts(shotW, shotH, width, height, tolerance = ASPECT_TOLERANCE) {
  const sw = Number(shotW) || 0;
  const sh = Number(shotH) || 0;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (sw <= 0 || sh <= 0 || w <= 0 || h <= 0) return false;
  const ratio = w / h / (sw / sh);
  return Math.abs(ratio - 1) <= tolerance;
}

/**
 * 从驱动返回的候选里挑一张最像的原图。
 *
 * @param {{width:number,height:number}} shot 气泡截图的实际尺寸
 * @param {Array<{path:string,distance:number,w:number,h:number}>} results 驱动算好的指纹距离
 * @returns {{ok:boolean,best?:object,second?:object,reason:string,considered:number}}
 */
export function pickOriginal(shot, results, { strictFp = STRICT_FP, leadFp = LEAD_FP, tolerance = ASPECT_TOLERANCE } = {}) {
  const list = (Array.isArray(results) ? results : []).filter((item) => {
    if (!item || !item.path) return false;
    if (!Number.isFinite(Number(item.distance))) return false;
    return aspectAccepts(shot?.width, shot?.height, item.w, item.h, tolerance);
  });
  if (list.length === 0) return { ok: false, reason: '没有形状匹配的候选', considered: 0 };
  const sorted = [...list].sort((a, b) => Number(a.distance) - Number(b.distance));
  const best = sorted[0];
  const second = sorted[1] ?? null;
  if (Number(best.distance) > strictFp) {
    return { ok: false, best, second, reason: `最像的一张距离 ${Math.round(Number(best.distance))}，超过 ${strictFp}`, considered: list.length };
  }
  if (second && Number(second.distance) - Number(best.distance) < leadFp) {
    return { ok: false, best, second, reason: `与第二名只差 ${Math.round(Number(second.distance) - Number(best.distance))}，分不清`, considered: list.length };
  }
  return { ok: true, best, second, reason: '', considered: list.length };
}
