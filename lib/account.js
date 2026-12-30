/**
 * Account binding and per-account data folders.
 *
 * The plugin keeps everything it knows about a chat — transcript, sticker library, people
 * table, persona, tasks — inside `accounts/<QQ号>/`. That number is the only stable identity QQ
 * gives us: nicknames change, group names change, and the same plugin may be pointed at a
 * different QQ account tomorrow.
 *
 * How the number is learned (no password is ever stored or typed by the plugin):
 *
 * 1. QQNT writes every account's data under `<Documents>\Tencent Files\<QQ号>\nt_qq\nt_data`.
 *    The folder that is being written *right now* is the logged-in account, so "most recently
 *    written" picks it. This works offline and needs no UI.
 * 2. As a confirmation, the UI Automation driver opens the account's own profile card and reads
 *    the QQ number off it. A disagreement between (1) and (2) is reported instead of silently
 *    moving data around.
 *
 * Nothing here talks to QQ; it only reads the file system (and, in the driver, the UI).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const SETTINGS_FILE = 'settings.json';
export const ACCOUNTS_DIR = 'accounts';
/** Where data lives until an account is known (QQ not logged in yet). */
export const PENDING_ACCOUNT = '_pending';
/** "Written in the last N ms" counts as the live account. A running QQ touches these files constantly. */
export const FRESH_MS = 10 * 60_000;

/** Files/folders that belong to an account and are moved into `accounts/<uin>/`. */
export const PER_ACCOUNT_ENTRIES = [
  'config.json',
  'state.json',
  'chats',
  'stickers',
  'panel-thumbs',
  'shots',
  'plugin.log',
  'boot-error.log',
];

export function defaultSettings() {
  return {
    version: 1,
    activeUin: '',
    accounts: {},
    // Only the optional Tencent Files override survives: the plugin never launches QQ and never
    // stores a password, so there is no install directory to remember.
    ntqq: { tencentFiles: '' },
    migratedAt: '',
    note: '',
  };
}

export function settingsPath(root) {
  return path.join(root, SETTINGS_FILE);
}

export function readSettings(root) {
  const file = settingsPath(root);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return defaultSettings();
    return {
      ...defaultSettings(),
      ...raw,
      accounts: raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {},
      // Older settings carried `installDir` / `launchMode` / `exe` from the "let the plugin start
      // QQ" experiment. Keep only what still has a meaning so the file stops advertising them.
      ntqq: { tencentFiles: String(raw.ntqq?.tencentFiles ?? '') },
    };
  } catch {
    return defaultSettings();
  }
}

export function writeSettings(root, settings) {
  fs.mkdirSync(root, { recursive: true });
  const file = settingsPath(root);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return settings;
}

export function updateSettings(root, patch) {
  const next = { ...readSettings(root), ...(patch ?? {}) };
  if (patch?.accounts) next.accounts = { ...patch.accounts };
  if (patch?.ntqq) next.ntqq = { ...readSettings(root).ntqq, ...patch.ntqq };
  return writeSettings(root, next);
}

export function normalizeUin(value) {
  const digits = String(value ?? '').replace(/\D+/g, '');
  return /^\d{5,12}$/.test(digits) ? digits : '';
}

export function accountDir(root, uin) {
  return path.join(root, ACCOUNTS_DIR, normalizeUin(uin) || PENDING_ACCOUNT);
}

export function accountPaths(root, uin) {
  const dir = accountDir(root, uin);
  return {
    dir,
    config: path.join(dir, 'config.json'),
    state: path.join(dir, 'state.json'),
    chats: path.join(dir, 'chats'),
    stickers: path.join(dir, 'stickers'),
    thumbs: path.join(dir, 'panel-thumbs'),
    accountFile: path.join(dir, 'account.json'),
    log: path.join(dir, 'plugin.log'),
  };
}

/**
 * Where "Documents" actually is. Users move it (this machine has it on D:), so the registry is
 * the authority and the obvious environment paths are only a fallback.
 */
export function documentsDirs() {
  const out = [];
  try {
    const res = spawnSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
      '/v',
      'Personal',
    ], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const text = String(res?.stdout ?? '');
    const match = text.match(/Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
    if (match) {
      const raw = match[1].trim();
      const expanded = raw
        .replace(/%USERPROFILE%/gi, process.env.USERPROFILE ?? os.homedir())
        .replace(/%([A-Z_]+)%/gi, (all, name) => process.env[name] ?? all);
      if (expanded) out.push(expanded);
    }
  } catch {
    /* registry lookups are best-effort */
  }
  const home = process.env.USERPROFILE || os.homedir();
  out.push(path.join(home, 'Documents'), path.join(home, 'OneDrive', 'Documents'), path.join(home, '文档'));
  return [...new Set(out.filter(Boolean))];
}

/** Candidate `Tencent Files` roots, honouring an explicit override from the settings page. */
export function tencentFilesRoots({ override = '' } = {}) {
  const roots = [];
  const looksRight = (dir) => {
    const base = path.basename(dir).toLowerCase();
    if (base === 'tencent files') return true;
    // A copied/renamed folder is fine too, as long as it directly holds account folders.
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).some((entry) =>
        entry.isDirectory() && normalizeUin(entry.name) && fs.existsSync(path.join(dir, entry.name, 'nt_qq', 'nt_data')));
    } catch {
      return false;
    }
  };
  const add = (p, bucket = roots) => {
    const dir = String(p ?? '').trim();
    if (!dir) return;
    // Accept either `Tencent Files`, one account folder inside it, or something a level above.
    const candidates = [dir, path.dirname(dir), path.join(dir, 'Tencent Files')];
    for (const item of candidates) {
      if (!item || !fs.existsSync(item)) continue;
      if (looksRight(item)) bucket.push(item);
    }
  };
  // An explicit path from the settings page wins outright — even when it currently holds no
  // account at all (QQ not logged in yet). Silently also scanning Documents would make "auto
  // pick" unpredictable and could bind the wrong account.
  if (String(override ?? '').trim()) {
    const explicit = [];
    add(override, explicit);
    return [...new Set(explicit)];
  }
  for (const docs of documentsDirs()) add(path.join(docs, 'Tencent Files'));
  return [...new Set(roots)];
}

function maxWriteTime(dir, budget = { left: 400 }) {
  let newest = 0;
  const stack = [{ dir, depth: 0 }];
  while (stack.length && budget.left > 0) {
    const { dir: current, depth } = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      budget.left -= 1;
      if (budget.left <= 0) break;
      const full = path.join(current, entry.name);
      try {
        const stat = fs.statSync(full);
        const stamp = stat.mtimeMs;
        if (stamp > newest) newest = stamp;
        if (entry.isDirectory() && depth < 2) stack.push({ dir: full, depth: depth + 1 });
      } catch {
        /* a file can disappear between readdir and stat */
      }
    }
  }
  return newest;
}

/**
 * QQ accounts that have data on this machine, newest first. Only NTQQ layouts are accepted
 * (`nt_qq\nt_data`), which conveniently excludes the legacy QQ client's folders.
 */
export function scanAccounts({ override = '', budget = 400 } = {}) {
  const found = [];
  const seen = new Set();
  for (const root of tencentFilesRoots({ override })) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const uin = normalizeUin(entry.name);
      if (!uin || seen.has(uin)) continue;
      const dataDir = path.join(root, entry.name, 'nt_qq', 'nt_data');
      if (!fs.existsSync(dataDir)) continue;
      seen.add(uin);
      found.push({
        uin,
        dir: path.join(root, entry.name),
        dataDir,
        latestMs: maxWriteTime(dataDir, { left: budget }),
      });
    }
  }
  return found.sort((a, b) => b.latestMs - a.latestMs);
}

/**
 * 某个 QQ 号在本机的账号目录（`<Tencent Files>\<uin>`），找不到时返回空串。
 * 只用于只读地找 QQ 自己缓存的原图；找不到就由调用方退回截图。
 */
export function accountFilesDir(uin, { override = '', budget = 120 } = {}) {
  const key = normalizeUin(uin);
  if (!key) return '';
  const hit = scanAccounts({ override, budget }).find((item) => item.uin === key);
  return hit ? hit.dir : '';
}

/**
 * Which account is logged in right now?
 *
 * A running QQNT keeps writing `nt_data`, so "written within FRESH_MS" is a reliable signal.
 * When several accounts look alive (two windows, or one just logged out), the newest wins — the
 * user asked for automatic selection — and the rest are returned for the UI to show.
 */
export function pickActiveAccount(accounts, { now = Date.now(), freshMs = FRESH_MS } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const fresh = list.filter((item) => item.latestMs && now - item.latestMs <= freshMs);
  const pool = fresh.length ? fresh : list.filter((item) => item.latestMs);
  if (!pool.length) return { account: null, fresh: [], others: [], reason: '没有找到任何 QQNT 账号数据' };
  pool.sort((a, b) => b.latestMs - a.latestMs);
  const account = pool[0];
  return {
    account,
    fresh,
    others: pool.slice(1),
    reason: fresh.length
      ? `最近写入：${new Date(account.latestMs).toLocaleString('zh-CN')}`
      : `没有近期活动，取最近一次登录：${new Date(account.latestMs).toLocaleString('zh-CN')}`,
  };
}

/** Create `accounts/<uin>/` and record what we know about it. Idempotent. */
export function ensureAccountDir(root, uin, info = {}) {
  const paths = accountPaths(root, uin);
  fs.mkdirSync(paths.dir, { recursive: true });
  let previous = {};
  try {
    previous = JSON.parse(fs.readFileSync(paths.accountFile, 'utf8'));
  } catch {
    previous = {};
  }
  const now = new Date().toISOString();
  const next = {
    ...previous,
    ...info,
    uin: normalizeUin(uin),
    firstSeen: previous.firstSeen ?? now,
    lastSeen: now,
  };
  fs.writeFileSync(paths.accountFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { paths, info: next };
}

/**
 * 旧布局合并（A12）的完整复制 / 校验 / 冲突留档工具。
 *
 * 规则：不再按 mtime 覆盖。目标（accounts/<uin>/）是活动数据；旧布局里的源只在
 * "目标不存在"或"内容完全相同（去重）"时被消费。目标存在且内容不同时，目标不动、
 * 源完整复制到 `backup/conflicts-<时间戳>/` 并逐文件 SHA-256 校验，随后把冲突写入
 * `backup/conflicts.json`，校验或记录失败时源保持原样。
 */
const HASH_CHUNK_BYTES = 1024 * 1024;

function errorText(error) {
  return String(error?.message ?? error);
}

function existsEntry(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function statType(stat) {
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'dir';
  if (stat.isSymbolicLink()) return 'symlink';
  return 'other';
}

/** 流式 SHA-256，避免把大文件整个读进内存。 */
function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** 目录树的稳定清单：相对路径 + 类型 + 大小 + 内容 hash（不跟随符号链接）。 */
function treeEntries(dir, prefix = '') {
  const out = [];
  const children = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const child of children) {
    const rel = prefix ? `${prefix}/${child.name}` : child.name;
    const full = path.join(dir, child.name);
    if (child.isSymbolicLink()) {
      out.push({ rel, type: 'symlink', link: fs.readlinkSync(full) });
    } else if (child.isDirectory()) {
      out.push({ rel, type: 'dir' });
      out.push(...treeEntries(full, rel));
    } else if (child.isFile()) {
      const stat = fs.statSync(full);
      out.push({ rel, type: 'file', size: stat.size, hash: sha256File(full) });
    } else {
      out.push({ rel, type: 'other' });
    }
  }
  return out;
}

/** 冲突记录里用的两侧指纹：type/size/hash/mtime。 */
function entryFingerprint(target) {
  const stat = fs.lstatSync(target);
  const type = statType(stat);
  const base = {
    type,
    size: stat.size,
    hash: '',
    hashAlgorithm: 'sha256',
    mtimeMs: stat.mtimeMs,
    mtime: new Date(stat.mtimeMs).toISOString(),
  };
  if (type === 'file') return { ...base, hash: sha256File(target) };
  if (type === 'symlink') {
    const link = fs.readlinkSync(target);
    return { ...base, size: Buffer.byteLength(link), hash: sha256Text(link), link };
  }
  if (type === 'dir') {
    const entries = treeEntries(target);
    let size = 0;
    let files = 0;
    const lines = entries.map((entry) => {
      if (entry.type === 'file') {
        size += entry.size;
        files += 1;
        return `f:${entry.rel}:${entry.size}:${entry.hash}`;
      }
      if (entry.type === 'dir') return `d:${entry.rel}`;
      if (entry.type === 'symlink') return `l:${entry.rel}:${sha256Text(entry.link)}`;
      return `o:${entry.rel}`;
    });
    return { ...base, size, files, hash: sha256Text(lines.join('\n')) };
  }
  return base;
}

/**
 * 逐文件校验 `from` 与 `to` 内容完全一致。任何读取失败都算校验失败（调用方据此保留源）。
 */
function verifyCopy(from, to) {
  let fromStat;
  let toStat;
  try {
    fromStat = fs.lstatSync(from);
  } catch (error) {
    return { ok: false, error: `无法读取源：${errorText(error)}` };
  }
  try {
    toStat = fs.lstatSync(to);
  } catch (error) {
    return { ok: false, error: `复制结果不存在：${errorText(error)}` };
  }
  try {
    const fromType = statType(fromStat);
    const toType = statType(toStat);
    if (fromType !== toType) return { ok: false, error: `类型不一致（源 ${fromType}，目标 ${toType}）` };
    if (fromType === 'symlink') {
      return fs.readlinkSync(from) === fs.readlinkSync(to)
        ? { ok: true }
        : { ok: false, error: '符号链接目标不一致' };
    }
    if (fromType === 'dir') {
      const sourceEntries = treeEntries(from);
      const targetEntries = treeEntries(to);
      if (sourceEntries.length !== targetEntries.length) {
        return {
          ok: false,
          error: `目录条目数量不一致（源 ${sourceEntries.length}，目标 ${targetEntries.length}）`,
        };
      }
      for (let index = 0; index < sourceEntries.length; index += 1) {
        const expected = sourceEntries[index];
        const actual = targetEntries[index];
        if (expected.rel !== actual.rel || expected.type !== actual.type) {
          return { ok: false, error: `目录内容不一致：${expected.rel}` };
        }
        if (expected.type === 'file' && (expected.size !== actual.size || expected.hash !== actual.hash)) {
          return { ok: false, error: `文件内容不一致：${expected.rel}` };
        }
        if (expected.type === 'symlink' && expected.link !== actual.link) {
          return { ok: false, error: `符号链接不一致：${expected.rel}` };
        }
        if (expected.type === 'other') return { ok: false, error: `不支持校验的条目类型：${expected.rel}` };
      }
      return { ok: true };
    }
    if (fromType !== 'file') return { ok: false, error: `不支持校验的条目类型：${fromType}` };
    if (fromStat.size !== toStat.size) {
      return { ok: false, error: `文件大小不一致（源 ${fromStat.size}，目标 ${toStat.size}）` };
    }
    return sha256File(from) === sha256File(to) ? { ok: true } : { ok: false, error: '文件内容 SHA-256 不一致' };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

function cleanupEntry(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* 半截副本不能留在那里被当成完整备份；清不掉时由校验失败的报告兜底 */
  }
}

/** 完整复制（不截断）一个文件、目录或符号链接。 */
function copyEntry(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    force: true,
    errorOnExist: false,
    dereference: false,
    verbatimSymlinks: true,
  });
  if (!existsEntry(to)) throw new Error('复制完成但目标不存在');
}

/** 复制 + 逐字节检查；失败时清掉半截副本并返回原因，源文件保持原样。 */
function copyVerified(from, to) {
  try {
    copyEntry(from, to);
  } catch (error) {
    cleanupEntry(to);
    return { ok: false, error: `复制失败：${errorText(error)}` };
  }
  const verified = verifyCopy(from, to);
  if (!verified.ok) {
    cleanupEntry(to);
    return { ok: false, error: `校验失败：${verified.error}` };
  }
  return { ok: true };
}

/** 删除源并确认确实删掉了；用于改名/跨设备复制校验/去重/冲突备份成功之后。 */
function removeSourceVerified(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
  if (existsEntry(target)) return { ok: false, error: '删除后源仍然存在' };
  return { ok: true };
}

/**
 * `rename` 失败（跨设备 / 被占用）时退化为 复制 → 校验 → 删源。
 * 复制或校验失败时不删源；校验通过但删源失败时两侧都保留，并返回失败交给上层记录。
 */
function rawMove(from, to) {
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
  } catch (error) {
    return { ok: false, error: `无法创建目标目录：${errorText(error)}` };
  }
  // Windows 的 rename 会覆盖已存在的目标；只有确认目标不存在才允许改名。
  if (existsEntry(to)) return { ok: false, error: '目标已存在，拒绝覆盖' };
  try {
    fs.renameSync(from, to);
    if (!existsEntry(to) || existsEntry(from)) {
      return { ok: false, error: '改名后状态异常：目标不存在或源仍然存在' };
    }
    return { ok: true };
  } catch (renameError) {
    if (existsEntry(to)) return { ok: false, error: `目标已存在，拒绝覆盖：${errorText(renameError)}` };
    const copied = copyVerified(from, to);
    if (!copied.ok) return { ok: false, error: `改名失败且复制校验未通过：${copied.error}` };
    const removed = removeSourceVerified(from);
    if (!removed.ok) return { ok: false, error: `复制已校验但删除源失败：${removed.error}` };
    return { ok: true };
  }
}

function makeUniqueDir(parent, base) {
  fs.mkdirSync(parent, { recursive: true });
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const dir = path.join(parent, attempt === 0 ? base : `${base}-${attempt + 1}`);
    try {
      fs.mkdirSync(dir);
      return dir;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`无法创建唯一目录：${path.join(parent, base)}`);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    cleanupEntry(tmp);
    throw error;
  }
}

function readConflictsLog(file, tag, errors) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, updatedAt: '', conflicts: [] };
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { version: 1, updatedAt: '', conflicts: parsed };
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.conflicts)) {
      return {
        version: Number(parsed.version) || 1,
        updatedAt: String(parsed.updatedAt ?? ''),
        conflicts: parsed.conflicts,
      };
    }
    throw new Error('顶层结构不是数组或 { conflicts: [...] }');
  } catch (error) {
    // 解析不了也不能直接覆盖旧记录：先另存，再开新文件。
    const broken = `${file}.broken-${tag}`;
    try {
      fs.renameSync(file, broken);
    } catch (renameError) {
      throw new Error(`conflicts.json 解析失败（${errorText(error)}），且无法另存为 ${broken}：${errorText(renameError)}`);
    }
    errors?.push({
      path: 'backup/conflicts.json',
      stage: 'read-conflicts',
      error: `${errorText(error)}；原文件已另存为 ${broken}`,
    });
    return { version: 1, updatedAt: '', conflicts: [] };
  }
}

function conflictBackupDir(ctx) {
  if (ctx.conflictDir) return ctx.conflictDir;
  const dir = makeUniqueDir(path.join(ctx.root, 'backup'), `conflicts-${ctx.tag}`);
  ctx.conflictDir = dir;
  return dir;
}

/** 追加一条冲突记录并原子落盘；落盘失败时内存里也不提交该条。 */
function appendConflictRecord(ctx, record) {
  try {
    if (!ctx.conflictsLog) {
      ctx.conflictsLog = readConflictsLog(ctx.conflictsFile, ctx.tag, ctx.errors);
    }
    const next = {
      ...ctx.conflictsLog,
      version: Number(ctx.conflictsLog.version) || 1,
      updatedAt: new Date().toISOString(),
      conflicts: [...ctx.conflictsLog.conflicts, record],
    };
    writeJsonAtomic(ctx.conflictsFile, next);
    ctx.conflictsLog = next;
    ctx.conflicts.push(record);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

function removeDedupedSource(from, rel, ctx, outcome) {
  const removed = removeSourceVerified(from);
  if (removed.ok) {
    outcome.sourceRemoved = true;
    outcome.targetTouched = true;
    outcome.progressed = true;
    return;
  }
  outcome.failed = true;
  ctx.errors.push({ path: rel, stage: 'remove-deduped-source', error: removed.error });
}

/**
 * 目标存在且内容不同：目标（活动数据）保持原样，源完整复制到冲突备份并记录。
 * 只有备份校验通过且冲突记录落盘成功后，才删除源；任何一步失败都保留源。
 */
function keepConflictBackup(from, to, rel, srcStat, dstStat, ctx, outcome) {
  let sourceFingerprint;
  try {
    sourceFingerprint = entryFingerprint(from);
  } catch (error) {
    outcome.failed = true;
    ctx.errors.push({ path: rel, stage: 'fingerprint-source', error: errorText(error) });
    return outcome;
  }
  let targetFingerprint;
  try {
    targetFingerprint = entryFingerprint(to);
  } catch (error) {
    targetFingerprint = {
      type: statType(dstStat),
      size: dstStat.size,
      hash: '',
      hashAlgorithm: 'sha256',
      mtimeMs: dstStat.mtimeMs,
      mtime: new Date(dstStat.mtimeMs).toISOString(),
      error: errorText(error),
    };
  }
  let conflictDir;
  try {
    conflictDir = conflictBackupDir(ctx);
  } catch (error) {
    outcome.failed = true;
    ctx.errors.push({ path: rel, stage: 'create-conflict-dir', error: errorText(error) });
    return outcome;
  }
  const backupPath = path.join(conflictDir, ...rel.split('/'));
  const copied = copyVerified(from, backupPath);
  if (!copied.ok) {
    outcome.failed = true;
    ctx.errors.push({ path: rel, stage: 'conflict-backup', error: copied.error, backupPath });
    return outcome;
  }
  let backupFingerprint = null;
  try {
    backupFingerprint = entryFingerprint(backupPath);
  } catch {
    /* 备份已通过内容校验；指纹只用于排查，拿不到不影响保留双方 */
  }
  const record = {
    at: new Date().toISOString(),
    uin: ctx.uin,
    path: rel,
    sourcePath: from,
    targetPath: to,
    kept: 'target',
    reason:
      sourceFingerprint.type !== targetFingerprint.type
        ? `类型不同（源 ${sourceFingerprint.type}，目标 ${targetFingerprint.type}）`
        : '内容不同',
    backupPath,
    backupVerified: true,
    source: sourceFingerprint,
    target: targetFingerprint,
    ...(backupFingerprint ? { backup: backupFingerprint } : {}),
  };
  const recorded = appendConflictRecord(ctx, record);
  if (!recorded.ok) {
    outcome.failed = true;
    ctx.errors.push({ path: rel, stage: 'record-conflict', error: recorded.error, backupPath });
    return outcome;
  }
  outcome.hadConflict = true;
  outcome.progressed = true;
  const removed = removeSourceVerified(from);
  if (removed.ok) {
    outcome.sourceRemoved = true;
    outcome.targetTouched = true;
  } else {
    outcome.failed = true;
    ctx.errors.push({ path: rel, stage: 'remove-conflict-source', error: removed.error, backupPath });
  }
  return outcome;
}

/**
 * 递归合并一条旧布局条目：
 * - 目标不存在：安全改名，跨设备时 copy → 校验 → 删源；
 * - 两边都是目录：逐项递归；
 * - 两边文件内容相同：去重，删源；
 * - 其余不同：保留目标 + 源进冲突备份。
 * 返回值只报告事实（源是否已消费、是否发生冲突、是否失败），由 `migrateLegacy` 归类。
 */
function mergePath(from, to, rel, ctx) {
  const outcome = {
    sourceRemoved: false,
    targetTouched: false,
    hadConflict: false,
    failed: false,
    progressed: false,
  };
  let srcStat;
  try {
    srcStat = fs.lstatSync(from);
  } catch (error) {
    outcome.failed = true;
    ctx.errors.push({ path: rel, stage: 'inspect-source', error: errorText(error) });
    return outcome;
  }
  let dstStat = null;
  try {
    dstStat = fs.lstatSync(to);
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      // 目标存在与否无法确认时宁可不动：不能把"读不到"当成"不存在"去覆盖。
      outcome.failed = true;
      ctx.errors.push({ path: rel, stage: 'inspect-target', error: errorText(error) });
      return outcome;
    }
    dstStat = null;
  }

  // 目标不存在：安全移动（改名，或跨设备复制-校验-删源）。
  if (!dstStat) {
    const moved = rawMove(from, to);
    if (moved.ok) {
      outcome.sourceRemoved = true;
      outcome.targetTouched = true;
      outcome.progressed = true;
    } else {
      outcome.failed = true;
      ctx.errors.push({ path: rel, stage: 'move', error: moved.error });
    }
    return outcome;
  }

  const srcType = statType(srcStat);
  const dstType = statType(dstStat);

  if (srcType === 'dir' && dstType === 'dir') {
    let children;
    try {
      children = fs.readdirSync(from);
    } catch (error) {
      outcome.failed = true;
      ctx.errors.push({ path: rel, stage: 'read-source-dir', error: errorText(error) });
      return outcome;
    }
    for (const child of children) {
      const childRel = rel ? `${rel}/${child}` : child;
      const sub = mergePath(path.join(from, child), path.join(to, child), childRel, ctx);
      if (sub.hadConflict) outcome.hadConflict = true;
      if (sub.failed) outcome.failed = true;
      if (sub.progressed) outcome.progressed = true;
      if (sub.targetTouched) outcome.targetTouched = true;
      if (sub.sourceRemoved) outcome.progressed = true;
    }
    let remaining;
    try {
      remaining = fs.readdirSync(from);
    } catch (error) {
      outcome.failed = true;
      ctx.errors.push({ path: rel, stage: 'read-source-dir-after', error: errorText(error) });
      return outcome;
    }
    if (remaining.length === 0) {
      try {
        fs.rmdirSync(from);
        outcome.sourceRemoved = true;
      } catch (error) {
        outcome.failed = true;
        ctx.errors.push({ path: rel, stage: 'remove-source-dir', error: errorText(error) });
      }
    } else {
      // 目录里有没处理完的条目：保留源目录，下一次启动继续。
      outcome.failed = true;
    }
    return outcome;
  }

  if (srcType === 'file' && dstType === 'file') {
    if (srcStat.size === dstStat.size) {
      let same;
      try {
        same = sha256File(from) === sha256File(to);
      } catch (error) {
        outcome.failed = true;
        ctx.errors.push({ path: rel, stage: 'compare-files', error: errorText(error) });
        return outcome;
      }
      if (same) {
        removeDedupedSource(from, rel, ctx, outcome);
        return outcome;
      }
    }
    return keepConflictBackup(from, to, rel, srcStat, dstStat, ctx, outcome);
  }

  if (srcType === 'symlink' && dstType === 'symlink') {
    let same;
    try {
      same = fs.readlinkSync(from) === fs.readlinkSync(to);
    } catch (error) {
      outcome.failed = true;
      ctx.errors.push({ path: rel, stage: 'compare-symlinks', error: errorText(error) });
      return outcome;
    }
    if (same) {
      removeDedupedSource(from, rel, ctx, outcome);
      return outcome;
    }
    return keepConflictBackup(from, to, rel, srcStat, dstStat, ctx, outcome);
  }

  return keepConflictBackup(from, to, rel, srcStat, dstStat, ctx, outcome);
}

/**
 * Move the pre-`accounts/` layout into `accounts/<uin>/`.
 *
 * Order matters: every legacy entry is first *copied* (in full, SHA-256 verified) to a timestamped
 * backup, then merged into the account folder. A half-finished migration therefore still leaves a
 * readable backup behind. The destination is active data: it is never replaced by a legacy file
 * based on mtime; differing content is kept on both sides (target untouched, source copied to
 * `backup/conflicts-<tag>/` and recorded in `backup/conflicts.json`) and the source is only deleted
 * after that copy and record have both been verified.
 *
 * `moved` keeps its old meaning of "the source has been consumed from the old layout" (merged,
 * deduplicated, or moved to a conflict backup). `conflicts` / `conflicted` / `partial` / `errors`
 * are additive; any failure leaves the source in place so the next start retries.
 */
export function migrateLegacy(root, uin, { entries = PER_ACCOUNT_ENTRIES, keepBackup = true } = {}) {
  const target = accountDir(root, uin);
  const conflictsFile = path.join(root, 'backup', 'conflicts.json');
  const result = {
    moved: [],
    copied: [],
    skipped: [],
    // 新增字段（旧字段 moved/copied/skipped/backupDir/empty 保持类型与含义兼容）：
    // conflicts: 本次写入 conflicts.json 的冲突记录；conflicted: 发生冲突的条目名；
    // partial: 源仍有残留但已部分处理的条目；errors: 任何失败步骤（源一律保留）。
    conflicts: [],
    conflicted: [],
    partial: [],
    errors: [],
    backupDir: '',
    conflictDir: '',
    conflictsFile,
    empty: false,
  };
  const tag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  const present = entries.filter((name) => existsEntry(path.join(root, name)));
  if (!present.length) {
    result.empty = true;
    return result;
  }

  let eligible = present;
  if (keepBackup) {
    let backupDir;
    try {
      backupDir = makeUniqueDir(path.join(root, 'backup'), `legacy-${tag}`);
    } catch (error) {
      // 连备份目录都建不出来：不迁移、不删任何源。
      result.errors.push({ path: 'backup', stage: 'create-backup-dir', error: errorText(error) });
      result.skipped.push(...present);
      return result;
    }
    result.backupDir = backupDir;
    const failedBackup = new Set();
    for (const name of present) {
      const copied = copyVerified(path.join(root, name), path.join(backupDir, name));
      if (copied.ok) {
        result.copied.push(name);
      } else {
        failedBackup.add(name);
        result.errors.push({ path: name, stage: 'backup', error: copied.error, backupDir });
      }
    }
    eligible = present.filter((name) => !failedBackup.has(name));
    result.skipped.push(...present.filter((name) => failedBackup.has(name)));
    if (!eligible.length) return result;
  }

  try {
    fs.mkdirSync(target, { recursive: true });
  } catch (error) {
    result.errors.push({ path: target, stage: 'create-target-dir', error: errorText(error) });
    result.skipped.push(...eligible);
    return result;
  }

  const ctx = {
    root,
    uin: normalizeUin(uin) || PENDING_ACCOUNT,
    tag,
    conflictsFile,
    conflictDir: '',
    conflictsLog: null,
    conflicts: result.conflicts,
    errors: result.errors,
  };

  for (const name of eligible) {
    let outcome;
    try {
      outcome = mergePath(path.join(root, name), path.join(target, name), name, ctx);
    } catch (error) {
      outcome = { sourceRemoved: false, targetTouched: false, hadConflict: false, failed: true, progressed: false };
      ctx.errors.push({ path: name, stage: 'unexpected', error: errorText(error) });
    }
    if (outcome.hadConflict && !result.conflicted.includes(name)) result.conflicted.push(name);
    if (outcome.sourceRemoved) {
      // 与旧实现兼容：moved 表示源已从旧布局消费（并入目标 / 去重 / 冲突备份），
      // 不再表示"目标被旧文件替换"。
      result.moved.push(name);
    } else {
      if (!result.skipped.includes(name)) result.skipped.push(name);
      if ((outcome.progressed || outcome.hadConflict || outcome.targetTouched) && !result.partial.includes(name)) {
        result.partial.push(name);
      }
    }
  }
  result.conflictDir = ctx.conflictDir;
  return result;
}

/**
 * Resolve the account to use at startup, without touching QQ.
 *
 * `settings.activeUin` wins (the user already bound an account). Otherwise the freshest data
 * folder is adopted and persisted, so a later restart does not have to guess again.
 */
export function resolveActiveAccount(root, { now = Date.now(), adopt = true } = {}) {
  const settings = readSettings(root);
  if (settings.activeUin) {
    const known = settings.accounts?.[settings.activeUin];
    return {
      uin: settings.activeUin,
      account: known ?? { uin: settings.activeUin, nickname: '' },
      settings,
      adopted: false,
      reason: '设置里已绑定',
    };
  }
  const picked = pickActiveAccount(scanAccounts({ override: settings.ntqq?.tencentFiles ?? '' }), { now });
  if (!picked.account) {
    return { uin: '', account: null, settings, adopted: false, reason: picked.reason, others: picked.others };
  }
  const account = {
    uin: picked.account.uin,
    nickname: '',
    documentsDir: picked.account.dir,
    latestMs: picked.account.latestMs,
    detectedBy: 'dir',
    verified: false,
  };
  if (adopt) {
    ensureAccountDir(root, account.uin, account);
    writeSettings(root, {
      ...settings,
      activeUin: account.uin,
      accounts: { ...(settings.accounts ?? {}), [account.uin]: { ...(settings.accounts?.[account.uin] ?? {}), ...account } },
    });
  }
  return { uin: account.uin, account, settings: readSettings(root), adopted: adopt, reason: picked.reason, others: picked.others };
}

/** Record the UI-Automation confirmation (or contradiction) for the active account. */
export function markVerified(root, uin, { nickname = '', verified = false, source = 'uia', warning = '' } = {}) {
  const settings = readSettings(root);
  const key = normalizeUin(uin);
  if (!key) return settings;
  const previous = settings.accounts?.[key] ?? { uin: key };
  const next = {
    ...settings,
    accounts: {
      ...(settings.accounts ?? {}),
      [key]: {
        ...previous,
        nickname: nickname || previous.nickname || '',
        verified: Boolean(verified),
        verifiedBy: source,
        verifiedAt: new Date().toISOString(),
        warning: warning || '',
      },
    },
  };
  writeSettings(root, next);
  // Keep `<account>.json` in step with the settings record; two files disagreeing is how a "verified"
  // badge turns into a support question later.
  try {
    const file = path.join(accountDir(root, key), 'account.json');
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          ...info,
          nickname: nickname || info.nickname || '',
          verified: Boolean(verified),
          verifiedBy: source,
          verifiedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    /* account.json is a cache; settings is the source of truth */
  }
  return next;
}
