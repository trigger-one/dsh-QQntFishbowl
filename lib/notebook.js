/**
 * 鱼鱼的小本本 —— 模型专用的加密记录本。
 *
 * 落盘两份文件（都在账号数据目录下）：
 *   notes.key  只有"用了哪种加密方式 + DPAPI 包裹后的主密钥"；模型首次写入时选模式。
 *   notes.bin  整本 AES-256-GCM 密文。
 * 首次初始化时先写 notes.key.pending / notes.bin.pending，两份都从磁盘读回验证后
 * 才按「先 key 后 bin」提交成正式文件；崩溃留下的 pending 在下次使用时会校验后恢复，
 * 校验不过则隔离成 *.broken-<ts>，绝不覆盖已有正式数据。
 *
 * 约束：
 * - 只有模型（dsh-QQntFishbowl 的 QQ 会话）能通过工具读写；设置页、HTTP 接口都不碰它；
 * - 纯数据文件，没有可执行形态；
 * - 单行 ≤200 字、整本 ≤2000 行；读永远最多一页 10 条（除非按日期/范围取全部）；
 * - notes.key 丢失 = 记录不可恢复（不尝试重建、不自动删 notes.bin）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const VERSION = 1;
const PAGE_SIZE = 10;
const MAX_LINES = 2000;
const MAX_TEXT = 200;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(message) {
  const error = new Error(message);
  error.code = 'NOTEBOOK';
  throw error;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/** 本地日期的 YYYY-MM-DD。 */
export function localDate(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地时间 HH:MM。 */
function localClock(ts = Date.now()) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isDate(text) {
  if (!DATE_RE.test(String(text))) return false;
  const [y, m, d] = String(text).split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

/** 用 PowerShell 调 Windows DPAPI（CurrentUser）包裹/解开字节串；失败返回 null。 */
function dpapi(base64Input, direction) {
  const action = direction === 'protect' ? 'Protect' : 'Unprotect';
  const script = [
    `$bytes=[Convert]::FromBase64String('${base64Input}')`,
    `$out=[Security.Cryptography.ProtectedData]::${action}($bytes,$null,'CurrentUser')`,
    '[Convert]::ToBase64String($out)',
  ].join('; ');
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 },
    );
    if (result.status !== 0) return null;
    const text = String(result.stdout ?? '').trim();
    if (!text) return null;
    return text;
  } catch {
    return null;
  }
}

/** 尽力把密钥文件收紧到当前用户；返回结果，失败由调用方记录（ACL 只是加分项，不阻止初始化）。 */
function tightenAcl(file) {
  try {
    const user = process.env.USERNAME;
    if (!user) return { ok: false, reason: 'no-user' };
    const result = spawnSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
    });
    if (result?.error) return { ok: false, reason: 'spawn-error', code: result.error.code ?? 'SPAWN' };
    if (result?.status !== 0) return { ok: false, reason: 'icacls-failed', status: result?.status ?? null };
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'exception', code: error?.code ?? 'EXCEPTION' };
  }
}

/** 目录 fsync 是尽力而为：失败不影响已完成的原子替换。 */
function fsyncDirectory(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best-effort */
  }
}

function atomicWrite(file, data) {
  const expected = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, expected, { flag: 'wx', mode: 0o600 });
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'r+');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    const back = fs.readFileSync(tmp);
    if (!back.equals(expected)) {
      const error = new Error('写盘后读回校验不一致');
      error.code = 'EVERIFY';
      throw error;
    }
    fs.renameSync(tmp, file);
    fsyncDirectory(path.dirname(file));
    return file;
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function stampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '');
}

function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, data]).toString('base64');
}

function decrypt(key, blob) {
  const raw = Buffer.from(String(blob), 'base64');
  if (raw.length < 12 + 16) fail('本子文件损坏（密文长度不对）');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    fail('本子无法解密：notes.key 与 notes.bin 不匹配（或密钥文件已被替换）');
  }
}

/**
 * 一本小本本。一个 QQ 账号一份；切换账号就是另一个实例/目录。
 */
export class Notebook {
  constructor({ dir, log = () => {}, deps = {} }) {
    this.dir = dir;
    this.log = typeof log === 'function' ? log : () => {};
    // 测试可注入 DPAPI / ACL 实现；生产环境走默认实现。
    this.deps = {
      dpapi: typeof deps?.dpapi === 'function' ? deps.dpapi : dpapi,
      tightenAcl: typeof deps?.tightenAcl === 'function' ? deps.tightenAcl : tightenAcl,
    };
    this.key = null;
    this.meta = null;
    this.lastAclResult = null;
    this._warnedWeak = false;
    this._warnedAcl = new Set();
    this._warnedPending = new Set();
    this._bindPaths(dir);
  }

  _bindPaths(dir) {
    this.dir = dir;
    this.binPath = path.join(dir, 'notes.bin');
    this.keyPath = path.join(dir, 'notes.key');
    this.pendingBinPath = path.join(dir, 'notes.bin.pending');
    this.pendingKeyPath = path.join(dir, 'notes.key.pending');
  }

  exists() {
    // pending 完整时，下一次「是否已初始化」的检查也顺手完成恢复（校验通过才会提交正式文件）。
    try {
      const recovery = this._recoverPending();
      if (recovery.kind === 'error') {
        this._noteRecoveryOnce(
          'recovery-error',
          'warn',
          `小本本恢复检查未完成（${recovery.reason ?? recovery.error?.reason ?? '未知原因'}）：本次不会覆盖任何 notes.* 文件`,
        );
      }
    } catch (error) {
      this.log('warn', `小本本恢复检查失败：${error?.message ?? error}`);
    }
    return fs.existsSync(this.keyPath) && fs.existsSync(this.binPath);
  }

  /**
   * 跟随账号目录 / 数据根切换：换目录、丢掉缓存的主密钥与 meta。
   * 插件在 `store.useDir()` 之后调用它，保证「一个 QQ 号一本小本本」。
   */
  rebind(dir) {
    const next = String(dir ?? '');
    if (!next || next === this.dir) return false;
    this._bindPaths(next);
    this.key = null;
    this.meta = null;
    this.lastAclResult = null;
    this._warnedWeak = false;
    this._warnedAcl = new Set();
    this._warnedPending = new Set();
    return true;
  }

  _noteRecoveryOnce(key, kind, text) {
    if (this._warnedPending.has(key)) return;
    this._warnedPending.add(key);
    this.log(kind, text);
  }

  /** DPAPI 不可用/未使用时明确说明弱保护（只影响静态文件保护强度，读写语义不变）。 */
  _noteWeakProtection() {
    if (this._warnedWeak) return;
    this._warnedWeak = true;
    this.log(
      'warn',
      '小本本当前使用「仅 ACL」的弱保护：DPAPI 不可用或初始化时未能使用，notes.key 里保存的是未加密的密钥（base64）；读写不受影响，但静态文件保护强度低于 DPAPI 模式',
    );
  }

  _noteAclFailure(result) {
    const reason = String(result?.reason ?? result?.code ?? '未知原因');
    if (this._warnedAcl.has(reason)) return;
    this._warnedAcl.add(reason);
    this.log('warn', `收紧 notes.key 权限失败（${reason}）：文件仍可正常读写，但 ACL 没有收紧；请检查当前用户对 ${path.basename(this.keyPath)} 的权限`);
  }

  /** 运行 ACL 收紧并记录结果；失败可见（返回结果 + 警告日志），但不阻止初始化/恢复。 */
  _applyAcl(file) {
    let result;
    try {
      result = this.deps.tightenAcl(file);
    } catch (error) {
      result = { ok: false, reason: 'exception', code: error?.code ?? 'EXCEPTION' };
    }
    if (result === true) result = { ok: true };
    else if (result === false || result === undefined || result === null) result = { ok: false, reason: 'unknown' };
    else if (typeof result === 'object') result = { ...result, ok: result.ok === true };
    else result = { ok: false, reason: 'unknown' };
    this.lastAclResult = result;
    if (!result.ok) this._noteAclFailure(result);
    return result;
  }

  /**
   * 读一个 key 文件并校验元数据/DPAPI/密钥长度；不抛异常，失败以 reason/transient 返回。
   * `strict` 用于 pending 文件：必须带合法的 cipher 与 dpapi 字段（正式 key 为兼容旧格式可缺省）。
   */
  _readKeyFile(file, { strict = false } = {}) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      return { ok: false, reason: 'read-error', code: error?.code ?? 'EREAD', transient: true };
    }
    let meta;
    try {
      meta = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'bad-json', transient: false };
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { ok: false, reason: 'bad-meta', transient: false };
    if (typeof meta.wrapped !== 'string' || !meta.wrapped) return { ok: false, reason: 'bad-meta', transient: false };
    if (meta.version !== VERSION) return { ok: false, reason: 'bad-version', transient: false };
    if (strict) {
      if (meta.cipher !== 'random' && meta.cipher !== 'passphrase') return { ok: false, reason: 'bad-cipher', transient: false };
      if (typeof meta.dpapi !== 'boolean') return { ok: false, reason: 'bad-meta', transient: false };
    } else {
      if (meta.cipher !== undefined && meta.cipher !== 'random' && meta.cipher !== 'passphrase') {
        return { ok: false, reason: 'bad-cipher', transient: false };
      }
      if (meta.dpapi !== undefined && typeof meta.dpapi !== 'boolean') return { ok: false, reason: 'bad-meta', transient: false };
    }
    let plain;
    if (meta.dpapi === false) {
      plain = meta.wrapped;
    } else {
      try {
        plain = this.deps.dpapi(meta.wrapped, 'unprotect');
      } catch {
        plain = null;
      }
      if (plain === null || plain === undefined || plain === '') {
        return { ok: false, reason: 'dpapi-unavailable', transient: true, meta };
      }
    }
    let key;
    try {
      key = Buffer.from(String(plain), 'base64');
    } catch {
      return { ok: false, reason: 'bad-key', transient: false, meta };
    }
    if (key.length !== 32) return { ok: false, reason: 'bad-key-length', transient: false, meta };
    return { ok: true, meta, key };
  }

  /** key 元数据合法、能解出 32 字节密钥；给了 expectedKey 时还要求解回来的是同一把。 */
  _verifyKeyFile(file, expectedKey, options = {}) {
    const result = this._readKeyFile(file, options);
    if (!result.ok) return result;
    if (expectedKey && !result.key.equals(expectedKey)) {
      return { ok: false, reason: 'key-mismatch', transient: false, meta: result.meta };
    }
    return result;
  }

  /** 密文能用给定密钥解开并得到合法 JSON 本子；给了 expectedPlaintext 时还比对明文。 */
  _verifyBinFile(file, key, expectedPlaintext) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      return { ok: false, reason: 'read-error', code: error?.code ?? 'EREAD', transient: true };
    }
    let plain;
    try {
      plain = decrypt(key, text);
    } catch {
      return { ok: false, reason: 'decrypt-failed', transient: false };
    }
    let body;
    try {
      body = JSON.parse(plain);
    } catch {
      return { ok: false, reason: 'bad-json', transient: false };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'bad-body', transient: false };
    if (!Array.isArray(body.lines)) return { ok: false, reason: 'bad-lines', transient: false };
    if (expectedPlaintext !== undefined && plain !== expectedPlaintext) {
      return { ok: false, reason: 'plaintext-mismatch', transient: false };
    }
    return { ok: true, body, plaintext: plain };
  }

  /** 只在目标不存在时重命名提交；目标已存在时绝不覆盖。 */
  _commitFile(from, to) {
    try {
      if (fs.existsSync(to)) return { ok: false, reason: 'target-exists' };
      fs.renameSync(from, to);
      fsyncDirectory(path.dirname(to));
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: String(error?.code ?? 'rename-failed'), error };
    }
  }

  /** 把损坏/不完整的 pending 文件改名隔离成 *.broken-<ts>；隔离失败则返回 ok:false（调用方不得继续覆盖）。 */
  _isolatePending(reason) {
    const pending = [this.pendingKeyPath, this.pendingBinPath].filter((file) => fs.existsSync(file));
    if (pending.length === 0) return { ok: true, moved: [] };
    const stamp = stampSlug();
    const moved = [];
    const errors = [];
    for (const file of pending) {
      let target = `${file}.broken-${stamp}`;
      let attempt = 1;
      while (fs.existsSync(target)) {
        target = `${file}.broken-${stamp}-${attempt}`;
        attempt += 1;
      }
      try {
        fs.renameSync(file, target);
        moved.push({ from: file, to: target });
      } catch (error) {
        errors.push({ file, code: String(error?.code ?? 'RENAME') });
      }
    }
    if (errors.length > 0) {
      this.log(
        'error',
        `隔离未完成的初始化文件失败（${errors.map((item) => `${path.basename(item.file)}:${item.code}`).join('、')}）；不会覆盖未隔离的文件`,
      );
      return { ok: false, moved, errors };
    }
    this.log('warn', `小本本：未完成/损坏的初始化文件已隔离（${moved.map((item) => path.basename(item.to)).join('、')}；原因 ${reason}）`);
    return { ok: true, moved };
  }

  _failRecovery(recovery) {
    const reason = recovery?.error?.reason ?? recovery?.error?.code ?? recovery?.reason ?? '未知错误';
    fail(`小本本恢复未完成（${reason}）：没有覆盖任何 notes.* 文件，请保留现场后重试`);
  }

  /**
   * 崩溃恢复矩阵：
   *  - 无正式文件 + pending 完整：校验后按「先 key 后 bin」恢复；
   *  - 正式 key 已提交 + pending bin：用正式 key 校验 pending bin 后补提交；
   *  - 正式 bin 存在但正式 key 缺失：fail-closed，绝不用 pending key 或新密钥去覆盖；
   *  - pending 损坏/不完整：隔离成 *.broken-<ts>，不参与恢复；
   *  - 读盘/DPAPI 暂时失败：保留 pending 并返回 error，调用方报错，不覆盖。
   */
  _recoverPending() {
    const officialKey = fs.existsSync(this.keyPath);
    const officialBin = fs.existsSync(this.binPath);
    const pendingKey = fs.existsSync(this.pendingKeyPath);
    const pendingBin = fs.existsSync(this.pendingBinPath);
    const anyPending = pendingKey || pendingBin;

    if (officialKey && officialBin) return { kind: 'official-only', anyPending };

    // 正式密文在、正式密钥没了：fail-closed。绝不拿 pending 密钥/密文去补，也不生成新密钥。
    if (officialBin && !officialKey) {
      if (anyPending) {
        this._noteRecoveryOnce(
          'ignore-pending-without-key',
          'warn',
          '小本本：notes.bin 还在但 notes.key 不见了；检测到未完成的初始化文件，但按 fail-closed 不会拿 pending 密钥/密文去补或覆盖',
        );
      }
      return { kind: 'bin-without-key', anyPending };
    }

    // 正式密钥在、正式密文没了：只有 pending 密文能通过「正式密钥解密 + 合法 JSON」校验时才补提交。
    if (officialKey && !officialBin) {
      if (!pendingBin) {
        if (pendingKey) {
          this._noteRecoveryOnce('ignore-pending-key-with-key', 'warn', '小本本：检测到 notes.key.pending，但正式 notes.bin 不见了；不会用 pending 密钥做任何覆盖');
        }
        return { kind: 'key-without-bin', anyPending };
      }
      const keyCheck = this._verifyKeyFile(this.keyPath, null);
      if (!keyCheck.ok) {
        if (keyCheck.transient) return { kind: 'error', reason: 'official-key-unverifiable', error: keyCheck };
        this._noteRecoveryOnce('official-key-invalid', 'warn', '小本本：正式 notes.key 校验不通过，无法验证待补提交的 notes.bin.pending；不会覆盖任何文件');
        return { kind: 'key-without-bin', anyPending, detail: 'official-key-invalid' };
      }
      const binCheck = this._verifyBinFile(this.pendingBinPath, keyCheck.key);
      if (binCheck.ok) {
        const commit = this._commitFile(this.pendingBinPath, this.binPath);
        if (!commit.ok) return { kind: 'error', reason: 'commit-bin-failed', error: commit, partial: 'key' };
        this._applyAcl(this.keyPath);
        this.log('info', '小本本恢复：上次初始化在提交密文前中断，已校验并由正式密钥补提交 notes.bin');
        return { kind: 'recovered', recovered: ['bin'] };
      }
      if (binCheck.transient) return { kind: 'error', reason: 'pending-bin-unverifiable', error: binCheck };
      const isolated = this._isolatePending('pending-bin-unverified');
      if (!isolated.ok) return { kind: 'error', reason: 'isolate-failed', error: isolated };
      this.log('warn', '小本本：notes.key 还在但 notes.bin 不见了，且 notes.bin.pending 校验失败；pending 已隔离，不会重建或覆盖密文');
      return { kind: 'key-without-bin', anyPending: true, isolated: true };
    }

    // 正式文件都没有：先看 pending 是否完整。
    if (pendingKey && pendingBin) {
      const keyCheck = this._verifyKeyFile(this.pendingKeyPath, null, { strict: true });
      if (!keyCheck.ok) {
        if (keyCheck.transient) return { kind: 'error', reason: 'pending-key-unverifiable', error: keyCheck };
        const isolated = this._isolatePending('pending-key-invalid');
        if (!isolated.ok) return { kind: 'error', reason: 'isolate-failed', error: isolated };
        this.log('warn', '小本本：未完成的初始化密钥校验失败，已隔离；不提交这份 pending');
        return { kind: 'pending-broken', isolated: true };
      }
      const binCheck = this._verifyBinFile(this.pendingBinPath, keyCheck.key);
      if (!binCheck.ok) {
        if (binCheck.transient) return { kind: 'error', reason: 'pending-bin-unverifiable', error: binCheck };
        const isolated = this._isolatePending('pending-bin-invalid');
        if (!isolated.ok) return { kind: 'error', reason: 'isolate-failed', error: isolated };
        this.log('warn', '小本本：未完成的初始化密文校验失败，已隔离；不提交这份 pending');
        return { kind: 'pending-broken', isolated: true };
      }
      // 先提交 key，再提交 bin；中途失败留下 pending / 正式 key + pending bin，下次启动继续恢复。
      const commitKey = this._commitFile(this.pendingKeyPath, this.keyPath);
      if (!commitKey.ok) return { kind: 'error', reason: 'commit-key-failed', error: commitKey };
      this._applyAcl(this.keyPath);
      const commitBin = this._commitFile(this.pendingBinPath, this.binPath);
      if (!commitBin.ok) return { kind: 'error', reason: 'commit-bin-failed', error: commitBin, partial: 'key' };
      this.log('info', '小本本恢复：上次初始化未完成，已校验并提交 pending 密钥与密文（先 key 后 bin）');
      return { kind: 'recovered', recovered: ['key', 'bin'] };
    }

    if (anyPending) {
      const isolated = this._isolatePending('pending-incomplete');
      if (!isolated.ok) return { kind: 'error', reason: 'isolate-failed', error: isolated };
      this.log('warn', '小本本：发现不完整的未完成初始化文件（缺对应的密钥/密文），已隔离，不用于恢复');
      return { kind: 'pending-broken', isolated: true };
    }
    return { kind: 'none', anyPending: false };
  }

  readMeta() {
    if (!fs.existsSync(this.keyPath)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(this.keyPath, 'utf8'));
      if (!meta || typeof meta !== 'object' || typeof meta.wrapped !== 'string') {
        fail('notes.key 内容不合法');
      }
      if (meta.version !== VERSION) fail(`notes.key 版本未知（${meta.version}）`);
      if (meta.dpapi === false) this._noteWeakProtection();
      return meta;
    } catch (error) {
      if (error?.code === 'NOTEBOOK') throw error;
      fail(`notes.key 读不出来：${error?.message ?? error}`);
    }
  }

  /** 解出主密钥（DPAPI），缓存在实例上；失败则说明 key 文件不可用。 */
  unlock() {
    if (this.key) return this.key;
    const recovery = this._recoverPending();
    if (recovery.kind === 'error') this._failRecovery(recovery);
    if (this.key) return this.key;
    if (!fs.existsSync(this.keyPath) && fs.existsSync(this.binPath)) {
      fail('notes.key 不见了，但 notes.bin 还在——本子不可恢复，插件不会重建密钥、也不会覆盖密文（请手动恢复 notes.key，或先把 notes.bin 备份走）');
    }
    const meta = this.readMeta();
    if (meta === null) fail('小本本还没初始化：第一次写入时要选择加密方式（random / passphrase）');
    this.meta = meta;
    let plain;
    if (meta.dpapi === false) {
      plain = meta.wrapped;
      this._noteWeakProtection();
    } else {
      try {
        plain = this.deps.dpapi(meta.wrapped, 'unprotect');
      } catch {
        plain = null;
      }
    }
    if (plain === null || plain === undefined) {
      fail('密钥解不开（DPAPI 不可用，或 notes.key 不是本机/本用户创建的）——本子按设计不可恢复');
    }
    let key;
    try {
      key = Buffer.from(plain, 'base64');
    } catch {
      fail('notes.key 里的密钥损坏');
    }
    if (key.length !== 32) fail('notes.key 里的密钥长度不对');
    this.key = key;
    return key;
  }

  /** 首次写入时初始化密钥文件与空本子（pending 事务：先写、读回验证，再先 key 后 bin 提交）。 */
  init(cipher, passphrase) {
    const recovery = this._recoverPending();
    if (recovery.kind === 'error') this._failRecovery(recovery);
    if (fs.existsSync(this.keyPath) && fs.existsSync(this.binPath)) {
      // pending 可能刚被恢复成正式文件；已有正式数据时不再生成新密钥。
      const meta = this.readMeta();
      if (meta) this._noteWeakProtectionIfNeeded(meta);
      return {
        ok: true,
        initialized: false,
        recovered: recovery.kind === 'recovered',
        cipher: meta?.cipher ?? '',
        dpapi: meta?.dpapi !== false,
        acl: this.lastAclResult,
      };
    }
    if (fs.existsSync(this.keyPath) && !fs.existsSync(this.binPath)) {
      fail('notes.key 还在但 notes.bin 不见了——按设计不可恢复，不重建（先备份/自行确认）');
    }
    // 反过来也要挡住：密文还在、密钥没了，此时"初始化"会生成新密钥并覆盖 notes.bin，
    // 等于把用户唯一可救的数据抹掉。宁可报错，也不自动重建。
    if (fs.existsSync(this.binPath) && !fs.existsSync(this.keyPath)) {
      fail('notes.bin 还在但 notes.key 不见了——本子不可恢复，插件不会重建密钥、也不会覆盖密文（请手动恢复 notes.key，或先把 notes.bin 备份走）');
    }
    if (cipher === undefined || cipher === null || cipher === '') {
      fail('小本本还没初始化：第一次写入请传 cipher 选择加密方式（random 或 passphrase）');
    }
    if (cipher !== 'random' && cipher !== 'passphrase') {
      fail('cipher 只能是 random 或 passphrase');
    }
    fs.mkdirSync(this.dir, { recursive: true });
    let key;
    const meta = { version: VERSION, cipher, createdAt: new Date().toISOString() };
    if (cipher === 'passphrase') {
      const pass = String(passphrase ?? '');
      if (pass.trim().length < 6) fail('passphrase 模式需要至少 6 个字符的口令');
      meta.salt = crypto.randomBytes(16).toString('base64');
      key = crypto.scryptSync(pass, Buffer.from(meta.salt, 'base64'), 32);
    } else {
      key = crypto.randomBytes(32);
    }
    let wrapped = null;
    try {
      wrapped = this.deps.dpapi(key.toString('base64'), 'protect');
    } catch {
      wrapped = null;
    }
    if (wrapped === null || wrapped === undefined || wrapped === '') {
      // DPAPI 不可用时退回到"只靠 ACL"的弱保护：明确写入模式，避免假装安全（原回退语义不变）。
      meta.dpapi = false;
      meta.wrapped = key.toString('base64');
    } else {
      meta.dpapi = true;
      meta.wrapped = wrapped;
    }
    const body = { version: VERSION, name: '鱼鱼的小本本', nextId: 1, lines: [] };
    const plaintext = JSON.stringify(body);

    // 1) 先写 pending：密钥在前、密文在后；正式文件在验证通过前完全不动。
    try {
      atomicWrite(this.pendingKeyPath, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (error) {
      fail(`小本本初始化失败：写 ${path.basename(this.pendingKeyPath)} 失败（${error?.code ?? error?.message ?? '未知错误'}），未提交正式文件`);
    }
    let encrypted;
    try {
      encrypted = encrypt(key, plaintext);
      atomicWrite(this.pendingBinPath, encrypted);
    } catch (error) {
      fail(`小本本初始化失败：写 ${path.basename(this.pendingBinPath)} 失败（${error?.code ?? error?.message ?? '未知错误'}），未提交正式文件（pending 密钥保留，下次启动会隔离）`);
    }

    // 2) 从磁盘重新读回验证：元数据合法、DPAPI 解回同一把 key、bin 能解密为合法 JSON 且内容一致。
    const keyCheck = this._verifyKeyFile(this.pendingKeyPath, key, { strict: true });
    if (!keyCheck.ok) {
      if (keyCheck.transient) {
        fail(`小本本初始化校验失败：读回 ${path.basename(this.pendingKeyPath)} 后无法验证（${keyCheck.reason}）；未提交正式文件，pending 保留可重试`);
      }
      const isolated = this._isolatePending('init-key-verify-failed');
      fail(`小本本初始化校验失败：读回 ${path.basename(this.pendingKeyPath)} 校验不通过（${keyCheck.reason}）；未提交正式文件${isolated.ok ? '，损坏的 pending 已隔离' : ''}`);
    }
    const binCheck = this._verifyBinFile(this.pendingBinPath, key, plaintext);
    if (!binCheck.ok) {
      if (binCheck.transient) {
        fail(`小本本初始化校验失败：读回 ${path.basename(this.pendingBinPath)} 失败（${binCheck.reason}）；未提交正式文件，pending 保留可重试`);
      }
      const isolated = this._isolatePending('init-bin-verify-failed');
      fail(`小本本初始化校验失败：读回 ${path.basename(this.pendingBinPath)} 无法解密为合法 JSON（${binCheck.reason}）；未提交正式文件${isolated.ok ? '，损坏的 pending 已隔离' : ''}`);
    }

    // 3) 先收紧 pending 密钥 ACL（rename 保留 ACL）；ACL 失败只记录、不阻止初始化（保留原兼容设计）。
    const aclPending = this._applyAcl(this.pendingKeyPath);

    // 4) 提交顺序：先 key 后 bin。提交失败时 pending 留在原地，下次启动按矩阵恢复。
    const commitKey = this._commitFile(this.pendingKeyPath, this.keyPath);
    if (!commitKey.ok) {
      fail(`小本本初始化提交密钥失败（${commitKey.reason}）：未覆盖任何正式文件；pending 保留，下次启动会校验后恢复`);
    }
    const commitBin = this._commitFile(this.pendingBinPath, this.binPath);
    if (!commitBin.ok) {
      fail(`小本本初始化提交密文失败（${commitBin.reason}）：密钥已提交、pending 密文保留，下次启动会校验后补提交`);
    }
    let acl = aclPending;
    if (!acl.ok) {
      // pending 阶段 ACL 失败时，提交后再对正式密钥试一次；仍失败就用最后一次结果明确回报。
      const aclRetry = this._applyAcl(this.keyPath);
      acl = aclRetry.ok ? aclRetry : { ...aclPending, ...aclRetry, ok: false };
    }
    this.lastAclResult = acl;
    this.key = key;
    this.meta = meta;
    if (meta.dpapi === false) this._noteWeakProtection();
    this.log('info', `小本本已初始化（cipher=${cipher}${meta.dpapi ? '，DPAPI' : '，仅 ACL'}）`);
    return {
      ok: true,
      initialized: true,
      cipher,
      dpapi: meta.dpapi === true,
      acl,
      pending: { key: path.basename(this.pendingKeyPath), bin: path.basename(this.pendingBinPath) },
    };
  }

  _noteWeakProtectionIfNeeded(meta) {
    if (meta?.dpapi === false) this._noteWeakProtection();
  }

  load() {
    const key = this.unlock();
    if (!fs.existsSync(this.binPath)) fail('notes.bin 不见了——本子不可恢复');
    const text = decrypt(key, fs.readFileSync(this.binPath, 'utf8'));
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      fail('本子内容损坏（不是合法 JSON）');
    }
    if (!Array.isArray(body.lines)) fail('本子内容损坏（lines 不是数组）');
    return body;
  }

  save(body) {
    const key = this.unlock();
    atomicWrite(this.binPath, encrypt(key, JSON.stringify(body)));
  }

  /** 写入一行；首次调用需要 cipher（可选 passphrase）。 */
  write({ text, date, cipher, passphrase } = {}) {
    const value = String(text ?? '').trim();
    if (!value) fail('写什么？text 不能为空');
    if (value.length > MAX_TEXT) fail(`一行最多 ${MAX_TEXT} 字（当前 ${value.length} 字）`);
    const day = date === undefined || date === null || date === '' ? localDate() : String(date).trim();
    if (!isDate(day)) fail('date 必须是 YYYY-MM-DD（不知道就留空，默认今天）');

    if (!this.exists()) this.init(cipher, passphrase);
    const body = this.load();
    if (body.lines.length >= MAX_LINES) {
      fail(`本子已经 ${MAX_LINES} 行了：先删掉/划掉一些再写`);
    }
    const id = Number(body.nextId) || 1;
    body.nextId = id + 1;
    body.lines.push({ id, date: day, at: localClock(), text: value });
    this.save(body);
    return { ok: true, id, date: day, total: body.lines.length };
  }

  /** 按日期/范围取全部；没给时间就分页（一页 10 条）。 */
  read({ page, date, from, to } = {}) {
    const body = this.load();
    const hasDate = date !== undefined && date !== null && date !== '';
    const hasFrom = from !== undefined && from !== null && from !== '';
    const hasTo = to !== undefined && to !== null && to !== '';
    if (hasDate && (hasFrom || hasTo)) fail('date 与 from/to 二选一');
    if (hasDate) {
      const day = String(date).trim();
      if (!isDate(day)) fail('date 必须是 YYYY-MM-DD');
      const items = body.lines.filter((line) => line.date === day);
      return { ok: true, mode: 'date', date: day, total: items.length, items };
    }
    if (hasFrom || hasTo) {
      const start = hasFrom ? String(from).trim() : '0000-01-01';
      const end = hasTo ? String(to).trim() : '9999-12-31';
      if (!isDate(start) || !isDate(end)) fail('from/to 必须是 YYYY-MM-DD');
      if (start > end) fail('from 不能晚于 to');
      const items = body.lines.filter((line) => line.date >= start && line.date <= end);
      return { ok: true, mode: 'range', from: start, to: end, total: items.length, items };
    }
    const total = body.lines.length;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const current = Math.min(pages, Math.max(1, Math.round(Number(page) || 1)));
    const items = body.lines.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
    return { ok: true, mode: 'page', page: current, pages, total, pageSize: PAGE_SIZE, items, hasNext: current < pages };
  }

  edit({ id, text } = {}) {
    const lineId = Number(id);
    if (!Number.isInteger(lineId) || lineId <= 0) fail('id 必须是正整数（先用 read 拿到行号）');
    const value = String(text ?? '').trim();
    if (!value) fail('改成什么？text 不能为空');
    if (value.length > MAX_TEXT) fail(`一行最多 ${MAX_TEXT} 字（当前 ${value.length} 字）`);
    const body = this.load();
    const line = body.lines.find((item) => item.id === lineId);
    if (!line) fail(`没有第 ${lineId} 行`);
    line.text = value;
    line.updatedAt = new Date().toISOString();
    this.save(body);
    return { ok: true, id: lineId, date: line.date };
  }

  remove({ ids, from, to } = {}) {
    const body = this.load();
    let before = body.lines.length;
    if (Array.isArray(ids) && ids.length > 0) {
      const wanted = new Set(ids.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0));
      if (wanted.size === 0) fail('ids 里没有有效的行号');
      body.lines = body.lines.filter((line) => !wanted.has(line.id));
    } else if (
      (from !== undefined && from !== null && from !== '')
      || (to !== undefined && to !== null && to !== '')
    ) {
      const start = from === undefined || from === null || from === '' ? '0000-01-01' : String(from).trim();
      const end = to === undefined || to === null || to === '' ? '9999-12-31' : String(to).trim();
      if (!isDate(start) || !isDate(end)) fail('from/to 必须是 YYYY-MM-DD');
      if (start > end) fail('from 不能晚于 to');
      body.lines = body.lines.filter((line) => line.date < start || line.date > end);
    } else {
      fail('要删哪些？给 ids 或 from/to');
    }
    const removed = before - body.lines.length;
    if (removed === 0) return { ok: true, removed: 0, total: body.lines.length };
    this.save(body);
    return { ok: true, removed, total: body.lines.length };
  }

  /** 只给设置页之外的地方看的元信息（没有内容）。 */
  info() {
    if (!this.exists()) return { initialized: false };
    const meta = this.readMeta();
    let total = 0;
    try {
      total = this.load().lines.length;
    } catch {
      total = -1;
    }
    const result = { initialized: true, cipher: meta?.cipher ?? '', dpapi: meta?.dpapi === true, total };
    // ACL 收紧失败时把结果暴露出来（不改变原有字段，只追加 acl 失败信息）。
    if (this.lastAclResult && this.lastAclResult.ok === false) {
      result.acl = { ok: false, reason: this.lastAclResult.reason ?? this.lastAclResult.code ?? 'unknown' };
    }
    return result;
  }
}

export const NOTEBOOK_LIMITS = { PAGE_SIZE, MAX_LINES, MAX_TEXT };
