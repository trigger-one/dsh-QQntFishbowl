/**
 * Sticker library membership.
 *
 * Two sources disagree by nature:
 *
 * - QQ's own folder (`Tencent Files\<uin>\nt_qq\nt_data\Emoji\personal_emoji\Ori`) holds every
 *   collected sticker at full resolution, keyed by the MD5 of its bytes, and **never shrinks**:
 *   unfavouriting a sticker in the client leaves the file behind.
 * - The 收藏表情 panel is what the account actually has right now, but it only paints small
 *   thumbnails and only the rows scrolled into view.
 *
 * Building the library from the folder alone therefore drifts: deleted favourites keep showing up
 * (2026-11-27: 51 files on disk, 38 stickers in the panel). The panel is the authority for
 * *membership*; the folder is the authority for *artwork*. This module joins them.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Correlation distance between two base64 16x16 fingerprints (mirrors QqD.Img.FpDistance). */
export const fpDistance = (a, b) => {
  if (!a || !b) return 1001;
  let va;
  let vb;
  try {
    va = Buffer.from(a, 'base64');
    vb = Buffer.from(b, 'base64');
  } catch {
    return 1001;
  }
  const n = Math.min(va.length, vb.length);
  if (!n) return 1001;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) {
    ma += va[i];
    mb += vb[i];
  }
  ma /= n;
  mb /= n;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    const da = va[i] - ma;
    const db = vb[i] - mb;
    dot += da * db;
    na += da * da;
    nb += db * db;
  }
  if (na <= 0 || nb <= 0) return 1001;
  const corr = Math.max(-1, Math.min(1, dot / Math.sqrt(na * nb)));
  return Math.round((1 - corr) * 250);
};

/**
 * Stable identifier for a panel cell that has no artwork file.
 *
 * The raw base64 fingerprint shifts by a character or two between scans (JPEG noise), so slicing it
 * created a brand-new entry - and lost its learned meaning - on every sync. Quantising a handful of
 * evenly spaced samples to 16 levels survives that noise.
 */
export function stableKey(fp) {
  if (!fp) return 'unknown';
  let bytes;
  try {
    bytes = Buffer.from(fp, 'base64');
  } catch {
    return 'unknown';
  }
  if (!bytes.length) return 'unknown';
  const out = [];
  for (let i = 0; i < 8; i += 1) {
    const at = Math.min(bytes.length - 1, Math.round((i * (bytes.length - 1)) / 7));
    out.push((bytes[at] >> 4).toString(16));
  }
  return out.join('');
}

/**
 * Joins the on-disk artwork with the current panel contents.
 *
 * @param {object} input
 * @param {Array<{id: string, file?: string, bytes?: number, mtime?: string, fp?: string}>} input.folderItems
 *        full-resolution files found in QQ's emoji folder (`id` = file hash).
 * @param {Array<{title?: string, fp?: string}>} input.panelCells
 *        cells currently in the 收藏表情 panel (title is the user-editable name).
 * @param {boolean} [input.authoritative] whether the panel scan covered the whole panel. Only a
 *        complete scan may drop items; a partial or failed scan keeps the folder's membership.
 * @param {number} [input.maxFp] fingerprint distance that still counts as the same artwork.
 * @returns {{items: Array, matched: number, dropped: number, unmatchedCells: Array, authoritative: boolean}}
 */
export function selectLibraryItems({
  folderItems = [],
  panelCells = [],
  authoritative = false,
  maxFp = 60,
  looseFp = 110,
  looseMargin = 20,
} = {}) {
  const files = (Array.isArray(folderItems) ? folderItems : [])
    .filter((item) => item && item.id)
    .map((item) => ({ ...item, hash: String(item.id).toLowerCase(), fp: String(item.fp ?? '') }));

  const cells = (Array.isArray(panelCells) ? panelCells : [])
    .filter((cell) => cell && (cell.fp || cell.title))
    .map((cell) => ({ title: String(cell.title ?? '').trim(), fp: String(cell.fp ?? '') }));

  /* No trustworthy panel scan: keep the folder as it is, exactly like before this change. */
  if (!authoritative || cells.length === 0) {
    return {
      items: files.map((item) => ({
        hash: item.hash,
        file: String(item.file ?? ''),
        bytes: Number(item.bytes) || 0,
        mtime: String(item.mtime ?? ''),
        fp: item.fp,
        title: '',
      })),
      matched: 0,
      dropped: 0,
      unmatchedCells: [],
      authoritative: false,
    };
  }

  const used = new Set();
  const items = [];
  const unmatchedCells = [];

  for (const cell of cells) {
    let best = null;
    let bestScore = 1001;
    let secondScore = 1001;
    if (cell.fp) {
      for (const item of files) {
        if (used.has(item.hash) || !item.fp) continue;
        const score = fpDistance(cell.fp, item.fp);
        if (score < bestScore) {
          secondScore = bestScore;
          bestScore = score;
          best = item;
        } else if (score < secondScore) {
          secondScore = score;
        }
      }
    }
    /*
     * Animated stickers and stickers QQ crops differently land in the 60..looseFp band. Accept
     * those only when the winner clearly leads the runner-up, exactly like the send side's
     * `fp-loose:` tier - a wrong attachment is worse than a thumbnail-less entry.
     */
    const looseOk = best && bestScore <= looseFp && secondScore - bestScore >= looseMargin;
    if (best && (bestScore <= maxFp || looseOk)) {
      used.add(best.hash);
      items.push({
        hash: best.hash,
        file: String(best.file ?? ''),
        bytes: Number(best.bytes) || 0,
        mtime: String(best.mtime ?? ''),
        fp: best.fp || cell.fp,
        title: cell.title,
        matchedBy: bestScore <= maxFp ? 'exact' : `loose:${bestScore}`,
      });
      continue;
    }
    /* A panel cell with no artwork on disk still belongs to the account: keep it, click-only. */
    if (cell.fp) {
      items.push({
        hash: `panel:${stableKey(cell.fp)}`,
        file: '',
        bytes: 0,
        mtime: '',
        fp: cell.fp,
        title: cell.title,
        panelOnly: true,
      });
    }
    unmatchedCells.push({ title: cell.title, best: bestScore });
  }

  return {
    items,
    matched: items.length - unmatchedCells.length,
    dropped: Math.max(0, files.length - used.size),
    unmatchedCells,
    authoritative: true,
  };
}

/**
 * One full library sync: scan the folder, scan the 我的收藏 panel, join them, cache thumbnails for
 * panel-only entries, and save. Shared by `POST /stickers/sync` and by the collect tool (so a
 * freshly collected sticker is judged by the panel - the account's own view - instead of by "did a
 * file show up within N seconds", which QQ's lazy disk flush made unreliable).
 *
 * A failed or partial panel scan never shrinks the library: the folder is kept as-is.
 *
 * @returns {Promise<{merged: {total: number, added: number}, dir: string, panel: number, partial: number,
 *   authoritative: boolean, titled: number, dropped: number, unmatched: Array}>}
 */
export async function syncStickerLibrary({ client, store, log = () => {}, dir = '' } = {}) {
  if (!client || !store) throw new Error('缺少 client / store');
  const scan = await client.scanEmoji(String(dir ?? ''));
  let panel = 0;
  let partial = 0;
  let usable = 0;
  let panelCells = [];
  try {
    const panelScan = await client.listStickers();
    panel = Number(panelScan.panel) || 0;
    partial = Number(panelScan.partial) || 0;
    panelCells = panelScan.items;
  } catch (panelError) {
    log('debug', `跳过面板扫描：${panelError?.message ?? panelError}`);
  }
  usable = Array.isArray(panelCells) ? panelCells.filter((cell) => cell && cell.fp).length : 0;
  partial = Math.max(partial, Math.max(0, panel - usable));
  const authoritative = panel > 0 && partial === 0 && usable > 0;
  const picked = selectLibraryItems({ folderItems: scan.items, panelCells, authoritative });
  /*
   * Panel-only entries are identified by a truncated fingerprint, and that truncation shifts by a
   * character or two between scans (JPEG noise), which would create a fresh entry - and lose its
   * learned meaning - on every sync. Re-attach them to the previous panel-only entry with the
   * closest fingerprint so the hash stays put.
   */
  const previous = store.listStickers();
  const previousPanelOnly = previous.filter((item) => item.panelOnly && item.fp);
  const claimed = new Set(picked.items.map((item) => item.hash));
  for (const item of picked.items) {
    if (!item.panelOnly) continue;
    if (previous.some((old) => old.hash === item.hash)) continue;
    let best = null;
    let bestScore = 41;
    for (const old of previousPanelOnly) {
      if (claimed.has(old.hash)) continue;
      const score = fpDistance(old.fp, item.fp);
      if (score < bestScore) {
        bestScore = score;
        best = old;
      }
    }
    if (!best) continue;
    claimed.delete(item.hash);
    item.hash = best.hash;
    claimed.add(item.hash);
  }
  /*
   * Panel-only entries have no artwork on disk, so nothing would show in the library. Grab a small
   * crop of the cell as a thumbnail (only once per entry - it is cached in state).
   */
  const thumbDir = path.join(store.dir, 'panel-thumbs');
  for (const item of picked.items) {
    if (!item.panelOnly || item.thumb) continue;
    const previousThumb = previous.find((old) => old.hash === item.hash)?.thumb;
    if (previousThumb) {
      item.thumb = previousThumb;
      continue;
    }
    try {
      const shot = await client.cellImage({ fp: item.fp, title: item.title });
      if (!shot?.png) continue;
      mkdirSync(thumbDir, { recursive: true });
      const name = String(item.hash).replace(/[^\w.-]+/g, '_');
      const file = path.join(thumbDir, `${name}.png`);
      writeFileSync(file, Buffer.from(shot.png, 'base64'));
      item.thumb = file;
    } catch (error) {
      log('debug', `取不到「${item.title}」的缩略图：${error?.message ?? error}`);
    }
  }
  const merged = store.syncStickers(picked.items, scan.dir);
  const titled = picked.items.filter((item) => String(item.title ?? '').trim()).length;
  const droppedNote = picked.dropped ? `，跳过已不在收藏里的 ${picked.dropped} 张旧图` : '';
  const unmatchedNote = picked.unmatchedCells.length
    ? `，${picked.unmatchedCells.length} 张只在面板里有（原图未找到）`
    : '';
  if (!authoritative) {
    log('warn', `表情库按目录同步（面板扫描不完整：panel=${panel} usable=${usable} partial=${partial}），这一轮不会删任何旧图`);
  }
  log(
    'info',
    `表情库同步完成：面板 ${panel} 张（可用 ${usable}）/ 目录 ${scan.total} 张，库内 ${merged.total} 张（新增 ${merged.added}）${droppedNote}${unmatchedNote}`,
  );
  return {
    merged,
    dir: scan.dir,
    panel,
    usable,
    partial,
    authoritative: picked.authoritative,
    titled,
    dropped: picked.dropped,
    unmatched: picked.unmatchedCells.slice(0, 20),
  };
}
