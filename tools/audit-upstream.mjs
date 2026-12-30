#!/usr/bin/env node
/**
 * 上游相似度审计（可复现）
 *
 * 目的：把 dsh-QQntFishbowl 自有源码与两个上游仓库（qq-bridge、dsh-qq）做文本相似度比对，
 * 证明「未发现大段逐字复制」这一结论可以独立复核，而不是只凭维护者口径。
 *
 * 方法（与 2026-11-29 历史审计同口径）：
 *   1. 下载两个上游仓库在**固定 commit** 下的 tarball（不依赖 git 客户端）；
 *   2. 只取 .js / .mjs / .ps1 文本文件；
 *   3. 以 8 个 token 为一组切 shingle（token 按非字母数字下划线切分）；
 *   4. 对每个自有文件，计算「被任一上游文件包含的比例」= 交集 shingle 数 / 自有 shingle 数；
 *   5. 输出逐文件最高命中，写 docs/UPSTREAM-AUDIT.md。
 *
 * 用法：
 *   node tools/audit-upstream.mjs                 # 用脚本内置的固定 commit
 *   node tools/audit-upstream.mjs --ref <sha>     # 临时覆盖（两个仓库都用同一 ref，仅调试用）
 *   node tools/audit-upstream.mjs --offline <dir> # 使用已解包的上游目录（目录内需含 qq-bridge/ 与 dsh-qq/）
 */

import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');

/** 固定 commit：2026-11-29 审计时两个仓库的 main 头（已用 GitHub API 核过，早于审计日且未再变动）。 */
const UPSTREAMS = [
  {
    name: 'qq-bridge',
    owner: 'Derpyu520',
    repo: 'qq-bridge',
    commit: '12e66d2cdbea1158c085e68c13e80e004989a099',
    date: '2026-11-18',
  },
  {
    name: 'dsh-qq',
    owner: 'h-D-ACE',
    repo: 'dsh-qq',
    commit: '170c0274eda51de8b0f7430712bcb047ed5b4cd3',
    date: '2026-11-02',
  },
];

const SHINGLE = 8;
const MIN_SHINGLES = 20;
const EXT = /\.(?:c|m)?js$|\.ps1$/;

const args = process.argv.slice(2);
const opt = { ref: '', offline: '' };
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--ref') opt.ref = args[++i] || '';
  else if (args[i] === '--offline') opt.offline = args[++i] || '';
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.audit') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function tokenize(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split(/[^A-Za-z0-9_$]+/)
    .filter(Boolean);
}

function shingles(text) {
  const toks = tokenize(text);
  const set = new Set();
  for (let i = 0; i + SHINGLE <= toks.length; i += 1) set.add(toks.slice(i, i + SHINGLE).join('\u0001'));
  return set;
}

function parseTar(buf) {
  const files = new Map();
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, ''), 8) || 0;
    const type = String.fromCharCode(header[156]);
    const full = prefix ? `${prefix}/${name}` : name;
    off += 512;
    if (type === '0' || type === '\0') files.set(full, buf.subarray(off, off + size));
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

function downloadTarball(up) {
  const url = `https://codeload.github.com/${up.owner}/${up.repo}/tar.gz/${opt.ref || up.commit}`;
  process.stderr.write(`[audit] 下载 ${up.name} @ ${opt.ref || up.commit}\n`);
  return fetch(url, { headers: { 'User-Agent': 'dsh-QQntFishbowl-audit' } }).then(async (res) => {
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return tryUnzip(Buffer.from(await res.arrayBuffer()));
  });
}

function tryUnzip(nodeBuf) {
  const unzipped = gunzipSync(nodeBuf);
  const files = parseTar(unzipped);
  const out = [];
  for (const [name, data] of files) {
    const rel = name.split('/').slice(1).join('/');
    if (!rel || !EXT.test(rel)) continue;
    out.push({ rel, text: data.toString('utf8') });
  }
  return out;
}

function readOfflineDir(name) {
  const dir = path.join(opt.offline, name);
  return walk(dir)
    .filter((f) => EXT.test(f))
    .map((f) => ({ rel: path.relative(dir, f).split(path.sep).join('/'), text: fs.readFileSync(f, 'utf8') }));
}

async function main() {
  const upstreams = [];
  for (const up of UPSTREAMS) {
    const files = opt.offline ? readOfflineDir(up.name) : await downloadTarball(up);
    upstreams.push({ ...up, files });
  }

  const ourFiles = walk(ROOT)
    .filter((f) => EXT.test(f) && !f.includes(`${path.sep}docs${path.sep}`))
    .map((f) => ({ rel: path.relative(ROOT, f).split(path.sep).join('/'), text: fs.readFileSync(f, 'utf8') }))
    .filter((f) => !f.rel.startsWith('.audit'));

  // 上游 shingle -> 文件表
  const index = new Map();
  const upstreamShingleCount = new Map();
  for (const up of upstreams) {
    for (const file of up.files) {
      const set = shingles(file.text);
      if (set.size < MIN_SHINGLES) continue;
      upstreamShingleCount.set(`${up.name}/${file.rel}`, set.size);
      for (const sh of set) {
        let list = index.get(sh);
        if (!list) { list = []; index.set(sh, list); }
        list.push(`${up.name}/${file.rel}`);
      }
    }
  }

  const rows = [];
  for (const file of ourFiles) {
    const set = shingles(file.text);
    if (set.size < MIN_SHINGLES) continue;
    const hits = new Map();
    for (const sh of set) {
      const list = index.get(sh);
      if (!list) continue;
      for (const key of list) hits.set(key, (hits.get(key) || 0) + 1);
    }
    let best = 0;
    let bestKey = '';
    for (const [key, n] of hits) {
      const ratio = n / set.size;
      if (ratio > best) { best = ratio; bestKey = key; }
    }
    rows.push({ file: file.rel, shingles: set.size, best, bestKey });
  }
  rows.sort((a, b) => b.best - a.best);

  const top = rows[0] || { best: 0, file: '-', bestKey: '-' };
  const prodTop = rows.filter((r) => !r.file.startsWith('tests/') && !r.file.startsWith('tools/'))[0] || top;
  const upFileCount = upstreams.reduce((n, up) => n + up.files.length, 0);

  const lines = [];
  lines.push('# 上游相似度审计报告');
  lines.push('');
  lines.push('> 本文件由 `node tools/audit-upstream.mjs` 生成，可独立复跑。');
  lines.push('');
  lines.push(`- 生成时间：${new Date().toISOString()}`);
  lines.push(`- 自有文件：${ourFiles.length} 个（.js/.mjs/.ps1，不含 docs）`);
  lines.push(`- 上游文件：${upFileCount} 个`);
  for (const up of upstreams) {
    lines.push(`  - ${up.name}：${up.owner}/${up.repo} @ \`${opt.ref || up.commit}\`${up.date ? `（${up.date}）` : ''}`);
  }
  lines.push(`- 方法：${SHINGLE} token shingle，「被某上游文件包含的比例」，≥${MIN_SHINGLES} shingle 的文件参与比对`);
  lines.push('');
  lines.push('## 结果');
  lines.push('');
  lines.push('| 自有文件 | 最高命中 | 命中的上游文件 |');
  lines.push('|---|---:|---|');
  for (const r of rows.slice(0, 20)) {
    lines.push(`| ${r.file} | ${(r.best * 100).toFixed(1)}% | ${r.bestKey || '-'} |`);
  }
  lines.push('');
  lines.push(`- 最高命中：**${(top.best * 100).toFixed(1)}%**（${top.file} ↔ ${top.bestKey || '-'}）`);
  lines.push(`- 生产代码最高命中（不含 tests/、tools/）：**${(prodTop.best * 100).toFixed(1)}%**（${prodTop.file} ↔ ${prodTop.bestKey || '-'}）`);
  lines.push(`- 命中 ≥ 3% 的自有文件：${rows.filter((r) => r.best >= 0.03).length} 个`);
  lines.push('');
  lines.push('## 说明');
  lines.push('');
  lines.push('文本相似度审计只能发现「逐字/近似逐字复制」，**不覆盖**改写后逐行照搬逻辑的情况。');
  lines.push('若发现某段代码确实来自上游，请按 THIRD_PARTY_NOTICES.md §5 联系维护者，我们会删除或改写为独立实现。');

  const report = lines.join('\n') + '\n';
  fs.writeFileSync(path.join(ROOT, 'docs', 'UPSTREAM-AUDIT.md'), report);
  process.stdout.write(report);
}

main().catch((err) => {
  console.error('[audit] 失败：', err.message);
  process.exit(1);
});
