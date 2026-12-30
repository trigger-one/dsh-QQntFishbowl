/**
 * One-way migration helpers for the project rename.
 *
 * The rename is intentionally comprehensive: existing account mappings, DSH
 * chat sessions and workspace records are expected to follow the new name.
 * Every helper is best-effort and leaves a readable diagnostic in the log if
 * something cannot be moved; nothing here deletes the old data before a staged
 * copy has been verified. Migrations write a manifest so more than one kind of
 * interrupted run can be recovered on the next boot.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  DATA_DIR_NAME,
  LEGACY_DATA_DIR_NAMES,
  LEGACY_PROJECT_NAMES,
  LEGACY_SESSION_ID_PREFIX,
  LEGACY_WORKSPACE_TITLES,
  PROJECT_NAME,
  SESSION_ID_PREFIX,
} from './identity.js'

const MIGRATION_DIR_NAME = '.dsh-QQntFishbowl-migration'
const HASH_CHUNK_BYTES = 1024 * 1024
// DSH only recognizes these canonical generation names; other .jsonl files in a
// session directory are auxiliary data and must simply be copied untouched.
const SESSION_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/
const V4_HEADER_REQUIRED = ['type', 'version', 'id', 'createdAt', 'isSeeded', 'delegationDepth']
const V4_HEADER_ALLOWED = new Set([
  ...V4_HEADER_REQUIRED,
  'cwd',
  'parentSession',
  'origin',
  'agentPreset',
])

/** Mirror @deepseek-ai/dsh-session-persistence-jsonl's project directory key. */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) out += char
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

export function projectKey(cwd) {
  const raw = String(cwd)
  let slug = ''
  let separatorRun = false
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (char === '/' || char === '\\' || char === ':') {
      if (!separatorRun) slug += '-'
      separatorRun = true
    } else if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) {
      slug += char
      separatorRun = false
    }
    else {
      slug += `~${raw.charCodeAt(index).toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  slug = slug.replace(/^-+/, '')
  if (!slug) slug = 'root'
  return `--${slug.slice(0, 251)}--`
}

function resolveDshHome(home = process.env.DSH_HOME) {
  const raw = home && String(home).trim() ? String(home).trim() : path.join(os.homedir(), '.dsh')
  return path.resolve(raw)
}

export function sessionsRoot(home = process.env.DSH_HOME) {
  return path.join(resolveDshHome(home), 'sessions')
}

/** Private migration area, kept outside `<DSH_HOME>/sessions` so DSH never scans it. */
export function migrationDir(home = process.env.DSH_HOME) {
  return path.join(resolveDshHome(home), MIGRATION_DIR_NAME)
}

export function legacyDataRoots({ rootDir, bases = [] } = {}) {
  const out = []
  const add = (value) => {
    const resolved = path.resolve(value)
    if (!out.some((entry) => entry.toLowerCase() === resolved.toLowerCase())) out.push(resolved)
  }
  for (const base of bases) {
    for (const name of ['fishbowl', 'qq-bot']) add(path.join(base, name))
  }
  for (const home of [process.env.DSH_HOME, path.join(os.homedir(), '.dsh'), path.join(process.cwd(), '.dsh')]) {
    if (home && String(home).trim()) {
      for (const name of ['fishbowl', 'qq-bot']) add(path.join(String(home).trim(), 'plugin-data', name))
    }
  }
  if (rootDir) add(rootDir)
  return out
}

/* ------------------------------------------------------------------ */
/* Shared integrity / staging helpers                                  */
/* ------------------------------------------------------------------ */

function errorText(error) {
  return String(error?.message ?? error)
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text)))
}

/** Streaming SHA-256, so large chats/notes images do not need to fit in memory. */
export function sha256File(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    for (;;) {
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!bytes) break
      hash.update(buffer.subarray(0, bytes))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function statType(stat) {
  if (stat.isFile()) return 'file'
  if (stat.isDirectory()) return 'dir'
  if (stat.isSymbolicLink()) return 'symlink'
  return 'other'
}

function normalizeExcludes(exclude = []) {
  return (Array.isArray(exclude) ? exclude : [exclude])
    .map((item) => String(item ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
}

function isExcluded(rel, excluded) {
  return excluded.some((entry) => rel === entry || rel.startsWith(`${entry}/`))
}

/**
 * Stable, path-sorted manifest of a directory tree. Every file and symlink is
 * hashed; directories are included only so a file/dir type change is detected.
 * `mtimeMs` is diagnostic metadata and never used to decide which side wins.
 */
export function buildTreeManifest(root, { exclude = [] } = {}) {
  const start = path.resolve(root)
  const excluded = normalizeExcludes(exclude)
  const entries = []
  const walk = (dir, prefix) => {
    const children = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const child of children) {
      const rel = prefix ? `${prefix}/${child.name}` : child.name
      if (isExcluded(rel, excluded)) continue
      const full = path.join(dir, child.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(full)
        entries.push({
          path: rel,
          type: 'symlink',
          size: Buffer.byteLength(link),
          sha256: sha256Text(link),
          link,
          mtimeMs: stat.mtimeMs,
        })
      } else if (stat.isDirectory()) {
        entries.push({ path: rel, type: 'dir', size: 0, sha256: '', mtimeMs: stat.mtimeMs })
        walk(full, rel)
      } else if (stat.isFile()) {
        entries.push({
          path: rel,
          type: 'file',
          size: stat.size,
          sha256: sha256File(full),
          mtimeMs: stat.mtimeMs,
        })
      } else {
        entries.push({ path: rel, type: 'other', size: stat.size, sha256: '', mtimeMs: stat.mtimeMs })
      }
    }
  }
  if (fs.existsSync(start)) walk(start, '')
  const files = entries.filter((entry) => entry.type === 'file')
  return {
    root: start,
    entries,
    fileCount: files.length,
    totalBytes: files.reduce((sum, entry) => sum + entry.size, 0),
    createdAt: new Date().toISOString(),
  }
}

/** Compare two manifests. `allowExtra` is for merge mode (target-only files are fine). */
export function diffTreeManifests(expected, actual, { allowExtra = false } = {}) {
  const expectedMap = new Map((expected?.entries ?? []).map((entry) => [entry.path, entry]))
  const actualMap = new Map((actual?.entries ?? []).map((entry) => [entry.path, entry]))
  const missing = []
  const extra = []
  const changed = []
  for (const [rel, want] of expectedMap) {
    const got = actualMap.get(rel)
    if (!got) {
      missing.push(rel)
      continue
    }
    if (want.type !== got.type) {
      changed.push({ path: rel, reason: `类型不一致（${want.type} → ${got.type}）` })
      continue
    }
    if (want.type === 'file' && (want.size !== got.size || want.sha256 !== got.sha256)) {
      changed.push({
        path: rel,
        reason: want.size !== got.size ? `大小不一致（${want.size} → ${got.size}）` : 'SHA-256 不一致',
      })
      continue
    }
    if (want.type === 'symlink' && want.link !== got.link) {
      changed.push({ path: rel, reason: '符号链接目标不一致' })
    }
    if (want.type === 'other') changed.push({ path: rel, reason: '不支持的条目类型' })
  }
  for (const rel of actualMap.keys()) {
    if (!expectedMap.has(rel)) extra.push(rel)
  }
  const ok = missing.length === 0 && changed.length === 0 && (allowExtra || extra.length === 0)
  return { ok, missing, extra, changed }
}

export function manifestsEqual(left, right) {
  return diffTreeManifests(left, right).ok
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore cleanup failure */
    }
    throw error
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function makeRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`
}

function uniquePath(base) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`
    if (!fs.existsSync(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

function quarantineDir(target, label) {
  const next = uniquePath(`${target}.${label}-${Date.now()}`)
  fs.renameSync(target, next)
  return next
}

/**
 * Copy a whole tree to a staging path, then prove both sides are byte-identical.
 * The source is re-manifested after the copy so a concurrent writer is caught.
 */
export function copyTreeVerified(sourceDir, targetDir, { exclude = [] } = {}) {
  const source = path.resolve(sourceDir)
  const target = path.resolve(targetDir)
  if (!fs.existsSync(source)) return { ok: false, error: `源目录不存在：${source}` }
  if (fs.existsSync(target)) return { ok: false, error: `目标已存在，拒绝覆盖：${target}` }
  let before
  try {
    before = buildTreeManifest(source, { exclude })
  } catch (error) {
    return { ok: false, error: `无法读取源清单：${errorText(error)}` }
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.cpSync(source, target, {
      recursive: true,
      force: false,
      errorOnExist: true,
      dereference: false,
      verbatimSymlinks: true,
    })
  } catch (error) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    return { ok: false, error: `复制失败：${errorText(error)}` }
  }
  let after
  let copied
  try {
    after = buildTreeManifest(source, { exclude })
    copied = buildTreeManifest(target, { exclude })
  } catch (error) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    return { ok: false, error: `复制后校验失败：${errorText(error)}` }
  }
  if (!manifestsEqual(before, after)) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    return { ok: false, error: '复制期间源目录发生变化，已放弃本次复制', changes: diffTreeManifests(before, after) }
  }
  const diff = diffTreeManifests(before, copied)
  if (!diff.ok) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    return { ok: false, error: '复制结果与源不一致', changes: diff }
  }
  return { ok: true, manifest: before, targetManifest: copied }
}

function moveDirectoryVerified(sourceDir, targetDir) {
  const source = path.resolve(sourceDir)
  const target = path.resolve(targetDir)
  if (!fs.existsSync(source)) return { ok: false, error: `源目录不存在：${source}` }
  if (fs.existsSync(target)) return { ok: false, error: `目标已存在，拒绝覆盖：${target}` }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.renameSync(source, target)
    if (!fs.existsSync(target) || fs.existsSync(source)) {
      return { ok: false, error: '目录移动后状态异常' }
    }
    return { ok: true }
  } catch (renameError) {
    if (fs.existsSync(target)) return { ok: false, error: `目标已存在，拒绝覆盖：${errorText(renameError)}` }
    const copied = copyTreeVerified(source, target)
    if (!copied.ok) return { ok: false, error: `移动失败且复制校验未通过：${copied.error}` }
    try {
      fs.rmSync(source, { recursive: true, force: true })
    } catch (error) {
      return { ok: false, error: `复制已校验但删除源失败：${errorText(error)}` }
    }
    if (fs.existsSync(source)) return { ok: false, error: '复制已校验但源目录仍在' }
    return { ok: true, copied: true }
  }
}

function copyFileVerified(from, to) {
  if (fs.existsSync(to)) return { ok: false, error: `目标已存在：${to}` }
  const tmp = `${to}.migrating-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, tmp)
    if (sha256File(from) !== sha256File(tmp)) throw new Error('SHA-256 不一致')
    fs.renameSync(tmp, to)
    if (!fs.existsSync(to)) throw new Error('复制后目标不存在')
    return { ok: true }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    return { ok: false, error: errorText(error) }
  }
}

function copyStagedEntry(stageDir, entry, targetDir) {
  const staged = path.join(stageDir, ...entry.path.split('/'))
  const target = path.join(targetDir, ...entry.path.split('/'))
  if (entry.type === 'dir') {
    if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
      return { ok: false, error: `目标不是目录：${entry.path}` }
    }
    fs.mkdirSync(target, { recursive: true })
    return { ok: true }
  }
  if (entry.type === 'symlink') {
    if (fs.existsSync(target)) return { ok: false, error: `目标已存在：${entry.path}` }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.symlinkSync(fs.readlinkSync(staged), target, entry.link)
    return { ok: true }
  }
  if (entry.type !== 'file') return { ok: false, error: `不支持的条目类型：${entry.path}` }
  return copyFileVerified(staged, target)
}

function removeCopiedEntries(copied, targetDir) {
  for (const rel of [...copied].reverse()) {
    try {
      fs.rmSync(path.join(targetDir, ...rel.split('/')), { recursive: true, force: true })
    } catch {
      /* best effort; target is not active when the caller rolls back */
    }
  }
}

/**
 * Verify the encrypted notebook pair across a migration. Hash equality is the
 * goal; a half-present pair is refused because notes.key cannot be regenerated
 * from notes.bin.
 */
export function inspectNotesPair(dir) {
  const bin = path.join(dir, 'notes.bin')
  const key = path.join(dir, 'notes.key')
  const hasBin = fs.existsSync(bin)
  const hasKey = fs.existsSync(key)
  return {
    hasBin,
    hasKey,
    complete: hasBin && hasKey,
    empty: !hasBin && !hasKey,
    binSha256: hasBin ? sha256File(bin) : '',
    keySha256: hasKey ? sha256File(key) : '',
  }
}

export function verifyNotesPair(sourceDir, targetDir, { mode = 'merge' } = {}) {
  const source = inspectNotesPair(sourceDir)
  const target = inspectNotesPair(targetDir)
  if (source.hasBin !== source.hasKey) {
    return {
      ok: false,
      error: `源 notes 文件不成对（notes.bin=${source.hasBin}，notes.key=${source.hasKey}），已停止迁移并保留源`,
      source,
      target,
    }
  }
  if (source.complete) {
    if (!target.complete) {
      return { ok: false, error: '目标缺少成对的 notes.bin / notes.key', source, target }
    }
    if (target.binSha256 !== source.binSha256 || target.keySha256 !== source.keySha256) {
      return { ok: false, error: '目标 notes.bin / notes.key 与源内容不一致', source, target }
    }
    return { ok: true, source, target }
  }
  if (mode === 'overwrite') {
    if (target.hasBin || target.hasKey) {
      return { ok: false, error: '目标存在源没有的 notes 文件', source, target }
    }
    return { ok: true, source, target }
  }
  if (target.hasBin !== target.hasKey) {
    return { ok: false, error: '目标 notes 文件不成对，合并不会覆盖它；请先处理目标 notes', source, target }
  }
  return {
    ok: true,
    source,
    target,
    warning: target.complete ? '源没有 notes，保留目标现有 notes 成对文件' : '',
  }
}

/* ------------------------------------------------------------------ */
/* DSH session artifact format                                         */
/* ------------------------------------------------------------------ */

const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_CHECKSUM_OPTIONS = {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
}

/**
 * Walk the Zstandard frame headers/blocks without decoding payloads. DSH's JSONL
 * backend stores concatenated independent frames; a plain one-shot compression
 * of the whole log is not a valid session artifact.
 */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('invalid Zstandard frame magic')
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error('reserved Zstandard frame-header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('reserved Zstandard block type')
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/** True when the first independent frame contains exactly the session header line. */
export function hasValidZstdHeaderFrame(buffer) {
  try {
    const { frames, tornStart } = scanZstdFrames(buffer)
    if (!frames.length || tornStart !== undefined) return false
    const plain = zlib.zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end))
    return plain.length > 0 && plain.indexOf(0x0A) === plain.length - 1
  } catch {
    return false
  }
}

/**
 * DSH writes the first header line as its own frame and appends event frames.
 * Keep that layout when rewriting an existing log: the first frame must hold
 * exactly one header line or DSH refuses the session as corrupt.
 */
function encodeZstdSession(text) {
  const newline = text.indexOf('\n')
  if (newline < 0) return zlib.zstdCompressSync(Buffer.from(text, 'utf8'), ZSTD_CHECKSUM_OPTIONS)
  const header = Buffer.from(`${text.slice(0, newline)}\n`, 'utf8')
  let rest = text.slice(newline + 1)
  if (rest.length && !rest.endsWith('\n')) rest += '\n'
  const frames = [zlib.zstdCompressSync(header, ZSTD_CHECKSUM_OPTIONS)]
  if (rest.length) frames.push(zlib.zstdCompressSync(Buffer.from(rest, 'utf8'), ZSTD_CHECKSUM_OPTIONS))
  return Buffer.concat(frames)
}

function sessionFileBuffer(text, compressed) {
  return compressed ? encodeZstdSession(text) : Buffer.from(text, 'utf8')
}

/** Strict reader: every complete frame must decode and the final frame must not be torn. */
function readSessionText(file, { compressed: compressedHint } = {}) {
  const buffer = fs.readFileSync(file)
  const compressed = compressedHint === undefined ? file.endsWith('.zstd') : Boolean(compressedHint)
  if (!compressed) return { text: buffer.toString('utf8'), compressed: false, frameCount: 0 }
  if (!buffer.length) throw new Error('Zstandard 会话日志为空')
  const scan = scanZstdFrames(buffer)
  if (scan.tornStart !== undefined) throw new Error(`Zstandard 会话日志末帧不完整（偏移 ${scan.tornStart}）`)
  if (!scan.frames.length) throw new Error('Zstandard 会话日志没有完整帧')
  const parts = scan.frames.map(({ start, end }) => zlib.zstdDecompressSync(buffer.subarray(start, end)))
  return { text: Buffer.concat(parts).toString('utf8'), compressed: true, frameCount: scan.frames.length }
}

function samePath(left, right) {
  try {
    return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
  } catch {
    return false
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sessionLogFiles(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => SESSION_FILE_RE.test(name))
      .sort((left, right) => {
        // Prefer the current generation as the primary artifact.
        const leftV4 = left.includes('.v4.')
        const rightV4 = right.includes('.v4.')
        if (leftV4 !== rightV4) return leftV4 ? -1 : 1
        return left < right ? -1 : left > right ? 1 : 0
      })
  } catch {
    return []
  }
}

/**
 * Validate one DSH JSONL log without needing a live Harness. This mirrors the
 * parts of the DSH persistence contract that matter to renaming: first frame is
 * one header line, header identity/cwd match the target path, event seqs are
 * contiguous, delivery markers name the current session, and tool calls/results
 * are paired (an open tail call is allowed because DSH repairs interrupted
 * turns on resume).
 */
export function validateSessionText(text, { expectedId = '', expectedCwd = '', allowForeignDelivery = false } = {}) {
  const errors = []
  const warnings = []
  const raw = String(text ?? '')
  if (!raw) {
    return { ok: false, errors: ['会话日志为空'], warnings, header: null, events: [], eventCount: 0, deliveryMarkers: [], toolCalls: 0, toolResults: 0, openToolCalls: [], inheritedEventCount: 0 }
  }
  const lines = raw.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const eventLines = lines.slice(1)
  // Exactly one trailing newline is normal; interior blank lines are not.
  if (eventLines.length && eventLines[eventLines.length - 1] === '') eventLines.pop()
  let header = null
  try {
    header = JSON.parse(lines[0] || '')
  } catch {
    errors.push('首行不是合法 JSON')
  }
  if (!isPlainObject(header)) {
    errors.push('首行不是会话 header 对象')
  } else {
    if (header.type !== 'session') errors.push('首行 type 不是 session')
    if (!Number.isSafeInteger(header.version) || header.version < 0) errors.push('header.version 不是非负整数')
    if (typeof header.id !== 'string' || !header.id) errors.push('header.id 缺失或不是字符串')
    if (expectedId && header.id !== expectedId) errors.push(`header.id=${header.id} 与目标会话 ${expectedId} 不一致`)
    if (Number.isSafeInteger(header.version) && header.version > 4) {
      errors.push(`不支持的会话格式版本 v${header.version}，保留源数据待 DSH 自身升级`)
    }
    if (header.cwd !== undefined) {
      if (typeof header.cwd !== 'string' || !path.isAbsolute(header.cwd)) errors.push('header.cwd 不是绝对路径')
      else if (expectedCwd && !samePath(header.cwd, expectedCwd)) {
        errors.push(`header.cwd=${header.cwd} 与目标 cwd=${expectedCwd} 不一致`)
      }
    } else if (expectedCwd) {
      errors.push('header.cwd 缺失，无法确认目标分区')
    }
    if (header.version >= 4) {
      for (const key of V4_HEADER_REQUIRED) {
        if (!Object.hasOwn(header, key)) errors.push(`v4 header 缺少字段 ${key}`)
      }
      for (const key of Object.keys(header)) {
        if (!V4_HEADER_ALLOWED.has(key)) errors.push(`v4 header 含未知字段 ${key}`)
      }
      if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0) errors.push('header.createdAt 不是非负安全整数')
      if (typeof header.isSeeded !== 'boolean') errors.push('header.isSeeded 不是布尔值')
      if (!Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0) {
        errors.push('header.delegationDepth 不是非负安全整数')
      }
      if (header.origin !== undefined && !['subagent', 'side', 'rewind'].includes(header.origin)) {
        errors.push('header.origin 不是已知来源')
      }
      if (header.agentPreset !== undefined && typeof header.agentPreset !== 'string') {
        errors.push('header.agentPreset 不是字符串')
      }
      if (Object.hasOwn(header, 'sandboxMode') || Object.hasOwn(header, 'approvalPolicy')) {
        errors.push('header 含已退役策略字段')
      }
    }
    if (header.isSeeded === true) {
      errors.push('seeded 会话的继承前缀/父子引用不在自动改名迁移范围内')
    }
    if (header.parentSession !== undefined) {
      errors.push('带 parentSession 的会话需要成批重映射父子 ID，自动迁移暂不处理')
    }
  }

  const events = []
  const deliveryMarkers = []
  const pendingCalls = new Set()
  let toolCalls = 0
  let toolResults = 0
  let inheritedEventCount = 0
  let hasInheritedMarker = false
  let openTurn = false
  for (let index = 0; index < eventLines.length; index += 1) {
    const line = eventLines[index]
    if (!line.trim()) {
      errors.push(`事件第 ${index + 1} 行为空`)
      continue
    }
    let event
    try {
      event = JSON.parse(line)
    } catch {
      errors.push(`事件第 ${index + 1} 行不是合法 JSON`)
      continue
    }
    if (!isPlainObject(event)) {
      errors.push(`事件第 ${index + 1} 行不是对象`)
      continue
    }
    events.push(event)
    if (!Number.isSafeInteger(event.seq) || event.seq !== index) {
      errors.push(`事件第 ${index + 1} 行 seq=${String(event.seq)} 不连续（应为 ${index}）`)
    }
    if (typeof event.type !== 'string' || !event.type) {
      errors.push(`事件第 ${index + 1} 行缺少 type`)
    }
    if (event.type === 'session/end-seed' && isPlainObject(event.data) && event.data.inherited === true) {
      hasInheritedMarker = true
      inheritedEventCount = index
    }
    if (event.type === 'turn/start') openTurn = true
    else if (event.type === 'turn/end') openTurn = false
    if (event.type === 'tool/call') {
      const callId = isPlainObject(event.data) ? event.data.callId : undefined
      if (typeof callId !== 'string' || !callId) {
        errors.push(`事件 seq=${event.seq} 的 tool/call 缺少 callId`)
      } else {
        if (pendingCalls.has(callId)) errors.push(`事件 seq=${event.seq} 的 tool/call 重复 callId=${callId}`)
        pendingCalls.add(callId)
        toolCalls += 1
      }
    } else if (event.type === 'tool/result') {
      const message = isPlainObject(event.data) ? event.data.message : undefined
      const callId = isPlainObject(message) ? (message.toolCallId ?? message.source?.callId) : undefined
      if (typeof callId !== 'string' || !callId) {
        errors.push(`事件 seq=${event.seq} 的 tool/result 找不到 callId`)
      } else {
        if (!pendingCalls.has(callId)) {
          errors.push(`事件 seq=${event.seq} 的 tool/result 找不到对应的 tool/call（${callId}）`)
        } else {
          pendingCalls.delete(callId)
          toolResults += 1
        }
      }
    } else if (event.type === 'subagent/catalog') {
      warnings.push(`事件 seq=${event.seq} 含 subagent/catalog，子会话引用未随本次迁移重映射`)
    }
  }
  if (hasInheritedMarker && header?.isSeeded !== true) {
    errors.push('未 seeded 的会话却含 inherited end-seed 标记')
  }
  // Delivery markers are validated after the inherited cut is known.
  for (const event of events) {
    if (event.type !== 'session-log-deepseek/delivery-accepted') continue
    const data = event.data
    if (!isPlainObject(data)) {
      errors.push(`事件 seq=${event.seq} 的 delivery-accepted 数据不是对象`)
      continue
    }
    const markerVersion = data.sessionFormatVersion === undefined ? 0 : data.sessionFormatVersion
    if (!Number.isSafeInteger(markerVersion) || markerVersion < 0) {
      errors.push(`事件 seq=${event.seq} 的 delivery sessionFormatVersion 非法`)
      continue
    }
    if (markerVersion !== header?.version) continue
    if (!Number.isSafeInteger(data.throughSeq) || data.throughSeq < 0 || data.throughSeq >= event.seq) {
      errors.push(`事件 seq=${event.seq} 的 delivery throughSeq 非法`)
    }
    if (typeof data.sessionId !== 'string' || !data.sessionId) {
      errors.push(`事件 seq=${event.seq} 的 delivery sessionId 缺失`)
      continue
    }
    deliveryMarkers.push({ seq: event.seq, sessionId: data.sessionId, throughSeq: data.throughSeq })
    const currentGeneration = event.seq >= inheritedEventCount
    if (currentGeneration && !allowForeignDelivery && data.sessionId !== header?.id) {
      errors.push(`事件 seq=${event.seq} 的 delivery marker 指向 ${data.sessionId}，不是当前会话 ${header?.id}`)
    }
  }
  if (pendingCalls.size > 0 && !openTurn) {
    errors.push(`存在未配对的 tool/call：${[...pendingCalls].join(', ')}`)
  } else if (pendingCalls.size > 0) {
    warnings.push(`末尾回合仍有 ${pendingCalls.size} 个未闭合 tool/call，交由 DSH 恢复逻辑处理`)
  }
  return {
    ok: errors.length === 0,
    error: errors[0] || '',
    errors,
    warnings,
    header,
    events,
    eventCount: events.length,
    deliveryMarkers,
    toolCalls,
    toolResults,
    openToolCalls: [...pendingCalls],
    inheritedEventCount,
  }
}

/** Validate every session log in a session directory (and the count of auxiliary files is checked separately). */
function validateSessionDirectory(dir, { expectedId = '', expectedCwd = '', allowForeignDelivery = false } = {}) {
  const files = sessionLogFiles(dir)
  if (!files.length) return { ok: false, errors: ['目录中没有 .jsonl / .jsonl.zstd 会话日志'], files }
  const errors = []
  const warnings = []
  let header = null
  let primary = ''
  for (const name of files) {
    try {
      const { text } = readSessionText(path.join(dir, name))
      const result = validateSessionText(text, { expectedId, expectedCwd, allowForeignDelivery })
      const named = SESSION_FILE_RE.exec(name)
      if (named && result.header) {
        const fileVersion = named[1] === undefined ? 0 : Number(named[1])
        const headerVersion = Number(result.header.version)
        if (Number.isSafeInteger(fileVersion) && fileVersion !== headerVersion) {
          errors.push(`${name}: 文件名版本 v${fileVersion} 与 header.version v${headerVersion} 不一致`)
        }
      }
      if (result.ok) {
        if (!primary || name.includes('.v4.')) {
          primary = name
          header = result.header
        }
      } else {
        errors.push(`${name}: ${result.errors.join('；')}`)
      }
      warnings.push(...result.warnings)
    } catch (error) {
      errors.push(`${name}: ${errorText(error)}`)
    }
  }
  return { ok: errors.length === 0, errors, warnings, files, header, primary }
}

function withProjectTitle(title) {
  const text = String(title)
  if (text.startsWith(PROJECT_NAME)) return text
  for (const legacy of LEGACY_PROJECT_NAMES) {
    if (text.startsWith(`${legacy} · `)) return `${PROJECT_NAME} · ${text.slice(legacy.length + 3)}`
  }
  return `${PROJECT_NAME} · ${text}`
}

function migrateSessionText(text, { targetId, targetCwd }) {
  const lines = String(text).split('\n')
  let changed = false
  let header = null
  let originalId = ''
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'session') {
      header = event
      originalId = typeof event.id === 'string' ? event.id : ''
      if (event.id !== targetId || event.cwd !== targetCwd) {
        event.id = targetId
        event.cwd = targetCwd
        lines[index] = JSON.stringify(event)
        changed = true
      }
      break
    }
  }
  if (!header) return { changed: false, text, header: null, originalId: '' }
  // v4 delivery markers carry the current Session id. They are validated on
  // resume, so renaming only the header makes an otherwise intact log corrupt.
  // Include the deterministic legacy alias when repairing a file that was
  // already copied under its new id by an earlier build.
  const legacyId =
    targetId.startsWith(SESSION_ID_PREFIX)
      ? `${LEGACY_SESSION_ID_PREFIX}${targetId.slice(SESSION_ID_PREFIX.length)}`
      : ''
  const oldIds = new Set([originalId, legacyId].filter((id) => id && id !== targetId))
  for (let index = 0; index < lines.length; index += 1) {
    if (index === 0 && lines[index].includes('"type":"session"')) continue
    const line = lines[index]
    if (!line.includes('"session/title"') && !line.includes('delivery-accepted')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'session/title' && event.data && typeof event.data.title === 'string') {
      const nextTitle = withProjectTitle(event.data.title)
      if (nextTitle !== event.data.title) {
        event.data.title = nextTitle
        lines[index] = JSON.stringify(event)
        changed = true
      }
      continue
    }
    if (
      event.type === 'session-log-deepseek/delivery-accepted' &&
      event.data &&
      oldIds.has(event.data.sessionId)
    ) {
      event.data.sessionId = targetId
      lines[index] = JSON.stringify(event)
      changed = true
    }
  }
  return { changed, text: changed ? lines.join('\n') : text, header, originalId }
}

/* ------------------------------------------------------------------ */
/* Session migration                                                   */
/* ------------------------------------------------------------------ */

function sessionRunPaths(dshHome, id) {
  const runId = makeRunId()
  const runDir = path.join(migrationDir(dshHome), 'sessions', runId)
  return {
    runId,
    runDir,
    stageDir: path.join(runDir, 'stage'),
    backupDir: path.join(runDir, 'backup'),
    manifestFile: path.join(runDir, 'manifest.json'),
  }
}

function writeSessionManifest(file, manifest) {
  try {
    writeJsonAtomic(file, { ...manifest, updatedAt: new Date().toISOString() })
    return { ok: true, error: '' }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

/**
 * Recover interrupted session moves. A crash after the source was moved to the
 * backup (but before the target was published) restores the source so a later
 * scan can retry; a crash after a valid target was published is marked done.
 * Nothing is deleted; the backup stays for manual recovery.
 */
function recoverSessionMigrations({ dshHome, log, isLive = () => false }) {
  const base = path.join(migrationDir(dshHome), 'sessions')
  let names = []
  try {
    names = fs.readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return
  }
  for (const name of names) {
    const runDir = path.join(base, name)
    const manifestFile = path.join(runDir, 'manifest.json')
    const manifest = readJsonFile(manifestFile)
    if (!manifest || manifest.kind !== 'dsh-session') continue
    if (manifest.phase === 'done') continue
    if (isLive(manifest.sourceId) || isLive(manifest.targetId)) {
      log('warn', `迁移恢复：${manifest.targetId ?? manifest.sourceId} 正在被 DSH 使用，保留现场等待下次启动`)
      continue
    }
    const { sourceDir, targetDir, backupDir, stageDir, targetId, cwd } = manifest
    if (!sourceDir || !targetDir || !stageDir || !backupDir) continue
    try {
      if (fs.existsSync(targetDir)) {
        const targetCheck = validateSessionDirectory(targetDir, { expectedId: targetId, expectedCwd: cwd })
        if (!targetCheck.ok && fs.existsSync(backupDir) && !fs.existsSync(sourceDir)) {
          log('warn', `迁移恢复：目标 ${targetId} 校验未通过，正在恢复源目录`)
          quarantineDir(targetDir, 'invalid-target')
          const restored = moveDirectoryVerified(backupDir, sourceDir)
          if (!restored.ok) log('warn', `迁移恢复：恢复源目录失败（${restored.error}）`)
        } else if (targetCheck.ok && !fs.existsSync(sourceDir)) {
          const recorded = writeSessionManifest(manifestFile, { ...manifest, phase: 'done' })
          if (!recorded.ok) log('warn', `迁移恢复：已发布 ${targetId}，但迁移记录写入失败：${recorded.error}`)
        }
        continue
      }
      if (fs.existsSync(sourceDir)) {
        // Crash before the source was moved; the next scan will migrate it again.
        continue
      }
      if (fs.existsSync(backupDir)) {
        log('warn', `迁移恢复：${targetId} 的目标尚未发布，恢复源目录后重试`)
        const restored = moveDirectoryVerified(backupDir, sourceDir)
        if (!restored.ok) log('warn', `迁移恢复：恢复源目录失败（${restored.error}）`)
        continue
      }
      if (fs.existsSync(stageDir)) {
        const staged = validateSessionDirectory(stageDir, { expectedId: targetId, expectedCwd: cwd })
        if (staged.ok) {
          const published = moveDirectoryVerified(stageDir, targetDir)
          if (published.ok) {
            const recorded = writeSessionManifest(manifestFile, { ...manifest, phase: 'done' })
            log('info', `迁移恢复：已发布 ${targetId}${recorded.ok ? '' : `（迁移记录写入失败：${recorded.error}）`}`)
          }
        }
      }
    } catch (error) {
      log('warn', `迁移恢复失败（${targetId ?? name}）：${errorText(error)}`)
    }
  }
}

function archiveSourceSession(sourceDir, backupDir, log) {
  const moved = moveDirectoryVerified(sourceDir, backupDir)
  if (!moved.ok) {
    log('warn', `无法把旧会话目录移到备份（${errorText(moved.error)}），源保持原样`)
    return false
  }
  return true
}

function publishStagedSession(stageDir, targetDir) {
  const moved = moveDirectoryVerified(stageDir, targetDir)
  return moved
}

/** Move legacy QQ DSH sessions into the new project namespace and cwd. */
export function migrateLegacySessions({
  rootDir,
  oldRoots = [],
  dshHome = process.env.DSH_HOME,
  log = () => {},
  isLive = () => false,
  onlyIds = null,
} = {}) {
  const newCwd = path.join(rootDir, 'workspace')
  const root = sessionsRoot(dshHome)
  const only = onlyIds == null ? null : new Set(onlyIds)
  try {
    recoverSessionMigrations({ dshHome, log, isLive })
  } catch (error) {
    log('warn', `恢复未完成的会话迁移失败：${errorText(error)}`)
  }
  const candidateCwds = []
  const add = (value) => {
    const resolved = path.resolve(value)
    if (!candidateCwds.some((entry) => entry.toLowerCase() === resolved.toLowerCase())) candidateCwds.push(resolved)
  }
  for (const oldRoot of oldRoots) add(path.join(oldRoot, 'workspace'))
  add(newCwd)
  const moved = []
  const skipped = []
  const repaired = []
  const deduped = []
  const backups = []
  const mapping = {}
  for (const cwd of candidateCwds) {
    const projectDir = path.join(root, projectKey(cwd))
    let children = []
    try {
      children = fs.readdirSync(projectDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      continue
    }
    for (const child of children) {
      const sourceDir = path.join(projectDir, child.name)
      const id = child.name
      if (!id.startsWith(LEGACY_SESSION_ID_PREFIX) && !id.startsWith(SESSION_ID_PREFIX)) continue
      if (only && !only.has(id)) continue
      if (!sessionLogFiles(sourceDir).length) continue
      const targetId = id.startsWith(LEGACY_SESSION_ID_PREFIX)
        ? `${PROJECT_NAME}-${id.slice(LEGACY_SESSION_ID_PREFIX.length)}`
        : id
      if (isLive(id) || isLive(targetId)) {
        skipped.push(`${id}（DSH 中正在使用，保留旧会话等待下次启动）`)
        continue
      }
      const targetDir = path.join(root, projectKey(newCwd), encodeSegment(targetId))
      if (samePath(sourceDir, targetDir)) {
        // A session already under the new id/cwd still needs its title and cwd updated in place.
        try {
          for (const name of sessionLogFiles(sourceDir)) {
            const file = path.join(sourceDir, name)
            const before = fs.readFileSync(file)
            let info
            try {
              info = readSessionText(file)
            } catch (error) {
              skipped.push(`${id}（${name}: ${errorText(error)}）`)
              continue
            }
            const migrated = migrateSessionText(info.text, { targetId, targetCwd: newCwd })
            const brokenFrames = info.compressed && !hasValidZstdHeaderFrame(before)
            if (!migrated.changed && !brokenFrames) continue
            const runId = makeRunId()
            const backupFile = path.join(migrationDir(dshHome), 'in-place', runId, encodeSegment(id), name)
            const backup = copyFileVerified(file, backupFile)
            if (!backup.ok) {
              skipped.push(`${id}（备份失败：${backup.error}）`)
              continue
            }
            const targetCheck = validateSessionText(migrated.text, { expectedId: targetId, expectedCwd: newCwd })
            if (!targetCheck.ok) {
              skipped.push(`${id}（迁移后校验失败：${targetCheck.error}）`)
              continue
            }
            const next = sessionFileBuffer(migrated.text, info.compressed)
            const tmp = path.join(sourceDir, `.${name}.migrating-${runId}.tmp`)
            let written = false
            try {
              fs.writeFileSync(tmp, next)
              const tempInfo = readSessionText(tmp, { compressed: info.compressed })
              const tempCheck = validateSessionText(tempInfo.text, { expectedId: targetId, expectedCwd: newCwd })
              if (!tempCheck.ok) throw new Error(tempCheck.error)
              fs.renameSync(tmp, file)
              written = true
              const finalCheck = validateSessionDirectory(sourceDir, { expectedId: targetId, expectedCwd: newCwd })
              if (!finalCheck.ok) throw new Error(finalCheck.errors.join('；'))
              repaired.push(id)
            } catch (error) {
              try {
                fs.rmSync(tmp, { force: true })
              } catch {
                /* ignore */
              }
              // The backup was verified before replacing; restore it if the final write failed.
              try {
                fs.copyFileSync(backupFile, file)
              } catch {
                /* the backup still exists for manual recovery */
              }
              if (!written) skipped.push(`${id}（原地修复失败：${errorText(error)}）`)
              else skipped.push(`${id}（原地修复后校验失败：${errorText(error)}）`)
            }
          }
        } catch (error) {
          skipped.push(`${id}（${errorText(error)}）`)
        }
        continue
      }

      const sourceFiles = sessionLogFiles(sourceDir)
      if (!sourceFiles.length) continue

      // Validate the source before touching anything.
      // Stale delivery markers are repairable by the rename; post-rewrite
      // validation below still requires the target id to be exact.
      const sourceValidation = validateSessionDirectory(sourceDir, { expectedId: id, allowForeignDelivery: true })
      if (!sourceValidation.ok) {
        // Same-id target already valid while the leftover old copy is corrupt:
        // keeping both would trigger DSH's duplicate-id refusal. Preserve the old
        // copy outside the scanned tree instead of deleting it.
        if (targetId === id && fs.existsSync(targetDir)) {
          const targetCheck = validateSessionDirectory(targetDir, { expectedId: targetId, expectedCwd: newCwd })
          if (targetCheck.ok) {
            const runId = makeRunId()
            const backupDir = path.join(migrationDir(dshHome), 'sessions', runId, 'backup')
            if (archiveSourceSession(sourceDir, backupDir, log)) {
              backups.push({ id: targetId, backupDir })
              skipped.push(`${id}（源校验失败，但同 id 的有效目标已存在；旧源已移入备份）`)
              continue
            }
          }
        }
        skipped.push(`${id}（源会话校验未通过：${sourceValidation.errors[0] || '未知错误'}）`)
        continue
      }

      // A previous interrupted run may have left a target directory behind.
      if (fs.existsSync(targetDir)) {
        const targetValidation = validateSessionDirectory(targetDir, { expectedId: targetId, expectedCwd: newCwd })
        if (!targetValidation.ok) {
          try {
            const quarantined = path.join(migrationDir(dshHome), 'quarantine', makeRunId(), encodeSegment(targetId))
            fs.mkdirSync(path.dirname(quarantined), { recursive: true })
            fs.renameSync(targetDir, quarantined)
            log('warn', `目标会话目录 ${targetId} 不完整，已隔离到 ${quarantined}，继续从源重试`)
          } catch (error) {
            skipped.push(`${id}（目标不完整且无法隔离：${errorText(error)}）`)
            continue
          }
        } else {
          // Both sides exist and the target is valid: only treat as done when the
          // migrated content is identical. Otherwise the target is real data and
          // must not be overwritten.
          let equivalent = true
          try {
            const sourceManifest = buildTreeManifest(sourceDir)
            const targetManifest = buildTreeManifest(targetDir)
            if (sourceManifest.entries.length !== targetManifest.entries.length) equivalent = false
            for (const entry of sourceManifest.entries) {
              const other = targetManifest.entries.find((item) => item.path === entry.path)
              if (!other || other.type !== entry.type) {
                equivalent = false
                break
              }
              if (entry.type === 'file' && entry.sha256 !== other.sha256) {
                // Session logs are allowed to differ only by the deterministic rewrite.
                const sourcePath = path.join(sourceDir, ...entry.path.split('/'))
                const targetPath = path.join(targetDir, ...entry.path.split('/'))
                const sourceInfo = readSessionText(sourcePath)
                const migrated = migrateSessionText(sourceInfo.text, { targetId, targetCwd: newCwd })
                const targetInfo = readSessionText(targetPath)
                if (migrated.text !== targetInfo.text) {
                  equivalent = false
                  break
                }
              }
            }
          } catch (error) {
            equivalent = false
            log('warn', `比较已存在的会话 ${targetId} 失败：${errorText(error)}`)
          }
          if (!equivalent) {
            if (targetId === id) {
              // Same id in two project dirs makes DSH's whole session listing
              // fail; keep the valid target and preserve the old copy as a backup.
              const runId = makeRunId()
              const backupDir = path.join(migrationDir(dshHome), 'sessions', runId, 'backup')
              if (archiveSourceSession(sourceDir, backupDir, log)) {
                backups.push({ id: targetId, backupDir })
                skipped.push(`${id}（目标会话已存在且内容不同；同 id 旧源已移入备份避免重复 id）`)
              } else {
                skipped.push(`${id}（目标会话已存在且内容不同，旧源无法移入备份）`)
              }
            } else {
              skipped.push(`${id}（目标会话已存在且内容不同，保留双方）`)
            }
            continue
          }
          const runId = makeRunId()
          const backupDir = path.join(migrationDir(dshHome), 'sessions', runId, 'backup')
          if (archiveSourceSession(sourceDir, backupDir, log)) {
            deduped.push(`${id} → ${targetId}`)
            backups.push({ id: targetId, backupDir })
            mapping[id] = targetId
          } else {
            skipped.push(`${id}（目标已存在，旧源无法移入备份）`)
          }
          continue
        }
      }

      // Stage: copy → rewrite → validate. Nothing visible to DSH changes yet.
      const paths = sessionRunPaths(dshHome, id)
      const manifest = {
        version: 1,
        kind: 'dsh-session',
        runId: paths.runId,
        phase: 'staging',
        sourceId: id,
        targetId,
        sourceDir,
        targetDir,
        backupDir: paths.backupDir,
        stageDir: paths.stageDir,
        cwd: newCwd,
        createdAt: new Date().toISOString(),
      }
      // A durable manifest is the only way the next startup can recover a
      // half-finished move. Never touch the source or publish a target if even
      // this first record cannot be written.
      const startedRecord = writeSessionManifest(paths.manifestFile, manifest)
      if (!startedRecord.ok) {
        skipped.push(`${id}（无法写入迁移记录，未开始迁移：${startedRecord.error}）`)
        continue
      }
      try {
        fs.mkdirSync(path.dirname(paths.stageDir), { recursive: true })
        const sourceManifest = buildTreeManifest(sourceDir)
        fs.cpSync(sourceDir, paths.stageDir, {
          recursive: true,
          force: false,
          errorOnExist: true,
          dereference: false,
          verbatimSymlinks: true,
        })
        for (const name of sourceFiles) {
          const stagedFile = path.join(paths.stageDir, name)
          const info = readSessionText(stagedFile)
          const before = validateSessionText(info.text, { expectedId: id, allowForeignDelivery: true })
          if (!before.ok) throw new Error(`${name} 源校验失败：${before.errors[0]}`)
          const migrated = migrateSessionText(info.text, { targetId, targetCwd: newCwd })
          const after = validateSessionText(migrated.text, { expectedId: targetId, expectedCwd: newCwd })
          if (!after.ok) throw new Error(`${name} 迁移后校验失败：${after.errors[0]}`)
          if (after.eventCount !== before.eventCount) throw new Error(`${name} 事件数发生变化`)
          fs.writeFileSync(stagedFile, sessionFileBuffer(migrated.text, info.compressed))
        }
        const stagedFiles = sessionLogFiles(paths.stageDir)
        if (stagedFiles.length !== sourceFiles.length) throw new Error('暂存目录会话文件数量不一致')
        const sourceNow = buildTreeManifest(sourceDir)
        if (!manifestsEqual(sourceManifest, sourceNow)) throw new Error('暂存复制期间源会话发生变化')
        const stagedManifest = buildTreeManifest(paths.stageDir)
        const diff = diffTreeManifests(sourceManifest, stagedManifest, { allowExtra: false })
        const structuralDiff = {
          ...diff,
          ok:
            diff.missing.length === 0 &&
            diff.extra.length === 0 &&
            diff.changed.every((item) => sourceFiles.includes(item.path)),
        }
        if (!structuralDiff.ok) throw new Error('暂存目录与源目录的辅助文件不一致')
        const stagedValidation = validateSessionDirectory(paths.stageDir, { expectedId: targetId, expectedCwd: newCwd })
        if (!stagedValidation.ok) throw new Error(`暂存目录校验失败：${stagedValidation.errors[0]}`)
        const stagedRecord = writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'staged', files: stagedManifest.entries })
        if (!stagedRecord.ok) throw new Error(`无法保存暂存迁移记录：${stagedRecord.error}`)
      } catch (error) {
        skipped.push(`${id}（暂存/校验失败：${errorText(error)}）`)
        writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'failed', error: errorText(error) })
        try {
          fs.rmSync(paths.stageDir, { recursive: true, force: true })
        } catch {
          /* keep the manifest for diagnostics */
        }
        continue
      }

      // Move the old directory out of DSH's scanned tree only after staging passed.
      const archived = archiveSourceSession(sourceDir, paths.backupDir, log)
      if (!archived) {
        skipped.push(`${id}（源目录无法移入备份，保留原样）`)
        writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'failed', error: '源目录无法移入备份' })
        continue
      }
      const movedRecord = writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'source-moved' })
      if (!movedRecord.ok) {
        log('warn', `无法保存会话 ${targetId} 的迁移进度（${movedRecord.error}），正在恢复源目录`)
        const restored = moveDirectoryVerified(paths.backupDir, sourceDir)
        if (!restored.ok) log('warn', `恢复源会话 ${id} 失败：${errorText(restored.error)}`)
        writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'failed', error: `保存迁移进度失败：${movedRecord.error}` })
        skipped.push(`${id}（无法保存迁移进度：${movedRecord.error}）`)
        continue
      }
      backups.push({ id: targetId, backupDir: paths.backupDir })

      // Publish the verified staging directory into DSH's session tree.
      const published = publishStagedSession(paths.stageDir, targetDir)
      if (!published.ok) {
        log('warn', `发布会话 ${targetId} 失败：${errorText(published.error)}，正在恢复源目录`)
        if (fs.existsSync(targetDir)) {
          log('warn', `目标 ${targetId} 已存在，避免同一 id 出现在两个项目目录；源会话保留在备份 ${paths.backupDir}`)
        } else {
          const restored = moveDirectoryVerified(paths.backupDir, sourceDir)
          if (!restored.ok) log('warn', `恢复源会话 ${id} 失败：${errorText(restored.error)}`)
        }
        writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'failed', error: errorText(published.error) })
        skipped.push(`${id}（发布失败：${errorText(published.error)}）`)
        continue
      }
      const publishedRecord = writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'published' })
      if (!publishedRecord.ok) {
        // The prior durable phase is "source-moved": if this process dies now,
        // recovery sees the valid target and can finish marking the run done.
        log('warn', `会话 ${targetId} 已发布，但更新迁移进度失败：${publishedRecord.error}`)
      }
      const finalCheck = validateSessionDirectory(targetDir, { expectedId: targetId, expectedCwd: newCwd })
      if (!finalCheck.ok) {
        log('warn', `会话 ${targetId} 发布后校验失败：${finalCheck.errors[0]}，正在回滚`)
        let targetCleared = false
        try {
          quarantineDir(targetDir, 'invalid-target')
          targetCleared = true
        } catch {
          /* the target may be locked; the backup is still intact */
        }
        if (targetCleared || !fs.existsSync(targetDir)) {
          const restored = moveDirectoryVerified(paths.backupDir, sourceDir)
          if (!restored.ok) log('warn', `回滚源会话 ${id} 失败：${errorText(restored.error)}`)
        } else {
          log('warn', `目标 ${targetId} 无法隔离，避免同一 id 出现在两个项目目录；源会话保留在备份 ${paths.backupDir}`)
        }
        writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'failed', error: finalCheck.errors[0] })
        skipped.push(`${id}（发布后校验失败：${finalCheck.errors[0]}）`)
        continue
      }
      const doneRecord = writeSessionManifest(paths.manifestFile, { ...manifest, phase: 'done' })
      if (!doneRecord.ok) log('warn', `会话 ${targetId} 已迁移，但保存完成记录失败：${doneRecord.error}`)
      moved.push(`${id} → ${targetId}`)
      mapping[id] = targetId
    }
  }
  if (moved.length) log('info', `已迁移 DSH 会话：${moved.join('、')}`)
  if (repaired.length) log('info', `已原地修复 DSH 会话日志：${[...new Set(repaired)].join('、')}`)
  if (deduped.length) log('info', `目标已存在且内容一致，旧会话已留备份：${deduped.join('、')}`)
  if (skipped.length) log('warn', `以下 DSH 会话未迁移：${skipped.join('、')}`)
  return { moved, skipped, repaired, deduped, backups, mapping, newCwd }
}

function storedSessionDirs(ids, dshHome) {
  const wanted = new Set(ids)
  const found = new Map([...wanted].map((id) => [id, []]))
  const root = sessionsRoot(dshHome)
  let projects = []
  try {
    projects = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return found
  }
  for (const project of projects) {
    let children = []
    try {
      children = fs.readdirSync(path.join(root, project.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      continue
    }
    for (const child of children) {
      if (wanted.has(child.name)) found.get(child.name).push(path.join(root, project.name, child.name))
    }
  }
  return found
}

/**
 * Relocate only the listed DSH sessions to `rootDir/workspace`, then move their
 * workspace membership with them. The file move itself is delegated to
 * migrateLegacySessions so staging, manifests, hashes and backups stay identical
 * to the existing migration path. Every source stays untouched until the target
 * has been validated, and a later failure rolls the changed sessions back.
 */
export async function relocateBoundQQSessions({
  ids = [],
  rootDir,
  registry = null,
  dshHome = process.env.DSH_HOME,
  log = () => {},
  isLive = () => false,
} = {}) {
  const newCwd = path.join(rootDir, 'workspace')
  const report = {
    ok: true,
    moved: [],
    repaired: [],
    deduped: [],
    skipped: [],
    backups: [],
    mapping: {},
    rolledBack: [],
    memberships: { detached: [], attached: [], warnings: [] },
    newCwd,
  }
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((id) =>
    typeof id === 'string' && id && id !== '.' && id !== '..' && id === path.basename(id) && !/[\\/]/.test(id)))]
  if (!wanted.length) return report
  // 与 sessionsRoot() 一样在缺省时回落到 ~/.dsh。插件运行时不一定带 DSH_HOME 环境变量。
  dshHome = resolveDshHome(dshHome)

  const found = storedSessionDirs(wanted, dshHome)
  const records = []
  for (const id of wanted) {
    const dirs = found.get(id) || []
    if (!dirs.length) continue
    if (dirs.length > 1) {
      report.ok = false
      report.error = `会话 ${id} 同时存在于多个 DSH 项目目录，已停止迁移以避免覆盖`
      return report
    }
    if (isLive(id)) {
      report.ok = false
      report.error = `会话 ${id} 当前仍在使用中，请先关闭该会话并退出 DSH`
      return report
    }
    const check = validateSessionDirectory(dirs[0], { expectedId: id, allowForeignDelivery: true })
    if (!check.ok || !check.header?.cwd) {
      report.ok = false
      report.error = `无法校验当前会话 ${id}：${check.errors?.[0] || '会话 header 缺少 cwd'}`
      return report
    }
    const targetDir = path.join(sessionsRoot(dshHome), projectKey(newCwd), encodeSegment(id))
    if (!samePath(dirs[0], targetDir) && fs.existsSync(targetDir)) {
      report.ok = false
      report.error = `目标位置已有同名会话 ${id}，已停止迁移以避免覆盖`
      return report
    }
    records.push({ id, sourceDir: dirs[0], targetDir, cwd: path.resolve(check.header.cwd) })
  }
  if (!records.length) return report

  const oldRoots = []
  for (const record of records) {
    if (samePath(record.cwd, newCwd)) continue
    const oldRoot = path.dirname(record.cwd)
    if (!oldRoots.some((entry) => entry.toLowerCase() === oldRoot.toLowerCase())) oldRoots.push(oldRoot)
  }

  let result
  try {
    result = migrateLegacySessions({
      rootDir,
      oldRoots,
      dshHome,
      log,
      isLive,
      onlyIds: wanted,
    })
  } catch (error) {
    result = { moved: [], skipped: [`${errorText(error)}`], repaired: [], deduped: [], backups: [], mapping: {} }
  }
  report.moved = [...(result.moved || [])]
  report.repaired = [...(result.repaired || [])]
  report.deduped = [...(result.deduped || [])]
  report.skipped = [...(result.skipped || [])]
  report.backups = [...(result.backups || [])]
  report.mapping = { ...(result.mapping || {}) }

  const failures = []
  for (const record of records) {
    const finalCheck = validateSessionDirectory(record.targetDir, { expectedId: record.id, expectedCwd: newCwd })
    if (!finalCheck.ok) failures.push(`${record.id}（${finalCheck.errors?.[0] || '目标会话不可用'}）`)
  }
  if (!failures.length && report.skipped.length) failures.push(...report.skipped)
  if (failures.length) {
    for (const record of records) {
      if (samePath(record.sourceDir, record.targetDir)) continue
      const backup = report.backups.find((entry) => entry.id === record.id)
      try {
        if (backup && fs.existsSync(record.targetDir)) {
          const quarantine = path.join(migrationDir(dshHome), 'rollback', makeRunId(), encodeSegment(record.id))
          fs.mkdirSync(path.dirname(quarantine), { recursive: true })
          fs.renameSync(record.targetDir, quarantine)
        }
        if (backup && !fs.existsSync(record.sourceDir)) {
          const restored = moveDirectoryVerified(backup.backupDir, record.sourceDir)
          if (!restored.ok) throw restored.error || new Error('恢复旧会话失败')
          report.rolledBack.push(record.id)
        } else if (!backup && fs.existsSync(record.targetDir)) {
          const quarantine = path.join(migrationDir(dshHome), 'rollback', makeRunId(), encodeSegment(record.id))
          fs.mkdirSync(path.dirname(quarantine), { recursive: true })
          fs.renameSync(record.targetDir, quarantine)
        }
      } catch (error) {
        report.memberships.warnings.push(`回滚会话 ${record.id} 失败：${errorText(error)}`)
        log('warn', `回滚会话 ${record.id} 失败：${errorText(error)}`)
      }
    }
    report.ok = false
    report.error = `绑定会话迁移未完成：${failures[0]}`
    if (report.rolledBack.length) report.error += `；已回滚 ${report.rolledBack.join('、')}`
    return report
  }

  if (registry && typeof registry.list === 'function') {
    try {
      let workspaces = await registry.list()
      for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
        if (typeof workspace?.path !== 'string' || samePath(workspace.path, newCwd)) continue
        if (typeof workspace.detachSession !== 'function') continue
        for (const record of records) {
          await workspace.detachSession(record.id)
          report.memberships.detached.push(`${workspace.path} :: ${record.id}`)
        }
      }
      try {
        if (typeof registry.replaceHeaderIndex === 'function' && typeof registry.listStoredHeaders === 'function') {
          await registry.replaceHeaderIndex(await registry.listStoredHeaders())
        }
      } catch (error) {
        report.memberships.warnings.push(`刷新 DSH 会话索引失败：${errorText(error)}`)
      }
      workspaces = await registry.list()
      const target = (Array.isArray(workspaces) ? workspaces : []).find((workspace) =>
        typeof workspace?.path === 'string' && samePath(workspace.path, newCwd))
      if (!target) {
        report.memberships.warnings.push(`未找到目标工作区 ${newCwd}`)
      } else if (typeof target.attachSession === 'function') {
        for (const record of records) {
          await target.attachSession(record.id)
          report.memberships.attached.push(record.id)
        }
      } else {
        report.memberships.warnings.push(`目标工作区 ${newCwd} 不支持添加会话`)
      }
    } catch (error) {
      report.memberships.warnings.push(`同步 DSH 工作区成员失败：${errorText(error)}`)
    }
  }
  return report
}

/** Rewrite account state mappings from the old qq-* session ids to the new id prefix. */
export function migrateLegacyState({ rootDir, log = () => {}, mappings = null } = {}) {
  const accountsDir = path.join(rootDir, 'accounts')
  let names = []
  try {
    names = fs.readdirSync(accountsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return { files: 0, mappings: 0, skipped: [] }
  }
  const allowed = mappings instanceof Map ? mappings : mappings && typeof mappings === 'object' ? new Map(Object.entries(mappings)) : null
  const skipped = []
  let files = 0
  let mappingsWritten = 0
  for (const name of names) {
    const file = path.join(accountsDir, name, 'state.json')
    if (!fs.existsSync(file)) continue
    try {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'))
      const map = state?.agentSessions
      if (!map || typeof map !== 'object') continue
      let changed = false
      for (const [chatKey, id] of Object.entries(map)) {
        if (typeof id !== 'string' || !id.startsWith(LEGACY_SESSION_ID_PREFIX)) continue
        if (allowed && !allowed.has(id)) continue
        map[chatKey] = `${PROJECT_NAME}-${id.slice(LEGACY_SESSION_ID_PREFIX.length)}`
        mappingsWritten += 1
        changed = true
      }
      if (!changed) continue
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backup = `${file}.migration-backup-${stamp}`
      fs.copyFileSync(file, backup)
      if (sha256File(file) !== sha256File(backup)) throw new Error('state.json 备份校验失败')
      writeJsonAtomic(file, state)
      const verify = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!isPlainObject(verify)) throw new Error('state.json 写入后校验失败')
      files += 1
    } catch (error) {
      skipped.push(`${name}（${errorText(error)}）`)
      log('warn', `迁移账号会话映射失败（${name}）：${errorText(error)}`)
    }
  }
  if (mappingsWritten) log('info', `已迁移 ${mappingsWritten} 条账号会话映射（${files} 个 state.json）`)
  return { files, mappings: mappingsWritten, skipped }
}

/**
 * Remove old workspace records only after the corresponding old cwd no longer
 * contains any Session directory. A title-only match is accepted only when its
 * directory no longer exists (the legacy workspace was already removed on disk);
 * a user-created workspace at another existing path is never deleted by title.
 */
export async function migrateLegacyWorkspaces({ registry, oldRoots = [], dshHome = process.env.DSH_HOME, log = () => {} } = {}) {
  if (!registry || typeof registry.list !== 'function' || typeof registry.delete !== 'function') return []
  const legacyPaths = new Set(oldRoots.map((root) => path.join(root, 'workspace').toLowerCase()))
  const root = sessionsRoot(dshHome)
  const removed = []
  let workspaces = []
  try {
    workspaces = registry.list()
  } catch (error) {
    log('warn', `读取 DSH 分区失败：${errorText(error)}`)
    return removed
  }
  for (const ws of workspaces) {
    const pathValue = String(ws?.path ?? '')
    const normalized = pathValue.toLowerCase()
    const isLegacyPath = legacyPaths.has(normalized)
    const isLegacyTitle =
      LEGACY_WORKSPACE_TITLES.includes(ws?.title) &&
      (isLegacyPath || !pathValue || !fs.existsSync(pathValue))
    if (!isLegacyPath && !isLegacyTitle) continue
    // Session migration is only complete when no old project directory still has
    // child session directories. A failed/pending migration must keep the old entry.
    let remaining = []
    if (pathValue) {
      try {
        const projectDir = path.join(root, projectKey(pathValue))
        remaining = fs.readdirSync(projectDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      } catch {
        remaining = []
      }
    }
    if (remaining.length) {
      // The old data folder may have been renamed before this session migration
      // completed, leaving header.cwd pointing at a path that no longer exists.
      // Recreate the empty directory so the retained workspace entry remains
      // attachable (DSH validates header.cwd against the workspace path).
      if (pathValue && !fs.existsSync(pathValue)) {
        try {
          fs.mkdirSync(pathValue, { recursive: true })
          log('warn', `旧 DSH 分区目录不存在，已重建空目录以保留旧入口：${pathValue}`)
        } catch (error) {
          log('warn', `无法重建旧 DSH 分区目录 ${pathValue}：${errorText(error)}`)
        }
      }
      log('warn', `旧 DSH 分区 ${pathValue || ws?.title} 仍有 ${remaining.length} 个会话未迁走，保留旧入口`)
      continue
    }
    try {
      await registry.delete(ws.id)
      removed.push(pathValue || String(ws?.title ?? ws?.id))
    } catch (error) {
      log('warn', `移除旧 DSH 分区失败：${errorText(error)}`)
    }
  }
  if (removed.length) log('info', `已移除旧的 DSH 分区记录：${removed.join('、')}`)
  return removed
}

/* ------------------------------------------------------------------ */
/* Legacy data directory (A11)                                         */
/* ------------------------------------------------------------------ */

function dataDirRunBase(base) {
  return path.join(path.resolve(base), MIGRATION_DIR_NAME, 'data-dir')
}

function dataDirManifestFile(base, runId) {
  return path.join(dataDirRunBase(base), runId, 'manifest.json')
}

function rewriteDataRootPointer(newDir, oldDir) {
  const file = path.join(newDir, 'settings.json')
  if (!fs.existsSync(file)) return ''
  let settings
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return ''
  }
  const current = String(settings?.dataRoot ?? '').trim()
  if (!current) return ''
  const oldResolved = path.resolve(oldDir)
  const currentResolved = path.resolve(current)
  const oldLower = oldResolved.toLowerCase()
  const currentLower = currentResolved.toLowerCase()
  if (currentLower !== oldLower && !currentLower.startsWith(`${oldLower}${path.sep}`)) return ''
  const relative = path.relative(oldResolved, currentResolved)
  const next = relative ? path.join(newDir, relative) : newDir
  const backup = `${file}.before-migration-${Date.now()}`
  try {
    fs.copyFileSync(file, backup)
    writeJsonAtomic(file, { ...settings, dataRoot: next })
    return next
  } catch {
    return ''
  }
}

function archiveLegacyDataDir(oldDir, backupDir, log) {
  const moved = moveDirectoryVerified(oldDir, backupDir)
  if (!moved.ok) {
    log('warn', `旧数据目录 ${oldDir} 无法改名到 ${backupDir}（${errorText(moved.error)}）；新目录已完整，旧目录保留`)
    return false
  }
  return true
}

function listOldDataDirs(base, oldNames) {
  const found = []
  for (const name of oldNames) {
    const dir = path.join(base, name)
    if (fs.existsSync(dir)) found.push({ name, dir })
  }
  return found
}

function isFilePrefixOf(shortFile, longFile) {
  try {
    const shortStat = fs.statSync(shortFile)
    const longStat = fs.statSync(longFile)
    if (shortStat.size >= longStat.size) return false
    const fdShort = fs.openSync(shortFile, 'r')
    const fdLong = fs.openSync(longFile, 'r')
    try {
      const chunk = Buffer.allocUnsafe(1024 * 1024)
      let offset = 0
      for (;;) {
        const bytes = fs.readSync(fdShort, chunk, 0, chunk.length, offset)
        if (!bytes) return true
        const longChunk = Buffer.allocUnsafe(bytes)
        fs.readSync(fdLong, longChunk, 0, bytes, offset)
        if (!chunk.subarray(0, bytes).equals(longChunk)) return false
        offset += bytes
      }
    } finally {
      fs.closeSync(fdShort)
      fs.closeSync(fdLong)
    }
  } catch {
    return false
  }
}

/**
 * Decide whether an existing `newDir` looks like an interrupted copy of an old
 * directory (no new-only paths, every file identical or a byte-prefix truncation).
 */
function looksLikeIncompleteCopy(oldDir, newDir) {
  let oldManifest
  let newManifest
  try {
    oldManifest = buildTreeManifest(oldDir)
    newManifest = buildTreeManifest(newDir)
  } catch {
    return false
  }
  const oldMap = new Map(oldManifest.entries.map((entry) => [entry.path, entry]))
  for (const entry of newManifest.entries) {
    const old = oldMap.get(entry.path)
    if (!old || old.type !== entry.type) return false
    if (entry.type === 'file') {
      if (old.sha256 === entry.sha256) continue
      if (!isFilePrefixOf(path.join(newDir, ...entry.path.split('/')), path.join(oldDir, ...entry.path.split('/')))) return false
    } else if (entry.type === 'symlink') {
      if (old.link !== entry.link) return false
    }
  }
  return true
}

function stageCopyAndPublish({ base, oldDir, newDir, oldName, log }) {
  const runId = makeRunId()
  const runDir = path.join(dataDirRunBase(base), runId)
  const stageDir = path.join(runDir, 'stage')
  const backupDir = uniquePath(`${oldDir}.migrated-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  const manifestFile = dataDirManifestFile(base, runId)
  const manifest = {
    version: 1,
    kind: 'legacy-data-dir',
    runId,
    phase: 'copying',
    base: path.resolve(base),
    oldName,
    source: oldDir,
    target: newDir,
    stage: stageDir,
    backup: backupDir,
    createdAt: new Date().toISOString(),
  }
  writeJsonAtomic(manifestFile, manifest)
  const copied = copyTreeVerified(oldDir, stageDir)
  if (!copied.ok) {
    writeJsonAtomic(manifestFile, { ...manifest, phase: 'failed', error: copied.error })
    log('warn', `旧数据目录 ${oldDir} 暂存复制失败：${copied.error}`)
    return { ok: false, error: copied.error }
  }
  writeJsonAtomic(manifestFile, { ...manifest, phase: 'verified', sourceManifest: copied.manifest })
  let published
  try {
    fs.mkdirSync(path.dirname(newDir), { recursive: true })
    fs.renameSync(stageDir, newDir)
    published = { ok: true }
  } catch (error) {
    if (fs.existsSync(newDir)) {
      published = { ok: false, error: `目标目录在发布前出现：${errorText(error)}` }
    } else {
      published = copyTreeVerified(stageDir, newDir)
      if (published.ok) {
        try {
          fs.rmSync(stageDir, { recursive: true, force: true })
        } catch {
          /* the copy in newDir already verified */
        }
      }
    }
  }
  if (!published.ok) {
    writeJsonAtomic(manifestFile, { ...manifest, phase: 'failed', error: published.error })
    log('warn', `旧数据目录 ${oldDir} 发布失败：${published.error}`)
    return { ok: false, error: published.error }
  }
  const targetManifest = buildTreeManifest(newDir)
  if (!manifestsEqual(copied.manifest, targetManifest)) {
    writeJsonAtomic(manifestFile, { ...manifest, phase: 'failed', error: '发布后的目录与源清单不一致' })
    log('warn', `旧数据目录 ${oldDir} 发布后校验失败，保留旧目录与新目录`)
    return { ok: false, error: '发布后校验失败', backup: backupDir }
  }
  writeJsonAtomic(manifestFile, { ...manifest, phase: 'published' })
  const archived = archiveLegacyDataDir(oldDir, backupDir, log)
  writeJsonAtomic(manifestFile, { ...manifest, phase: archived ? 'done' : 'published', backup: backupDir })
  const pointer = rewriteDataRootPointer(newDir, oldDir)
  return { ok: true, from: oldDir, to: newDir, backup: archived ? backupDir : '', pointer, runDir }
}

function mergeOldDataDir({ base, oldDir, newDir, newDirQuarantine, log }) {
  const runId = makeRunId()
  const runDir = path.join(dataDirRunBase(base), runId)
  const stageDir = path.join(runDir, 'stage')
  const conflictDir = path.join(runDir, 'conflicts')
  const oldManifest = buildTreeManifest(oldDir)
  const newBefore = buildTreeManifest(newDir)
  const copied = copyTreeVerified(oldDir, stageDir)
  if (!copied.ok) {
    log('warn', `旧数据目录 ${oldDir} 合并前暂存复制失败：${copied.error}`)
    return { ok: false, error: copied.error }
  }
  const conflicts = []
  const copiedFiles = []
  try {
    for (const entry of oldManifest.entries) {
      const targetPath = path.join(newDir, ...entry.path.split('/'))
      if (!fs.existsSync(targetPath)) {
        const result = copyStagedEntry(stageDir, entry, newDir)
        if (!result.ok) throw new Error(`${entry.path}: ${result.error}`)
        if (entry.type === 'file') copiedFiles.push(entry.path)
        continue
      }
      const targetStat = fs.lstatSync(targetPath)
      const targetEntry = {
        type: statType(targetStat),
        size: targetStat.size,
        sha256: statType(targetStat) === 'file' ? sha256File(targetPath) : '',
      }
      if (entry.type === 'dir') {
        if (targetEntry.type !== 'dir') {
          conflicts.push({ path: entry.path, source: entry, target: targetEntry, kind: 'type-mismatch' })
        }
        continue
      }
      if (entry.type === 'symlink') {
        if (targetEntry.type === 'symlink' && fs.readlinkSync(targetPath) === entry.link) continue
        conflicts.push({ path: entry.path, source: entry, target: targetEntry, kind: 'content' })
        const conflictPath = path.join(conflictDir, ...entry.path.split('/'))
        fs.mkdirSync(path.dirname(conflictPath), { recursive: true })
        try {
          fs.symlinkSync(entry.link, conflictPath, entry.link)
        } catch {
          /* best effort */
        }
        continue
      }
      if (entry.type !== 'file') {
        conflicts.push({ path: entry.path, source: entry, target: targetEntry, kind: 'unsupported' })
        continue
      }
      if (targetEntry.type === 'file' && targetEntry.size === entry.size && targetEntry.sha256 === entry.sha256) continue
      conflicts.push({ path: entry.path, source: entry, target: targetEntry, kind: 'content' })
      const conflictPath = path.join(conflictDir, ...entry.path.split('/'))
      const stagedSource = path.join(stageDir, ...entry.path.split('/'))
      const saved = copyFileVerified(stagedSource, conflictPath)
      if (!saved.ok) throw new Error(`${entry.path}: 冲突备份失败（${saved.error}）`)
    }
    const newAfter = buildTreeManifest(newDir)
    // Pre-existing target entries must be untouched; every old entry must be
    // identical in the target or preserved in the conflict directory.
    const beforeMap = new Map(newBefore.entries.map((entry) => [entry.path, entry]))
    for (const entry of newAfter.entries) {
      const prior = beforeMap.get(entry.path)
      if (prior && (prior.type !== entry.type || prior.size !== entry.size || prior.sha256 !== entry.sha256)) {
        throw new Error(`合并期间目标文件发生变化：${entry.path}`)
      }
    }
    const conflictPaths = new Set(conflicts.map((item) => item.path))
    for (const entry of oldManifest.entries) {
      const got = newAfter.entries.find((item) => item.path === entry.path)
      if (entry.type === 'dir') {
        if (!got || got.type !== 'dir') throw new Error(`合并后目标缺少目录：${entry.path}`)
        continue
      }
      const same = got && got.type === entry.type && got.sha256 === entry.sha256
      if (!same && !conflictPaths.has(entry.path)) throw new Error(`合并后源文件未落位：${entry.path}`)
    }
    const notes = verifyNotesPair(oldDir, newDir, { mode: 'merge' })
    if (!notes.ok) throw new Error(notes.error)
    const backupDir = uniquePath(`${oldDir}.migrated-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    const archived = archiveLegacyDataDir(oldDir, backupDir, log)
    const pointer = rewriteDataRootPointer(newDir, oldDir)
    const manifestFile = path.join(runDir, 'manifest.json')
    writeJsonAtomic(manifestFile, {
      version: 1,
      kind: 'legacy-data-dir',
      runId,
      phase: archived ? 'done' : 'merged',
      base: path.resolve(base),
      source: oldDir,
      target: newDir,
      backup: archived ? backupDir : '',
      conflicts,
      copied: copiedFiles,
      notes: notes.warning ? [notes.warning] : [],
      createdAt: new Date().toISOString(),
    })
    return {
      ok: true,
      merged: copiedFiles,
      conflicts,
      backup: archived ? backupDir : '',
      pointer,
      runDir,
      conflictDir: conflicts.length ? conflictDir : '',
      quarantined: newDirQuarantine,
    }
  } catch (error) {
    removeCopiedEntries(copiedFiles, newDir)
    log('warn', `旧数据目录 ${oldDir} 合并失败：${errorText(error)}；源与目标保持原样（新复制项已撤回）`)
    return { ok: false, error: errorText(error) }
  }
}

function recoverDataDirMigrations(base, { log }) {
  const baseDir = dataDirRunBase(base)
  let runs = []
  try {
    runs = fs.readdirSync(baseDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return
  }
  for (const run of runs) {
    const manifestFile = path.join(baseDir, run, 'manifest.json')
    const manifest = readJsonFile(manifestFile)
    if (!manifest || manifest.kind !== 'legacy-data-dir') continue
    if (manifest.phase === 'done' || manifest.phase === 'failed' || manifest.phase === 'merged') continue
    const { source, target, stage, backup } = manifest
    if (!source || !target || !stage || !backup) continue
    try {
      if (fs.existsSync(target)) {
        if (manifest.sourceManifest) {
          const targetManifest = buildTreeManifest(target)
          if (!manifestsEqual(manifest.sourceManifest, targetManifest)) {
            log('warn', `旧数据目录恢复：${target} 与暂存清单不一致，保留源与目标等待人工确认`)
            continue
          }
        }
        const sourceExists = fs.existsSync(source)
        if (sourceExists) {
          const archived = archiveLegacyDataDir(source, uniquePath(backup), log)
          writeJsonAtomic(manifestFile, { ...manifest, phase: archived ? 'done' : 'published' })
        } else {
          writeJsonAtomic(manifestFile, { ...manifest, phase: 'done' })
        }
        const pointer = rewriteDataRootPointer(target, source)
        if (pointer) log('info', `旧数据目录恢复：已把 dataRoot 指针改到 ${pointer}`)
        continue
      }
      if (fs.existsSync(source)) {
        // Source is intact and target never appeared; normal migration retries it.
        continue
      }
      if (fs.existsSync(backup)) {
        const restored = moveDirectoryVerified(backup, source)
        if (restored.ok) {
          writeJsonAtomic(manifestFile, { ...manifest, phase: 'failed', error: '目标未发布，已从备份恢复源目录' })
          log('warn', `旧数据目录恢复：已从备份恢复 ${source}`)
        }
        continue
      }
      if (fs.existsSync(stage)) {
        const stagedManifest = buildTreeManifest(stage)
        if (manifest.sourceManifest && manifestsEqual(manifest.sourceManifest, stagedManifest)) {
          const published = moveDirectoryVerified(stage, target)
          if (published.ok) {
            writeJsonAtomic(manifestFile, { ...manifest, phase: 'done' })
            const pointer = rewriteDataRootPointer(target, source)
            log('info', `旧数据目录恢复：已发布暂存目录到 ${target}${pointer ? `（dataRoot → ${pointer}）` : ''}`)
          }
        }
      }
    } catch (error) {
      log('warn', `旧数据目录恢复失败（${run}）：${errorText(error)}`)
    }
  }
}

/**
 * Migrate the old `fishbowl` / `qq-bot` plugin data folder into the new name.
 * A fresh copy is verified in staging before it becomes the new folder; an
 * interrupted legacy copy (a partial new folder) is quarantined and rebuilt,
 * while a new folder containing independent data is merged additively with
 * conflicts preserved on both sides. The old folder is renamed to
 * `<old>.migrated-<stamp>` (never deleted) and any `dataRoot` pointer inside it
 * is updated.
 */
export function migrateRenamedDataDir({
  bases = [],
  newName = DATA_DIR_NAME,
  oldNames = LEGACY_DATA_DIR_NAMES,
  log = () => {},
} = {}) {
  const migrated = []
  const recovered = []
  const conflicts = []
  const skipped = []
  const seen = new Set()
  for (const base of bases) {
    const resolvedBase = path.resolve(base)
    if (seen.has(resolvedBase.toLowerCase())) continue
    seen.add(resolvedBase.toLowerCase())
    try {
      recoverDataDirMigrations(resolvedBase, { log })
    } catch (error) {
      log('warn', `恢复旧数据目录迁移失败（${resolvedBase}）：${errorText(error)}`)
    }
    const newDir = path.join(resolvedBase, newName)
    const oldDirs = listOldDataDirs(resolvedBase, oldNames)
    if (!oldDirs.length) continue
    for (const { dir: oldDir, name: oldName } of oldDirs) {
      if (!fs.existsSync(oldDir)) continue
      if (fs.existsSync(newDir) && !fs.statSync(newDir).isDirectory()) {
        skipped.push(`${oldName}（目标路径不是目录：${newDir}）`)
        continue
      }
      if (!fs.existsSync(newDir)) {
        const result = stageCopyAndPublish({ base: resolvedBase, oldDir, newDir, oldName, log })
        if (result.ok) {
          migrated.push(result)
          if (result.pointer) recovered.push(`dataRoot → ${result.pointer}`)
        } else {
          skipped.push(`${oldName}（${result.error}）`)
        }
        continue
      }
      if (looksLikeIncompleteCopy(oldDir, newDir)) {
        let quarantined = ''
        try {
          quarantined = quarantineDir(newDir, 'incomplete')
          log('warn', `发现旧数据迁移留下的半成品目录 ${newDir}，已隔离到 ${quarantined}，从 ${oldDir} 重新完整复制`)
        } catch (error) {
          skipped.push(`${oldName}（半成品目录无法隔离：${errorText(error)}）`)
          continue
        }
        const result = stageCopyAndPublish({ base: resolvedBase, oldDir, newDir, oldName, log })
        if (result.ok) {
          migrated.push({ ...result, quarantined })
          if (result.pointer) recovered.push(`dataRoot → ${result.pointer}`)
        } else {
          skipped.push(`${oldName}（${result.error}）`)
        }
        continue
      }
      const merged = mergeOldDataDir({ base: resolvedBase, oldDir, newDir, newDirQuarantine: '', log })
      if (merged.ok) {
        migrated.push({ ...merged, from: oldDir, to: newDir })
        for (const item of merged.conflicts ?? []) conflicts.push({ from: oldName, ...item })
        if (merged.pointer) recovered.push(`dataRoot → ${merged.pointer}`)
      } else {
        skipped.push(`${oldName}（${merged.error}）`)
      }
    }
  }
  if (migrated.length) {
    log('info', `旧数据目录迁移完成：${migrated.map((item) => `${item.from} → ${item.to}${item.quarantined ? `（半成品已隔离到 ${item.quarantined}）` : ''}`).join('；')}`)
  }
  if (conflicts.length) log('warn', `旧数据目录与现有目录存在 ${conflicts.length} 个冲突，源版本已留在迁移备份目录`)
  if (skipped.length) log('warn', `旧数据目录迁移未完成：${skipped.join('；')}`)
  return { migrated, recovered, conflicts, skipped }
}

/* ------------------------------------------------------------------ */
/* Data-root account migration (A13)                                   */
/* ------------------------------------------------------------------ */

/**
 * Copy one account directory into a fresh data-root destination.
 *
 * The migration is deliberately all-or-nothing and never merges with an
 * existing account directory: an older target could contain unrelated notes or
 * chats, and a merge cannot prove that the new root is an exact copy of the
 * source. The caller switches its data-root pointer only after this function
 * reports success. The old root and all source files are left untouched.
 */
export function applyDataRootMigration({ sourceDir, targetDir, targetRoot, featureDirs = [], runId = makeRunId() } = {}) {
  const source = path.resolve(sourceDir ?? '')
  const target = path.resolve(targetDir ?? '')
  const root = path.resolve(targetRoot ?? '')
  if (!sourceDir || !targetDir || !targetRoot) return { ok: false, step: 'validate', error: '缺少 sourceDir/targetDir/targetRoot' }
  if (!Array.isArray(featureDirs)) return { ok: false, step: 'validate', error: 'featureDirs 必须是数组' }
  if (target === source) return { ok: false, step: 'validate', error: '目标账号目录就是源账号目录，不需要迁移' }
  if (!fs.existsSync(source)) return { ok: false, step: 'validate', error: `源账号目录不存在：${source}` }
  if (fs.existsSync(target)) {
    if (!fs.statSync(target).isDirectory()) {
      return { ok: false, step: 'validate', error: `目标账号路径不是目录，拒绝迁移：${target}` }
    }
    let entries
    try {
      entries = fs.readdirSync(target)
    } catch (error) {
      return { ok: false, step: 'validate', error: `无法读取目标账号目录：${errorText(error)}` }
    }
    if (entries.length) {
      return {
        ok: false,
        step: 'target-not-empty',
        error: `目标账号目录已经有内容，请选择一个全新的目录；旧数据未改动：${target}`,
      }
    }
  }
  const features = []
  const featureTargets = new Set()
  for (const input of featureDirs) {
    const id = String(input?.id ?? '').trim() || '(unknown)'
    if (!input?.sourceDir || !input?.targetDir) {
      return { ok: false, step: 'validate', error: `可选功能「${id}」缺少迁移路径` }
    }
    const featureSource = path.resolve(String(input.sourceDir))
    const featureTarget = path.resolve(String(input.targetDir))
    const relativeTarget = path.relative(root, featureTarget)
    const parts = relativeTarget.split(path.sep)
    if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget)) {
      return { ok: false, step: 'validate', error: `可选功能「${id}」的目标目录必须在目标数据根内：${featureTarget}` }
    }
    if (parts.length < 2 || parts[0].toLowerCase() !== 'extras') {
      return { ok: false, step: 'validate', error: `可选功能「${id}」的目标目录必须是 extras/<功能目录>` }
    }
    const targetKey = process.platform === 'win32' ? featureTarget.toLowerCase() : featureTarget
    if (featureTargets.has(targetKey)) {
      return { ok: false, step: 'validate', error: `可选功能「${id}」的目标目录重复：${featureTarget}` }
    }
    if (featureSource === featureTarget) {
      return { ok: false, step: 'validate', error: `可选功能「${id}」的源目录就是目标目录，不需要迁移` }
    }
    let sourceStat
    try {
      sourceStat = fs.lstatSync(featureSource)
    } catch (error) {
      return { ok: false, step: 'validate', error: `可选功能「${id}」的源目录不存在：${featureSource}` }
    }
    if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
      return { ok: false, step: 'validate', error: `可选功能「${id}」的源目录不是普通目录：${featureSource}` }
    }
    if (fs.existsSync(featureTarget)) {
      return { ok: false, step: 'target-not-empty', error: `目标可选功能目录已经存在，请选择全新的目标数据根；旧数据未改动：${featureTarget}` }
    }
    featureTargets.add(targetKey)
    features.push({ id, sourceDir: featureSource, targetDir: featureTarget })
  }
  if (!fs.existsSync(root)) {
    try {
      fs.mkdirSync(root, { recursive: true })
    } catch (error) {
      return { ok: false, step: 'validate', error: `目标根目录不可创建：${errorText(error)}` }
    }
  }
  let sourceManifest
  try {
    sourceManifest = buildTreeManifest(source)
  } catch (error) {
    return { ok: false, step: 'snapshot', error: `读取源清单失败：${errorText(error)}` }
  }
  const sourceNotes = inspectNotesPair(source)
  if (sourceNotes.hasBin !== sourceNotes.hasKey) {
    return { ok: false, step: 'verify', error: '源 notes.bin / notes.key 不成对，已停止迁移并保留源' }
  }

  const runDir = path.join(root, MIGRATION_DIR_NAME, 'data-root', runId)
  const stageDir = path.join(runDir, 'stage')
  let copied
  try {
    copied = copyTreeVerified(source, stageDir)
  } catch (error) {
    return { ok: false, step: 'copy', error: `复制失败：${errorText(error)}` }
  }
  if (!copied.ok) return { ok: false, step: 'copy', error: copied.error }
  const stagedNotes = verifyNotesPair(source, stageDir, { mode: 'overwrite' })
  if (!stagedNotes.ok) return { ok: false, step: 'verify', error: stagedNotes.error }
  const copiedSummary = { files: copied.manifest.fileCount, bytes: copied.manifest.totalBytes }
  const preparedFeatures = []
  for (let index = 0; index < features.length; index += 1) {
    const feature = features[index]
    const stage = path.join(runDir, 'feature-stages', String(index))
    const copiedFeature = copyTreeVerified(feature.sourceDir, stage)
    if (!copiedFeature.ok) {
      return {
        ok: false,
        step: 'copy',
        feature: feature.id,
        error: `可选功能「${feature.id}」复制失败：${copiedFeature.error}`,
      }
    }
    preparedFeatures.push({
      ...feature,
      stageDir: stage,
      sourceManifest: copiedFeature.manifest,
      targetManifest: null,
      copied: { files: copiedFeature.manifest.fileCount, bytes: copiedFeature.manifest.totalBytes },
      published: false,
    })
  }

  let publishStarted = false
  try {
    if (fs.existsSync(target)) {
      // Allow a directory the user already created, but never publish over a
      // file that appeared there while the copy was being verified.
      if (!fs.statSync(target).isDirectory() || fs.readdirSync(target).length) {
        throw new Error(`目标账号目录已经不是空目录：${target}`)
      }
      fs.rmdirSync(target)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    publishStarted = true
    const moved = moveDirectoryVerified(stageDir, target)
    if (!moved.ok) throw new Error(`发布暂存目录失败：${moved.error}`)
    const targetManifest = buildTreeManifest(target)
    const diff = diffTreeManifests(sourceManifest, targetManifest)
    if (!diff.ok) {
      throw new Error(`目标与源清单不一致：${[...diff.missing, ...diff.extra, ...diff.changed.map((item) => item.path)].slice(0, 3).join('、')}`)
    }
    const notes = verifyNotesPair(source, target, { mode: 'overwrite' })
    if (!notes.ok) throw new Error(notes.error)
    const sourceNow = buildTreeManifest(source)
    if (!manifestsEqual(sourceManifest, sourceNow)) throw new Error('迁移期间源账号目录发生变化')
    for (const feature of preparedFeatures) {
      if (fs.existsSync(feature.targetDir)) throw new Error(`目标可选功能目录已出现，拒绝覆盖：${feature.targetDir}`)
      fs.mkdirSync(path.dirname(feature.targetDir), { recursive: true })
      const movedFeature = moveDirectoryVerified(feature.stageDir, feature.targetDir)
      if (!movedFeature.ok) throw new Error(`可选功能「${feature.id}」发布失败：${movedFeature.error}`)
      feature.published = true
      const actual = buildTreeManifest(feature.targetDir)
      const featureDiff = diffTreeManifests(feature.sourceManifest, actual)
      if (!featureDiff.ok) {
        throw new Error(`可选功能「${feature.id}」与源清单不一致：${[...featureDiff.missing, ...featureDiff.extra, ...featureDiff.changed.map((item) => item.path)].slice(0, 3).join('、')}`)
      }
      const featureSourceNow = buildTreeManifest(feature.sourceDir)
      if (!manifestsEqual(feature.sourceManifest, featureSourceNow)) {
        throw new Error(`迁移期间可选功能「${feature.id}」目录发生变化`)
      }
      feature.targetManifest = actual
    }
    writeJsonAtomic(path.join(runDir, 'manifest.json'), {
      version: 1,
      kind: 'data-root',
      runId,
      phase: 'done',
      source,
      target,
      copied: copiedSummary,
      features: preparedFeatures.map((feature) => ({
        id: feature.id,
        source: feature.sourceDir,
        target: feature.targetDir,
        copied: feature.copied,
      })),
      createdAt: new Date().toISOString(),
    })
    return {
      ok: true,
      runId,
      runDir,
      copied: copiedSummary,
      targetManifest,
      notes,
      features: preparedFeatures.map((feature) => ({
        id: feature.id,
        sourceDir: feature.sourceDir,
        targetDir: feature.targetDir,
        copied: feature.copied,
      })),
    }
  } catch (error) {
    // A published target can only be the fresh copy: the destination was
    // verified empty immediately before publishing. Quarantine it instead of
    // deleting it so diagnostics survive, and leave the source/pointer alone.
    try {
      for (const feature of preparedFeatures) {
        if (feature.published && fs.existsSync(feature.targetDir)) quarantineDir(feature.targetDir, 'failed')
      }
      if (publishStarted && fs.existsSync(target)) quarantineDir(target, 'failed')
    } catch (rollbackError) {
      logNoop(`dataRoot publish rollback: ${errorText(rollbackError)}`)
    }
    return { ok: false, step: 'publish', error: errorText(error) }
  }
}

function logNoop() {
  /* Rollback diagnostics are surfaced through the returned error; keep this
   * helper so a failed rollback never hides the original failure. */
}
