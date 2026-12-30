/**
 * QQNT UI-automation transport.
 *
 * There is no official or de-facto local API for the QQNT client on this machine:
 * its Electron debugging switches are stripped, `resources/app` is integrity-checked
 * (any patched file makes QQ refuse to start) and the message database is
 * page-encrypted. So instead of talking to QQ, we drive its real user interface
 * through Windows UI Automation, exactly the way a human would — but without ever
 * taking the foreground window or injecting real keyboard/mouse events.
 *
 * The heavy lifting lives in `resources/qqnt-driver.ps1`, a long-lived
 * PowerShell process that speaks one JSON object per line. This module owns that
 * process: it starts it on demand, forwards `read`/`send` requests and turns the
 * polled timeline into normalized chat events for the engine.
 *
 * Chat switching is deliberately NOT implemented: if the expected conversation
 * window is missing, this transport goes silent and reports it (see TODO below).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DRIVER_LOCK_NAME } from './identity.js';
import { normalizeQuote } from './quote.js';
import { parseOutgoingText } from './mentions.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DRIVER = path.join(HERE, '..', 'resources', 'qqnt-driver.ps1');
const LOCK_FILE = path.join(os.tmpdir(), DRIVER_LOCK_NAME);

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_SEEN = 2000;

/**
 * Should a failed poll count as "the bot is broken" or as "read it again in a second"?
 *
 * UI Automation throws `COMException` from `FindAll` whenever the element tree is being rebuilt
 * underneath us. The message text is localised and sometimes empty (`使用"2"个参数调用"FindAll"时
 * 发生异常:""`), so this matches the mechanism (`FindAll`, `COMException`, HRESULTs) rather than one
 * phrasing. Everything else — a dead driver, a timeout, a closed pipe — is a real failure.
 */
const TRANSIENT_POLL_ERROR =
  /FindAll|ElementNotAvailable|COMException|UIA_E_|0x8007000|0x8013150|target element|底层窗口|已关闭|参数调用/u;

export function classifyPollError(message) {
  return TRANSIENT_POLL_ERROR.test(String(message ?? '')) ? 'transient' : 'fatal';
}

/**
 * Work out how many messages at the bottom (newest) of `cur` were not in `prev`.
 * Both arrays are newest-first fingerprints.
 *
 * 1. exact tail alignment: prev must appear inside cur shifted by s rows;
 * 2. if the lists disagree somewhere (a recalled message, a row still being painted), fall back to
 *    anchoring on the first row that is still recognisable: everything newer than it is new;
 * 3. -1 means nothing at all matched (huge scroll / whole list rebuilt).
 */
export function alignTail(cur, prevRow) {
  const curRows = Array.isArray(cur) ? cur : [];
  const prev = Array.isArray(prevRow) ? prevRow : [];
  if (!prev.length) return { shift: -1, how: 'none' };
  const MIN_OVERLAP = 3;
  for (let s = 0; s <= curRows.length; s += 1) {
    const overlap = Math.min(prev.length, curRows.length - s);
    if (overlap < Math.min(MIN_OVERLAP, prev.length)) continue;
    let matched = true;
    for (let i = 0; i < overlap; i += 1) {
      if (curRows[i + s] !== prev[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { shift: s, how: s === 0 ? 'same' : 'shift' };
  }
  // Anchor fallback: walk the new list newest-first, spending the old rows as they are met. The
  // first row that still has an unspent copy in the old tail is the anchor; newer rows are new.
  const pool = new Map();
  for (const row of prev) pool.set(row, (pool.get(row) ?? 0) + 1);
  for (let j = 0; j < curRows.length; j += 1) {
    const left = pool.get(curRows[j]) ?? 0;
    if (left > 0) {
      pool.set(curRows[j], left - 1);
      // A very large gap smells like a scroll, not like a burst of new messages.
      if (j > 20) return { shift: -1, how: 'none' };
      return { shift: j, how: 'anchor' };
    }
  }
  return { shift: -1, how: 'none' };
}

/** Chat kinds QQ UIA can report. Anything else is "unknown": neither group nor private. */
export function isKnownChatKind(kind) {
  const value = String(kind ?? '').trim().toLowerCase();
  return value === 'group' || value === 'private';
}

/**
 * Group headers read "<name> (<count>)" while the driver strips the count in `state.chat`.
 * Treat both spellings as the same chat; the driver applies the same rule on the live window.
 */
export function titlesMatch(a, b) {
  const left = String(a ?? '').trim();
  const right = String(b ?? '').trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const strip = (value) => value.replace(/\s*\(\d+\)$/u, '');
  return strip(left) === strip(right);
}

/**
 * Parse the driver lock file. New drivers write `{pid, startedAt, exe, driver}`; older drivers
 * wrote a bare PID. A bare PID cannot prove process identity, so callers must never kill it
 * based on the number alone (audit A05).
 */
export function parseLockRecord(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw);
      const pid = Number(obj?.pid);
      if (!Number.isFinite(pid) || pid <= 0) return null;
      return {
        pid,
        startedAt: String(obj?.startedAt ?? ''),
        exe: String(obj?.exe ?? ''),
        driver: String(obj?.driver ?? ''),
        legacy: false,
      };
    } catch {
      return null;
    }
  }
  const pid = Number(raw);
  if (Number.isFinite(pid) && pid > 0) return { pid, startedAt: '', exe: '', driver: '', legacy: true };
  return null;
}

/**
 * Decide whether a Win32_Process row really is this Fishbowl driver. A stale lock's PID may have
 * been reused by an unrelated program, so the executable name, the full command line and the
 * process creation time all have to agree before anything is killed (audit A05).
 */
export function validateProcessIdentity(entry, { driverPath = '', startedAt = '' } = {}) {
  const problems = [];
  if (!entry || typeof entry !== 'object') return { ok: false, reason: '读不到进程信息', entry: null };
  const name = String(entry.name ?? '').toLowerCase();
  if (name !== 'powershell.exe' && name !== 'pwsh.exe') problems.push(`进程名不是 PowerShell（${name || '空'}）`);
  const exe = String(entry.executablePath ?? entry.executable ?? '');
  if (exe) {
    const leaf = exe.split(/[\\/]/).pop().toLowerCase();
    if (leaf !== 'powershell.exe' && leaf !== 'pwsh.exe') problems.push(`可执行文件不是 PowerShell（${leaf || exe}）`);
  }
  const commandLine = String(entry.commandLine ?? '');
  if (!commandLine) {
    problems.push('读不到进程命令行');
  } else {
    if (/(?:^|\s)-Command(?:\s|$)/i.test(commandLine)) problems.push('命令行是 -Command，不是驱动脚本');
    const quoted = commandLine.match(/"([^"]*qqnt-driver\.ps1)"\s*$/i);
    const bare = commandLine.match(/(?:^|\s)(\S*qqnt-driver\.ps1)\s*$/i);
    const found = quoted?.[1] ?? bare?.[1] ?? '';
    if (!found) {
      problems.push('命令行不以 qqnt-driver.ps1 结尾');
    } else if (driverPath) {
      const norm = (value) => path.resolve(String(value)).replace(/\\/g, '/').toLowerCase();
      if (norm(found) !== norm(driverPath)) problems.push(`命令行里的驱动路径与当前驱动不一致（${found}）`);
    }
  }
  const expected = Date.parse(String(startedAt ?? ''));
  const actual = Date.parse(String(entry.creationTime ?? entry.createdAt ?? ''));
  if (!Number.isFinite(expected)) problems.push('锁记录缺少进程创建时间');
  else if (!Number.isFinite(actual)) problems.push('无法读取进程创建时间');
  else if (Math.abs(expected - actual) > 3000) problems.push('进程创建时间与锁记录不一致（PID 可能已被复用）');
  return { ok: problems.length === 0, reason: problems.join('；'), entry };
}

const SEND_DELIVERY = new Set(['sent', 'uncertain', 'not_sent']);

/**
 * Turn a driver `send` result (or an old-style `{typed}` result) into one explicit outcome.
 *
 * `delivery` is three-valued:
 *   'sent'      - Enter was pressed and the input was verified against the text GBK actually
 *                 produces; `confirmed` tells whether the message then appeared in the timeline.
 *   'uncertain' - the message was committed (or may have been), but the result could not be
 *                 proven; callers MUST NOT retry (audit A16).
 *   'not_sent'  - the driver proved Enter was never pressed; safe to try again.
 */
export function normalizeSendReceipt(result, { text = '', target = '', chatType = '', chat = '', chatKind = '', self = '' } = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const original = String(r.original ?? text ?? '');
  const legacy = r.delivery === undefined && r.submitted === undefined && (r.typed !== undefined || r.bytes !== undefined);
  const warnings = [];
  if (legacy) {
    const typed = String(r.typed ?? '');
    const head = original.slice(0, 8);
    const inputVerified = !typed || !head || typed.includes(head);
    if (!inputVerified) warnings.push('旧版驱动没有返回发送状态（原文与输入框不一致）；消息可能已经发出，请勿重复发送');
    return {
      ok: true,
      sent: true,
      submitted: true,
      delivery: inputVerified ? 'sent' : 'uncertain',
      confirmed: null,
      inputVerified,
      encodeReplaced: false,
      draftCleared: false,
      typed,
      expected: original,
      original,
      target: String(target ?? ''),
      chat: String(chat ?? ''),
      chatKind: String(chatKind ?? ''),
      self: String(self ?? ''),
      error: inputVerified ? '' : '旧版驱动无法核验发送结果',
      code: inputVerified ? '' : 'legacy_unverified',
      retryable: false,
      warnings,
      legacy: true,
    };
  }
  const submitted = r.submitted === true;
  const inputVerified = r.inputVerified === true;
  const encodeReplaced = r.encodeReplaced === true;
  const draftCleared = r.draftCleared === true;
  const confirmed = r.confirmed === true ? true : r.confirmed === false ? false : null;
  const rawDelivery = String(r.delivery ?? '').toLowerCase();
  let delivery = 'not_sent';
  if (SEND_DELIVERY.has(rawDelivery)) delivery = rawDelivery;
  else if (submitted || r.ok === true) delivery = 'sent';
  if (rawDelivery === 'not_sent' && r.ok === true && !submitted) delivery = 'not_sent';
  if (submitted && delivery === 'not_sent') delivery = 'uncertain';
  if (r.ok === false && submitted) delivery = 'uncertain';
  if (r.ok === false && delivery === 'sent') delivery = 'uncertain';
  const errorText = String(r.error ?? '');
  if (encodeReplaced) {
    warnings.push('输入里有 GBK 无法表示的字符（如 emoji、・），QQ 输入框会显示为 ?；已按编码后的实际文本核对并发送');
  }
  if (delivery === 'not_sent') {
    return {
      ok: false,
      sent: false,
      submitted: submitted || false,
      delivery,
      confirmed,
      inputVerified,
      encodeReplaced,
      draftCleared,
      typed: String(r.typed ?? ''),
      expected: String(r.expected ?? ''),
      original,
      target: String(r.target || target || ''),
      chat: String(r.chat || chat || ''),
      chatKind: String(r.chatKind || chatKind || ''),
      self: String(r.self || self || ''),
      error: errorText || '发送未完成（未按回车）',
      code: String(r.code ?? ''),
      retryable: !submitted,
      warnings,
      legacy: false,
    };
  }
  if (delivery === 'sent' && confirmed === false) {
    warnings.push('已按下回车，但聊天记录里暂时没看到这条消息（可能渲染/同步慢，或发送失败）；请勿重复发送');
  }
  if (delivery === 'uncertain') warnings.push('消息已提交但无法确认是否送达；请勿重复发送');
  return {
    ok: true,
    sent: true,
    submitted: true,
    delivery,
    confirmed,
    inputVerified,
    encodeReplaced,
    draftCleared,
    typed: String(r.typed ?? ''),
    expected: String(r.expected ?? ''),
    original,
    target: String(r.target || target || ''),
    chat: String(r.chat || chat || ''),
    chatKind: String(r.chatKind || chatKind || ''),
    self: String(r.self || self || ''),
    error: errorText,
    code: String(r.code ?? ''),
    retryable: false,
    warnings,
    legacy: false,
  };
}

/**
 * A thrown `request()` error for a send never proves "not sent" unless it was refused before
 * anything could reach QQ. Timeouts, broken pipes and a dying driver may all happen after Enter.
 */
export function classifySendFailure(error) {
  const message = String(error?.message ?? error ?? '');
  const code = String(error?.code ?? '');
  const preflight =
    ['target_mismatch', 'chat_kind_unknown', 'chat_kind_mismatch', 'no_chat', 'target_missing', 'not_connected', 'empty_text', 'editor_has_draft', 'window_missing'].includes(code) ||
    /未运行|未连接|没有打开的会话|与目标.*不一致|消息内容为空/.test(message);
  return {
    delivery: preflight ? 'not_sent' : 'uncertain',
    retryable: preflight,
    code: code || (preflight ? 'preflight' : 'transport'),
    error: message || '发送请求失败',
  };
}

/**
 * TODO(chat-switching): selecting another conversation by UI automation is out of
 * scope for now. When the wanted chat is not the one QQ has open, the plugin stays
 * silent instead of clicking through the session list. Revisit if needs change.
 */
export class QqntUiClient {
  constructor({ store, onEvent, log, driverPath }) {
    this.store = store;
    this.log = log ?? (() => {});
    this.onEvent = onEvent ?? (() => {});
    this.driverPath = driverPath || DEFAULT_DRIVER;
    this.proc = null;
    this.buffer = '';
    this.nextId = 1;
    this.restartTimer = null;
    this.pending = new Map();
    this.desired = false;
    this.connecting = false;
    this.pollTimer = null;
    this.polling = false;
    this.lastError = '';
    this.lastPollAt = 0;
    this.state = { window: false, chat: null, self: '', minimized: false, geometry: null, scale: 1, dpi: 0, dpiAware: false, hwnd: 0, pid: 0 };
    // Bumped whenever the driver link is (re)established or torn down. Work started under an older
    // link (a poll, a send waiting for its reply) is stale and must not be applied to the new link.
    this.linkEpoch = 0;
    this.lockWatch = null;
    this.dpiWarned = false;
    this.seen = new Set();
    this.seenOrder = [];
    this.primed = false;
    this.reshapeChances = 1;
    this.paused = false;
    this.currentChat = '';
    // The account directory this poller was last reading from. A successful account switch moves
    // store.dir; any read that started under the old directory must be dropped and the baseline
    // rebuilt, otherwise old-account messages would be filed into the new account's transcript.
    this.lastAccountDir = String(this.store?.dir ?? '');
    this.startFailures = 0;
    // Filled from the driver's lock record after `hello`. Only this exact record may be removed
    // by the child's exit handler; a reused PID with a newer lock must keep that newer lock.
  }

  /* ------------------------------- lifecycle ------------------------------ */

  get connected() {
    return Boolean(this.proc && !this.proc.killed);
  }

  /** The account folder the current QQ polling belongs to (empty when the store has no dir yet). */
  accountDir() {
    return String(this.store?.dir ?? '');
  }

  async connect() {
    if (this.connected) return this.status();
    this.desired = true;
    this.connecting = true;
    // Anything started under the previous link is stale from here on. The baseline is only reset
    // after hello if the chat/account actually changed, so messages that arrived while the driver
    // was restarting on the same account are still caught up instead of silently dropped.
    this.linkEpoch = (Number(this.linkEpoch) || 0) + 1;
    const epoch = this.linkEpoch;
    const before = { chat: this.state?.chat?.Title ?? '', kind: this.state?.chat?.Kind ?? '', self: this.state?.self ?? '' };
    try {
      this.spawnDriver();
      const hello = await this.request('hello', {}, 15_000);
      if (epoch !== this.linkEpoch || !this.desired) throw new Error('连接已取消');
      const ownLock = this.readLockRecord();
      if (ownLock && this.proc && Number(ownLock.pid) === Number(this.proc.pid)) this.proc.driverRecord = ownLock;
      const next = this.normalizeState(hello?.state);
      const same = Boolean(before.chat) && next.chat?.Title === before.chat && next.chat?.Kind === before.kind && next.self === before.self;
      this.state = next;
      if (!same) {
        this.currentChat = '';
        this.lastUnknownChat = '';
        this.resetBaseline();
      }
      this.checkScale();
      this.startLockWatch();
      this.startFailures = 0;
      this.lastError = '';
      this.startPolling();
      this.log('info', `已连接 QQNT 窗口（${this.state.chat?.Title ?? '未打开会话'}）`);
      return this.status();
    } catch (error) {
      this.lastError = error?.message ?? String(error);
      this.startFailures += 1;
      this.killDriver();
      this.log('error', `连接 QQNT 失败：${this.lastError}`);
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  disconnect(reason = '手动断开') {
    this.desired = false;
    this.linkEpoch = (Number(this.linkEpoch) || 0) + 1;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopPolling();
    this.killDriver();
    this.log('info', `已断开 QQNT（${reason}）`);
    return this.status();
  }

  spawnDriver() {
    this.killDriver();
    // A previous activation's driver may still be running (a reload does not always dispose the
    // old instance). Kill it through the pid it published, so only one driver can type at a time.
    const stale = this.readLockRecord();
    this.buffer = '';
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', this.driverPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.proc = child;
    this.watchChildInput(child);
    if (stale && stale.pid !== child.pid) this.terminateDriver(stale, '启动前的旧驱动');
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onStdout(chunk, child));
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.log('debug', `driver stderr: ${text.slice(0, 300)}`);
    });
    this.sweepDrivers(child.pid);

    child.on('exit', (code) => {
      this.failPending(new Error(`QQNT 驱动进程已退出（code=${code}）`), child);
      // The driver removes its own lock on a clean quit; a force-killed child (or a crashed one)
      // leaves it behind. Remove it here only while the record still belongs to that child.
      this.clearLockIfOwned(child.pid, child.driverRecord);
      // An old child can exit after its replacement was already assigned. Never let that
      // late notification clear the new process or schedule a duplicate restart.
      if (this.proc !== child) return;
      const wasDesired = this.desired;
      this.proc = null;
      this.stopPolling();
      if (!wasDesired) return;
      this.lastError = `驱动进程退出（code=${code}）`;
      this.log('warn', this.lastError);
      // The driver can exit on its own: another process stole the single-instance lock, QQ was
      // restarted, or PowerShell died. Stay in the desired state and bring it back with a small
      // backoff instead of silently going dark.
      this.startFailures = (Number(this.startFailures) || 0) + 1;
      if (this.restartTimer) clearTimeout(this.restartTimer);
      const delay = Math.min(15_000, 1500 * Math.min(6, this.startFailures));
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.desired || this.connected) return;
        this.log('info', '正在重新启动 QQNT 驱动…');
        this.connect().catch((error) => {
          this.lastError = error?.message ?? String(error);
        });
      }, delay);
      if (this.restartTimer.unref) this.restartTimer.unref();
    });
    child.on('error', (error) => {
      this.failPending(error, child);
      if (this.proc !== child) return;
      this.lastError = error?.message ?? String(error);
      this.log('error', `启动驱动失败：${this.lastError}`);
    });
  }

  /**
   * Writing to a dying PowerShell stdin produces an asynchronous EPIPE error. Without a
   * stream error listener that becomes an uncaught exception and takes the whole DSH host
   * down, which is much worse than the request itself failing.
   */
  watchChildInput(child) {
    if (!child?.stdin || typeof child.stdin.on !== 'function') return;
    child.stdin.on('error', (error) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failPending(failure, child);
      if (this.proc === child) {
        this.lastError = `QQNT 驱动输入流错误：${failure.message}`;
        this.log('debug', this.lastError);
      } else {
        this.log('debug', `已忽略旧 QQNT 驱动输入流错误：${failure.message}`);
      }
    });
  }

  readLockRecord(file = LOCK_FILE) {
    try {
      return parseLockRecord(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  /** Kept for callers that only need the number; never use it to kill a process on its own. */
  readLockPid() {
    return this.readLockRecord()?.pid ?? 0;
  }

  clearLockIfOwned(pid, expected, file = LOCK_FILE) {
    try {
      if (!expected || !expected.startedAt) return false;
      const record = this.readLockRecord(file);
      if (!record || Number(record.pid) !== Number(pid)) return false;
      if (
        String(record.startedAt ?? '') !== String(expected.startedAt ?? '') ||
        String(record.exe ?? '') !== String(expected.exe ?? '') ||
        String(record.driver ?? '') !== String(expected.driver ?? '')
      ) {
        return false;
      }
      fs.unlinkSync(file);
      return true;
    } catch {
      /* best effort */
      return false;
    }
  }

  /**
   * Ask Windows for the process row behind a PID. Overridable so tests can exercise the decision
   * logic without spawning PowerShell (the verification itself is pure in validateProcessIdentity).
   */
  inspectProcess(pid) {
    const script = [
      '$ErrorActionPreference = "Stop"',
      // Windows PowerShell writes to the console in the ANSI/OEM code page; without this the JSON
      // (and any non-ASCII driver path) arrives as mojibake and identity verification always fails.
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
      '$procId = [int]$env:DSH_FB_LOCK_PID',
      '$p = $null',
      'try { $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $procId) -ErrorAction Stop } catch { $p = $null }',
      'if (-not $p) { try { $p = Get-WmiObject Win32_Process -Filter ("ProcessId=" + $procId) -ErrorAction SilentlyContinue } catch { $p = $null } }',
      'if (-not $p) { Write-Output \'{"ok":false,"missing":true}\'; exit 0 }',
      '$created = ""',
      'try { $created = ([datetime]$p.CreationDate).ToUniversalTime().ToString("o") } catch { $created = "" }',
      '[pscustomobject]@{ ok = $true; pid = [int]$p.ProcessId; name = [string]$p.Name; commandLine = [string]$p.CommandLine; executablePath = [string]$p.ExecutablePath; creationTime = $created } | ConvertTo-Json -Compress',
    ].join('\n');
    let result;
    try {
      result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        timeout: 15_000,
        encoding: 'utf8',
        env: { ...process.env, DSH_FB_LOCK_PID: String(pid) },
      });
    } catch (error) {
      return { ok: false, reason: `核验进程失败：${error?.message ?? error}` };
    }
    const text = String(result?.stdout ?? '').replace(/^\uFEFF/, '').trim();
    if (!text) return { ok: false, reason: `核验进程失败（exit=${result?.status ?? '?'}）` };
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      return { ok: false, reason: `核验进程输出无法解析：${text.slice(0, 120)}` };
    }
    if (!entry?.ok) {
      return { ok: false, missing: entry?.missing === true, reason: '锁文件里的进程已不存在' };
    }
    return { ok: true, entry };
  }

  /** Verify that a lock record still belongs to this Fishbowl driver process. */
  verifyDriverProcess(record) {
    if (!record?.pid) return { ok: false, reason: '没有锁记录' };
    if (record.legacy || !record.startedAt) {
      return { ok: false, reason: '锁文件是旧格式（只有 PID，没有创建时间与命令行），无法确认进程身份' };
    }
    const inspected = this.inspectProcess(record.pid);
    if (!inspected.ok) return inspected;
    return validateProcessIdentity(inspected.entry, { driverPath: this.driverPath, startedAt: record.startedAt });
  }

  /**
   * Terminate a driver process only after proving it is one. If anything is unverifiable we leave
   * the process alone and log why — killing a reused PID would hit an unrelated program (A05).
   */
  /** Runs taskkill for an already-verified PID. Split out so tests can observe the call safely. */
  taskkill(pid) {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return Number(result?.status ?? 1);
  }

  terminateDriver(record, reason = '') {
    if (!record?.pid) return false;
    const verdict = this.verifyDriverProcess(record);
    if (!verdict.ok) {
      if (verdict.missing) {
        this.log('debug', `旧驱动进程 pid=${record.pid} 已不存在，忽略`);
      } else {
        this.log('warn', `未结束 QQNT 驱动进程 pid=${record.pid}：${verdict.reason || '无法确认进程身份'}`);
      }
      return false;
    }
    try {
      const status = this.taskkill(record.pid);
      if (status === 0) this.log('debug', `已结束旧驱动进程 pid=${record.pid}${reason ? `（${reason}）` : ''}`);
      else this.log('warn', `结束旧驱动进程失败 pid=${record.pid}（taskkill exit=${status}）`);
      return status === 0;
    } catch (error) {
      this.log('warn', `结束旧驱动进程出错 pid=${record.pid}：${error?.message ?? error}`);
      return false;
    }
  }


  /** Warn once when UI Automation and Win32 disagree about the display scale. */
  checkScale() {
    const scale = Number(this.state.scale) || 1;
    const aware = this.state.dpiAware === true;
    if (Math.abs(scale - 1) <= 0.02) {
      if (!aware) this.log('warn', '驱动不是 DPI 感知的，当前 100% 缩放暂时没问题；改成 125%/150% 后会点击偏移、截图裁偏');
      return;
    }
    if (this.dpiWarned) return;
    this.dpiWarned = true;
    this.log('warn', `窗口坐标与系统缩放不一致（ratio=${scale}, dpi=${this.state.dpi}）：点击和截图会偏，请把 QQ 放在 100% 缩放的显示器上，或等驱动升级`);
  }

  /**
   * Keep exactly one driver alive.
   * The driver only re-checks the single-instance lock when a request arrives (it blocks in
   * Read-Line), so an idle duplicate never notices it lost the lock; killing the published pid from
   * here makes the guarantee real instead of hoped-for.
   */
  startLockWatch() {
    this.stopLockWatch();
    const timer = setInterval(() => {
      const owner = this.readLockRecord();
      const mine = this.proc?.pid ? Number(this.proc.pid) : 0;
      if (!owner || !mine) return;
      if (Number(owner.pid) === mine) {
        this.proc.driverRecord = owner;
        return;
      }
      this.log('warn', `发现多余的 QQNT 驱动进程 pid=${owner.pid}（当前 ${mine}），先核验身份再清理`);
      this.terminateDriver(owner, `当前 ${mine}`);
    }, 5000);
    if (timer.unref) timer.unref();
    this.lockWatch = timer;
  }

  stopLockWatch() {
    if (this.lockWatch) {
      clearInterval(this.lockWatch);
      this.lockWatch = null;
    }
  }

  /**
   * Kill every other qqnt-driver process, keeping the child we just spawned.
   * The filter requires the command line to END with the driver path, so shells that merely mention
   * the path (tests, probes, patches) are never touched.
   */
  sweepDrivers(keepPid) {
    try {
      const keep = Number(keepPid) || 0;
      const script = [
        `$keep = ${keep};`,
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" |",
        '  Where-Object { $_.ProcessId -ne $keep -and $_.CommandLine -and $_.CommandLine -notmatch \'-Command\' -and $_.CommandLine -match \'qqnt-driver\\.ps1\\s*$\' } |',
        '  ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Output ([string]$_.ProcessId) } catch { } }',
      ].join(' ');
      const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 20000, encoding: 'utf8' });
      const killed = String(result.stdout || '').trim().split(/\s+/).filter(Boolean);
      if (killed.length) this.log('warn', `清理了多余的 QQNT 驱动进程：${killed.join(', ')}`);
    } catch {
      /* best effort */
    }
  }
  killDriver() {
    this.stopLockWatch();
    const child = this.proc;
    this.proc = null;
    if (!child) return;
    try {
      child.stdin.write('{"id":0,"cmd":"quit"}\n');
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  onStdout(chunk, child = null) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.onLine(line, child);
      index = this.buffer.indexOf('\n');
    }
  }

  onLine(line, child = null) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log('debug', `驱动输出无法解析：${line.slice(0, 200)}`);
      return;
    }
    if (message?.ev === 'ready') {
      // The driver publishes its pid in a lock file. Any *other* pid that still holds the lock is a
      // leftover from an earlier activation (a reload does not always dispose the old instance), so
      // kill it here — after this driver is up, so the lock file is guaranteed to exist.
      const lock = this.readLockRecord();
      if (lock && child && Number(lock.pid) === Number(child.pid)) child.driverRecord = lock;
      if (lock && this.proc && Number(lock.pid) !== Number(this.proc.pid)) this.terminateDriver(lock, '新驱动启动后清理旧驱动');
      return;
    }
    const id = message?.id;
    if (id === undefined || id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    // A late reply from a previous child must never settle work that belongs to the new one.
    if (child && entry.child && entry.child !== child) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message);
    else {
      const error = new Error(message.error || '驱动返回失败');
      error.code = String(message.code ?? message.result?.code ?? '');
      error.result = message.result;
      entry.reject(error);
    }
  }

  failPending(error, child = null) {
    for (const [id, entry] of this.pending) {
      if (child && entry.child !== child) continue;
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  request(cmd, extra = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const child = this.proc;
    if (!child) return Promise.reject(new Error('QQNT 驱动未运行'));
    const id = this.nextId++;
    const payload = JSON.stringify({ id, cmd, ...extra });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`驱动响应超时（${cmd}）`));
      }, timeoutMs);
      if (timer?.unref) timer.unref();
      const fail = (error) => {
        if (!this.pending.has(id)) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      };
      this.pending.set(id, { resolve, reject, timer, child });
      try {
        child.stdin.write(`${payload}\n`, (error) => {
          if (error) fail(error);
        });
      } catch (error) {
        fail(error);
      }
    });
  }

  /* -------------------------------- polling ------------------------------- */

  startPolling() {
    this.stopPolling();
    const interval = Math.max(400, Number(this.store.config.qqnt?.pollMs) || 1000);
    const tick = () => {
      this.poll().catch((error) => {
        const message = error?.message ?? String(error);
        // A UIA read can fail for a frame while QQ re-renders (scaling changed, a panel opened,
        // the list is mid-scroll). Retrying is the whole fix: the next poll reads a fresh tree.
        // Keeping it out of `lastError` matters because that field is what the UI shows as "故障",
        // and one blurry frame should not look like the bot is broken.
        if (classifyPollError(message) === 'transient') {
          this.noteUiHiccup(message);
          return;
        }
        this.lastError = message;
        if (this.store.config.debug?.verbose) this.log('debug', `轮询失败：${this.lastError}`);
      });
    };
    this.pollTimer = setInterval(tick, interval);
    if (this.pollTimer?.unref) this.pollTimer.unref();
    tick();
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Remember a transient UIA hiccup without turning it into a visible failure.
   * Logged at most once a minute: a scaling change or a panel opening can produce a handful in
   * a row, and 20 identical lines per minute would drown the log.
   */
  noteUiHiccup(message) {
    this.uiHiccups = (this.uiHiccups ?? 0) + 1;
    // A hiccup that already got recorded as `lastError` (older code paths, or a poll that failed
    // before this guard existed) should not keep the UI showing a red "故障" forever.
    if (this.lastError && classifyPollError(this.lastError) === 'transient') this.lastError = '';
    const now = Date.now();
    if (!this.lastHiccupAt || now - this.lastHiccupAt > 60_000) {
      this.lastHiccupAt = now;
      const short = String(message ?? '').slice(0, 60);
      this.log('debug', `UIA 读失败一次（${short}），已忽略，下一轮重读`);
    }
  }

  /** Pause polling without tearing the driver down (used by the peak-hour gate). */
  setPaused(paused, reason = '') {
    const next = paused === true;
    if (next === this.paused) return;
    this.paused = next;
    if (next) {
      this.log('info', `已暂停读取 QQ 消息${reason ? `（${reason}）` : ''}`);
    } else {
      this.log('info', '已恢复读取 QQ 消息');
    }
  }

  async poll() {
    if (this.paused) return;
    if (this.polling || !this.connected || this.busy) return;
    const dirAtStart = this.accountDir();
    if (dirAtStart !== this.lastAccountDir) {
      // The account changed between two polls. Never carry the previous account's visible tail into
      // the new one: it would suppress real messages or align against the wrong backlog.
      this.log('warn', '账号目录已切换，重置旧账号的读取基线（旧账号的读取结果将丢弃）');
      this.currentChat = '';
      this.lastUnknownChat = '';
      this.resetBaseline();
      this.lastAccountDir = dirAtStart;
    }
    const epoch = this.linkEpoch;
    const child = this.proc;
    this.polling = true;
    try {
      const response = await this.request('read', { limit: 40 }, 12_000);
      // A read that was already in flight when the link changed belongs to the old driver/account.
      if (epoch !== this.linkEpoch || child !== this.proc) return;
      // A read that was in flight when the account folder changed belongs to the old account. Drop
      // it before touching state/baseline so it can never be written into the new account's log.
      if (this.accountDir() !== dirAtStart) {
        this.lastAccountDir = this.accountDir();
        this.currentChat = '';
        this.lastUnknownChat = '';
        this.resetBaseline();
        this.log('warn', '账号目录已切换，丢弃旧账号的读取结果（未写入新账号）');
        return;
      }
      this.lastPollAt = Date.now();
      if (response?.stable === false) {
        // The conversation changed while the timeline was being read. Dropping the rows is the
        // only safe move: otherwise messages from chat A would be filed under chat B.
        const unstable = this.mergeState(response?.state);
        this.state = unstable;
        const nowTitle = unstable.chat?.Title ?? '';
        if (nowTitle !== this.currentChat) {
          this.currentChat = nowTitle;
          this.lastUnknownChat = '';
          this.resetBaseline();
          this.log('warn', `读取过程中会话发生变化（现为「${nowTitle || '无会话'}」），本次结果已丢弃，下一轮重新取基线`);
        }
        return;
      }
      const previousChat = this.currentChat;
      const state = this.mergeState(response?.state);
      this.state = state;
      const title = state.chat?.Title ?? '';
      if (!title) {
        // The QQ window is gone or no conversation is open: stay silent.
        if (previousChat) this.log('warn', '当前没有打开的会话，已静默等待');
        this.currentChat = '';
        this.lastUnknownChat = '';
        this.resetBaseline({ keepTail: this.primed });
        return;
      }
      if (title !== previousChat) {
        this.currentChat = title;
        this.lastUnknownChat = '';
        this.resetBaseline();
        const test = this.testChat();
        const where = test && title === test ? '（测试窗口：有消息就回）' : '（正常聊天窗口）';
        this.log('info', `当前会话：${title}${where}`);
      }
      // The driver reports 'unknown' when the header/toolbar no longer proves group vs private.
      // Never guess: guessing "group" used to misfile private chats and could misdirect sends.
      const kind = String(state.chat?.Kind ?? '').toLowerCase();
      if (!isKnownChatKind(kind)) {
        if (this.lastUnknownChat !== title) {
          this.lastUnknownChat = title;
          this.log('warn', `无法确认当前会话「${title}」是群聊还是私聊（UIA 结构可能变化），先不接收消息，也不发送`);
        }
        return;
      }
      this.lastUnknownChat = '';
      const items = Array.isArray(response?.items) ? response.items : [];
      // Identity of a message cannot be based on its text alone: two pictures or two stickers
      // both read "[图片]"/"[表情]", so occurrence counting (or the displayed timestamp, which QQ
      // rewrites when a separator scrolls away) would mark a brand-new duplicate as "already
      // seen". Instead the whole visible tail is aligned: the previous list must appear inside
      // the new one shifted up by however many messages arrived since.
      const fingerprint = (item) => {
        const entry = item ?? {};
        const quote = normalizeQuote(entry.quote);
        // Quote text is message content too: two otherwise-identical replies that quote
        // different originals must not collapse into one fingerprint. Keep rect out of it
        // because a bubble's measured rect may arrive a poll later without a new message.
        const quoted = quote ? `|引用:${quote.sender}|${quote.self ? 1 : 0}|${quote.kind}|${quote.text}` : '';
        return `${entry.sender}|${entry.self ? 1 : 0}|${String(entry.text ?? '') || '[无文本]'}${quoted}`;
      };
      const cur = items.map(fingerprint).reverse(); // newest first
      if (!this.primed) {
        // First poll in this chat: adopt the visible backlog as the baseline so the bot does
        // not answer messages that were already on screen before it started.
        this.prevTail = cur;
        this.primed = true;
        return;
      }
      const prev = Array.isArray(this.prevTail) ? this.prevTail : [];
      // A shift is only believed when enough of the old tail is still recognisable: otherwise
      // a rebuilt/reshaped list (loading, big scroll, deleted messages) would look like a
      // burst of brand-new messages and the bot would answer its own history.
      const aligned = alignTail(cur, prev);
      let shift = aligned.shift;
      if (shift < 0 && prev.length > 0 && this.reshapeChances > 0) {
        // A row that is still being painted (avatar name not there yet, a picture that has not
        // laid out) makes the two lists disagree for a poll or two. Keep the old tail and look
        // again instead of throwing the messages that arrived meanwhile away.
        this.reshapeChances -= 1;
        this.log('debug', '消息列表形状对不上，这一次先不动，下一轮再看');
        return;
      }
      this.reshapeChances = 1;
      if (shift < 0) {
        // Nothing recognisable in the new list (big scroll, chat re-render): adopt it as the new
        // baseline. Messages that arrived in between are gone with the old tail, so say so.
        this.prevTail = cur;
        this.log('debug', '消息列表变化过大，已重新取基线');
        return;
      }
      if (aligned.how === 'anchor') {
        this.log('debug', `消息列表形状变了，按认得出来的行补发 ${shift} 条`);
      }
      this.prevTail = cur;
      // cur[k] is items[items.length - 1 - k]; the new ones are k = 0..shift-1.
      for (let k = shift - 1; k >= 0; k -= 1) {
        const item = items[items.length - 1 - k] ?? {};
        if (item.self) continue;
        // Messages the same account sent from another client (phone, legacy QQ) render on the
        // left as "others"; match them by nickname so the bot never talks to itself.
        if (state.self && String(item.sender ?? '') === state.self) continue;
        const text = String(item?.text ?? '');
        const isPrivate = state.chat?.Kind === 'private';
        const senderName = String(item.sender ?? '').trim();
        // In a private chat the peer's avatar carries no UIA name (only the timestamp/self
        // bubbles do), so an empty sender means "the person I'm talking to" — use the chat
        // title instead of the useless 未知.
        const nickname = senderName || (isPrivate ? String(title || '') : '');
        const message = {
          chatKey: `${isPrivate ? 'p' : 'g'}:${title}`,
          chatType: isPrivate ? 'private' : 'group',
          target: title,
          groupId: isPrivate ? '' : title,
          userId: String(item.sender ?? ''),
          nickname: nickname || '未知',
          senderUnknown: !senderName,
          text,
          quote: normalizeQuote(item.quote),
          messageId: `${item.time ?? ''}|${fingerprint(item)}`.slice(0, 160),
          atSelf: false,
          replyId: '',
          receivedAt: Date.now(),
          self: state.self,
          kind: String(item.kind ?? 'text'),
          // Screen rect of a picture bubble, so the engine can crop exactly that image.
          rect: item.rect && typeof item.rect === 'object' ? item.rect : null,
          // Row position: a freshly arrived picture may not be laid out yet, and the engine
          // uses this to ask the driver for that same row's rect a moment later.
          y: Number(item.y) || 0,
        };
        try {
          this.onEvent(message);
        } catch (error) {
          this.log('error', `派发消息失败：${error?.message ?? error}`);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  markSeen(key) {
    this.seen.add(key);
    this.seenOrder.push(key);
    if (this.seenOrder.length > MAX_SEEN) {
      const drop = this.seenOrder.splice(0, this.seenOrder.length - MAX_SEEN);
      for (const item of drop) this.seen.delete(item);
    }
  }

  /**
   * Forget the visible tail so the next poll re-adopts it as the baseline.
   * `keepTail` is for hiccups that do not really change the conversation (the window blinked,
   * nobody had a chat open for a poll, the driver restarted): the old tail stays, so the first
   * poll afterwards can still tell which messages are new instead of silently swallowing them.
   */
  resetBaseline({ keepTail = false } = {}) {
    if (!keepTail) this.prevTail = [];
    this.primed = false;
    this.seen.clear();
    this.seenOrder = [];
    if (keepTail) this.primed = true;
  }

  /**
   * The driver answers most commands with a partial state (read/send only carry window+chat, and
   * `read` even drops `self`). Replacing our state with one of those used to wipe the geometry and
   * DPI fields, so the UI showed "— · 缩放 100%" right after the first poll. Merge instead: only
   * keys that are actually present in the reply overwrite what we already know.
   */
  mergeState(raw) {
    const state = raw ?? {};
    const next = { ...this.state };
    if ('window' in state) {
      next.window = state.window === true;
      if (next.window && !('minimized' in state)) next.minimized = false;
    }
    if ('minimized' in state) next.minimized = state.minimized === true;
    if ('chat' in state) {
      let chat = state.chat ?? null;
      if (chat && typeof chat === 'object') {
        chat = { Title: String(chat.Title ?? chat.title ?? ''), Kind: String(chat.Kind ?? chat.kind ?? 'unknown') };
        if (!chat.Title) chat = null;
      } else {
        chat = null;
      }
      next.chat = chat;
    }
    if ('self' in state) next.self = String(state.self ?? '');
    if ('editor' in state) next.editor = String(state.editor ?? '');
    if ('hwnd' in state) next.hwnd = Number(state.hwnd) || 0;
    if ('pid' in state) next.pid = Number(state.pid) || 0;
    if (state.rect && typeof state.rect === 'object') {
      const rect = state.rect;
      next.geometry = { x: Number(rect.x) || 0, y: Number(rect.y) || 0, w: Number(rect.w) || 0, h: Number(rect.h) || 0 };
    }
    if (Number(state.scale) > 0) next.scale = Number(state.scale);
    // 0 means "not measurable right now" (window gone); keep the last real value.
    if (Number(state.dpi) > 0) next.dpi = Number(state.dpi);
    if ('dpiAware' in state) next.dpiAware = state.dpiAware === true;
    return next;
  }

  normalizeState(raw) {
    const state = raw ?? {};
    const rect = state.rect && typeof state.rect === 'object' ? state.rect : null;
    let chat = state.chat ?? null;
    if (chat && typeof chat === 'object') {
      chat = { Title: String(chat.Title ?? chat.title ?? ''), Kind: String(chat.Kind ?? chat.kind ?? 'unknown') };
      if (!chat.Title) chat = null;
    } else {
      chat = null;
    }
    return {
      window: state.window === true,
      minimized: state.minimized === true,
      chat,
      self: String(state.self ?? ''),
      editor: String(state.editor ?? ''),
      geometry: rect
        ? { x: Number(rect.x) || 0, y: Number(rect.y) || 0, w: Number(rect.w) || 0, h: Number(rect.h) || 0 }
        : null,
      scale: Number(state.scale) > 0 ? Number(state.scale) : 1,
      dpi: Number(state.dpi) || 0,
      dpiAware: state.dpiAware === true,
      hwnd: Number(state.hwnd) || 0,
      pid: Number(state.pid) || 0,
    };
  }

  /* --------------------------------- send --------------------------------- */

  /**
   * Re-read the live window state from the driver. Used when the cached chat does not match the
   * target of a send: a poll can lag behind a manual switch, so ask once before refusing.
   */
  async refreshState() {
    if (!this.connected) return this.state;
    try {
      const response = await this.request('state', {}, 6_000);
      if (response?.state) this.state = this.mergeState(response.state);
    } catch {
      /* keep the cached state; the driver re-verifies the live window before typing anyway */
    }
    return this.state;
  }

  /**
   * Binding a UIA request carries to the driver: expected chat + kind + account + window. When the
   * caller knows the planned chat (a turn's chatKey / an explicit target) it must pass it;
   * otherwise we snapshot the current state so the driver can still refuse if the window changes.
   */
  contextPayload(extra = {}) {
    const explicitTarget = String(extra.target ?? '').trim();
    const stateChat = this.state.chat ?? null;
    const target = explicitTarget || String(stateChat?.Title ?? '').trim();
    let chatType = '';
    if (extra.chatType === 'group' || extra.chatType === 'private') chatType = extra.chatType;
    else if (isKnownChatKind(stateChat?.Kind)) chatType = String(stateChat.Kind).toLowerCase();
    const payload = {};
    if (target) payload.target = target;
    if (chatType) payload.chatType = chatType;
    if (!extra.omitIdentity) {
      if (this.state.self) payload.self = this.state.self;
      if (Number(this.state.hwnd) > 0) payload.hwnd = Number(this.state.hwnd);
      if (Number(this.state.pid) > 0) payload.pid = Number(this.state.pid);
    }
    return payload;
  }

  /**
   * Node-side pre-check against the last polled state. It mirrors the driver's live check so a
   * stale cache never even triggers a request; the driver still re-verifies the real window.
   */
  sendContextGuard({ target = '', chatType = '' } = {}) {
    const wantTarget = String(target ?? '').trim();
    const wantKind = chatType === 'group' || chatType === 'private' ? chatType : '';
    const chat = this.state.chat ?? null;
    const title = String(chat?.Title ?? '').trim();
    const kind = String(chat?.Kind ?? '').toLowerCase();
    if (!wantTarget) return { ok: false, code: 'target_missing', error: '没有目标会话，拒绝发送（不按当前窗口猜测）' };
    if (!title) return { ok: false, code: 'no_chat', error: '当前没有打开的会话窗口，无法发送' };
    if (!isKnownChatKind(kind)) {
      return { ok: false, code: 'chat_kind_unknown', error: `无法识别当前会话「${title}」是群聊还是私聊，为防发错不发送` };
    }
    if (!titlesMatch(title, wantTarget)) {
      return { ok: false, code: 'target_mismatch', error: `当前打开的会话是「${title}」，与目标「${wantTarget}」不一致，已取消发送` };
    }
    if (wantKind && kind !== wantKind) {
      return { ok: false, code: 'chat_kind_mismatch', error: `当前会话「${title}」的类型是 ${kind}，与目标类型 ${wantKind} 不一致，已取消发送` };
    }
    return { ok: true, target: title, chatType: kind };
  }

  /** A refused/never-sent outcome in the same shape as normalizeSendReceipt(). */
  sendFailure(code, error, base = {}) {
    return {
      ok: false,
      sent: false,
      submitted: false,
      delivery: 'not_sent',
      confirmed: null,
      inputVerified: false,
      encodeReplaced: false,
      typed: '',
      expected: '',
      original: String(base.text ?? ''),
      target: String(base.target ?? ''),
      chat: String(this.state.chat?.Title ?? ''),
      chatKind: String(this.state.chat?.Kind ?? ''),
      self: String(this.state.self ?? ''),
      error: String(error ?? ''),
      code: String(code ?? ''),
      retryable: true,
      warnings: [],
      legacy: false,
    };
  }

  /** A `request()` that failed while sending: only a proven pre-flight refusal is "not sent". */
  failedSendOutcome(error, epoch, base = {}) {
    const classified = classifySendFailure(error);
    const stale = epoch !== this.linkEpoch;
    const committed = classified.delivery === 'uncertain';
    const warnings = [];
    if (committed) warnings.push('发送请求可能已经到达驱动；请勿直接重发');
    if (stale) warnings.push('连接在等待结果期间发生变化，本次结果不再属于当前链接');
    return {
      ok: committed,
      sent: committed,
      submitted: committed,
      delivery: classified.delivery,
      confirmed: null,
      inputVerified: false,
      encodeReplaced: false,
      typed: '',
      expected: '',
      original: String(base.text ?? ''),
      target: String(base.target ?? ''),
      chat: String(this.state.chat?.Title ?? ''),
      chatKind: String(this.state.chat?.Kind ?? ''),
      self: String(this.state.self ?? ''),
      error: `${committed ? '发送结果未知：' : '未发送：'}${classified.error}`,
      code: stale ? 'link_changed' : classified.code,
      retryable: classified.retryable && !stale,
      warnings,
      legacy: false,
    };
  }

  async sendText(chatType, target, text, _options = {}) {
    const rawBody = String(text ?? '').trim();
    const parsed = parseOutgoingText(rawBody);
    const body = parsed.text;
    const wantKind = chatType === 'private' ? 'private' : 'group';
    const base = { target: String(target ?? '').trim(), text: body };
    if (!body) return this.sendFailure('empty_text', '消息内容为空', base);
    if (!this.connected) return this.sendFailure('not_connected', 'QQNT 驱动未运行', base);
    const guard = this.sendContextGuard({ target: base.target, chatType: wantKind });
    if (!guard.ok) return this.sendFailure(guard.code, guard.error, base);
    const epoch = this.linkEpoch;
    const payload = {
      text: body,
      parts: parsed.parts,
      ...this.contextPayload({ target: guard.target, chatType: guard.chatType }),
    };
    let response;
    try {
      response = await this.request('send', payload, 30_000);
    } catch (error) {
      return this.failedSendOutcome(error, epoch, base);
    }
    const result = response?.result;
    if (epoch !== this.linkEpoch || !this.connected) {
      // The link changed while we waited: never report a clean success or touch the new account's
      // state. If the driver committed the send, it happened on the old channel.
      const receipt = normalizeSendReceipt(result, {
        ...base,
        target: guard.target,
        chat: this.state.chat?.Title ?? '',
        chatKind: this.state.chat?.Kind ?? '',
        self: this.state.self ?? '',
      });
      const committed = receipt.delivery !== 'not_sent';
      return {
        ...receipt,
        ok: committed,
        sent: committed,
        submitted: committed,
        delivery: committed ? 'uncertain' : 'not_sent',
        chat: '',
        chatKind: '',
        code: committed ? 'link_changed' : receipt.code || 'link_changed',
        error: committed
          ? '发送请求已提交，但连接在等待期间发生变化，无法确认结果；请勿重复发送'
          : '连接在发送前发生变化，消息未发出',
        retryable: !committed,
        confirmed: null,
        warnings: [...(receipt.warnings ?? []), ...(committed ? ['连接变化发生在发送提交之后；请勿重复发送'] : [])],
      };
    }
    this.state = this.mergeState(response?.state);
    const outcome = normalizeSendReceipt(result, {
      ...base,
      target: guard.target,
      chat: this.state.chat?.Title ?? '',
      chatKind: this.state.chat?.Kind ?? '',
      self: this.state.self ?? '',
    });
    if (outcome.delivery === 'not_sent') {
      this.log('warn', `未发送到「${guard.target}」：${outcome.error}`);
    } else if (outcome.delivery === 'uncertain') {
      this.log('warn', `已提交到「${guard.target}」，但无法确认结果（${outcome.error || outcome.code}）；不重发`);
    } else {
      const extra = outcome.encodeReplaced ? '（含 GBK 替换字符）' : '';
      this.log('debug', `已发送 ${body.length} 字到「${guard.target}」${extra}${outcome.confirmed === false ? '（聊天记录暂未确认）' : ''}`);
    }
    return outcome;
  }

  /* -------------------------------- pictures -------------------------------- */

  /**
   * Crops one picture bubble out of the QQ window and returns the PNG bytes.
   * PrintWindow renders the window even when it is behind other windows, so this
   * never needs to bring QQ to the foreground.
   */
  async captureImage(rect, options = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const box = rect && typeof rect === 'object' ? rect : null;
    if (!box) throw new Error('图片位置未知');
    const payload = {
      rect: { x: Number(box.x) || 0, y: Number(box.y) || 0, w: Number(box.w) || 0, h: Number(box.h) || 0 },
      ...this.contextPayload({ target: options.target, chatType: options.chatType }),
    };
    // A row position lets the driver re-locate that same picture before cropping instead of
    // trusting coordinates measured earlier (new messages / scrolling shift them; audit A20).
    if (Number(options.y) > 0) payload.rowY = Number(options.y);
    const response = await this.request(
      'shot',
      payload,
      30_000,
    );
    const result = response?.result;
    if (!response?.ok || !result?.path) throw new Error(response?.error ?? '截图失败');
    const data = fs.readFileSync(result.path);
    try {
      fs.unlinkSync(result.path);
    } catch {
      /* the temp file is disposable */
    }
    if (data.length < 64) throw new Error('截图内容为空');
    return {
      data,
      width: Number(result.width) || 0,
      height: Number(result.height) || 0,
      window: result.window ?? '',
      // 驱动顺便算的 16x16 指纹：用来在本机图片缓存里认回同一张图的原图。
      fp: typeof result.fp === 'string' ? result.fp : '',
    };
  }

  /**
   * 把截图指纹和一批本机图片文件比对，驱动侧解码并算指纹（Node 没有图像解码器）。
   * 返回按距离升序的候选，最多 8 条。
   */
  async matchPic({ fp, paths, timeoutMs = 30_000 } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean).map(String);
    if (!list.length) return { candidates: [] };
    const response = await this.request('matchpic', { fp: String(fp ?? ''), paths: list }, timeoutMs);
    if (!response?.ok) throw new Error(response?.error ?? '原图比对失败');
    const candidates = Array.isArray(response.result) ? response.result : Array.isArray(response.result?.candidates) ? response.result.candidates : [];
    return { candidates };
  }

  /**
   * 读一张原图并转成 PNG（GIF 取首帧；过大的图长边缩到 2048），返回字节。
   */
  async originalImage({ path: filePath, maxBytes = 0, timeoutMs = 30_000 } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const response = await this.request('origimage', { path: String(filePath ?? ''), maxBytes: Number(maxBytes) || 0 }, timeoutMs);
    const result = response?.result;
    if (!response?.ok || !result?.path) throw new Error(response?.error ?? '读取原图失败');
    const data = fs.readFileSync(result.path);
    try {
      fs.unlinkSync(result.path);
    } catch {
      /* the temp file is disposable */
    }
    if (data.length < 64) throw new Error('原图内容为空');
    return {
      data,
      width: Number(result.width) || 0,
      height: Number(result.height) || 0,
      origWidth: Number(result.origWidth) || 0,
      origHeight: Number(result.origHeight) || 0,
      source: String(result.source ?? ''),
    };
  }

  /**
   * A picture bubble is laid out a moment after its message appears, so the rect that came with
   * the poll can be empty. Ask the driver for that same row's rect, waiting for the image to
   * finish decoding instead of guessing (and never reusing an older picture's rect).
   */
  async locateImage({ y = 0, waitMs = 4000, target = '', chatType = '' } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const payload = {
      y: Number(y) || 0,
      waitMs: Number(waitMs) || 4000,
      ...this.contextPayload({ target, chatType }),
    };
    const response = await this.request('imageat', payload, 25_000);
    const result = response?.result;
    if (!response?.ok || !result?.rect) throw new Error(response?.error ?? result?.error ?? '图片还没加载出来');
    return result;
  }

  /**
   * 右键菜单（探针 + 收藏表情用）：在指定屏幕坐标（或 rowY 那一行的图片上）点右键，
   * 把弹出的菜单读成 [{name, ct, x, y, w, h, patterns}]；带 label 时顺手点那一项。
   * QQ 9.9 的菜单是主窗口里的 DOM（不是原生 #32768 窗口），所以 domMenu 才是真正的那一份。
   * 全程窗口消息，不移动真实鼠标。
   */
  async ctxmenu({ x = 0, y = 0, rowY = 0, label = '', target = '', chatType = '' } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const payload = {
      x: Number(x) || 0,
      y: Number(y) || 0,
      rowY: Number(rowY) || 0,
      label: String(label ?? ''),
      ...this.contextPayload({ target, chatType }),
    };
    const response = await this.request(
      'ctxmenu',
      payload,
      40_000,
    );
    if (!response?.ok) throw new Error(String(response?.error ?? '右键菜单失败'));
    return response.result;
  }

  /**
   * 收藏一张对方发来的图：右键那条消息 → 菜单「添加到表情」→ 等 QQ 把原图写进
   * `personal_emoji\Ori`（文件名就是内容的 MD5）→ 返回 hash 与耗时。
   *
   * 菜单是 DOM 节点，驱动尽量用 InvokePattern 点它；落盘有延迟，所以这里按 waitMs 等文件，
   * 而不是点完就报成功。返回 added=false 表示菜单点到了但文件没出现（QQ 可能还在写盘）。
   */
  async collectSticker({ rowY = 0, label = '', waitMs = 90000, dir = '', preferClick = false, target = '', chatType = '' } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const wait = Math.max(1000, Number(waitMs) || 90000);
    const payload = {
      rowY: Number(rowY) || 0,
      waitMs: wait,
      ...this.contextPayload({ target, chatType }),
    };
    if (label) payload.label = String(label);
    if (dir) payload.dir = String(dir);
    /* 实验开关：走「窗口消息点击菜单项」而不是 InvokePattern，用来验证能不能全程不抢前台。 */
    if (preferClick) payload.preferClick = true;
    /* 收藏要占着驱动好几十秒（点菜单、等写盘、扫面板），这段时间别让 12 秒的轮询把
     * lastError 写成「驱动响应超时（read）」——那不是故障，只是驱动在忙。 */
    this.busy = true;
    let response;
    try {
      response = await this.request('collectsticker', payload, wait + 20_000);
    } finally {
      this.busy = false;
    }
    if (!response?.ok) throw new Error(String(response?.error ?? '收藏表情失败'));
    const result = response.result ?? {};
    /* 驱动没等到新文件时 ok=false，但这往往是「这张早就收藏过」或 QQ 写盘慢，不是链路坏了：
     * 交给上层当成「没落盘」如实回报，不要抛错中断模型这一轮。 */
    if (result.ok === false) {
      return {
        added: false,
        reason: String(result.error ?? '菜单点到了，但没等到新文件'),
        code: String(result.code ?? ''),
        via: String(result.via ?? ''),
        clickVerified: result.clickVerified === true,
        elapsedMs: Number(result.elapsedMs) || 0,
        dir: String(result.dir ?? ''),
        fg1: String(result.fg1 ?? ''),
        fg3: String(result.fg3 ?? ''),
        fgRestored: result.fgRestored === true,
      };
    }
    return {
      added: Boolean(result.added),
      hash: String(result.hash ?? ''),
      file: String(result.file ?? ''),
      bytes: Number(result.bytes) || 0,
      code: String(result.code ?? ''),
      dir: String(result.dir ?? ''),
      via: String(result.via ?? ''),
      clickVerified: result.clickVerified === true,
      elapsedMs: Number(result.elapsedMs) || 0,
      fg1: String(result.fg1 ?? ''),
      fg3: String(result.fg3 ?? ''),
      fgRestored: result.fgRestored === true,
    };
  }

  /* -------------------------------- switching ------------------------------ */  /** Chat that counts as the test window (all self-test traffic happens there). */
  testChat() {
    return String(this.store.config.qqnt?.testChat ?? '').trim();
  }

  /** 'test' when the open chat is the test chat, 'chat' when any other chat is open, else ''. */
  mode() {
    const title = this.state.chat?.Title ?? '';
    if (!title) return '';
    const test = this.testChat();
    return test && title === test ? 'test' : 'chat';
  }

  /**
   * Opens a chat by clicking its row in the conversation list. QQ must be showing the list
   * (no search box is driven — the human keeps the list open).
   */
  async switchTo(target) {
    const name = String(target ?? '').trim();
    if (!name) throw new Error('缺少会话名称');
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const response = await this.request('switch', { text: name }, 30_000);
    this.state = this.mergeState(response?.state);
    if (!response?.ok) throw new Error(String(response?.error ?? response?.result?.error ?? '切换会话失败'));
    const chat = this.state.chat?.Title ?? '';
    this.log('info', `已切换到会话「${chat}」`);
    return { ok: true, chat, kind: this.state.chat?.Kind ?? '', mode: this.mode() };
  }

  /* -------------------------------- stickers ------------------------------- */

  /**
   * Reads QQ's own emoji folder (`Tencent Files\<uin>\nt_qq\nt_data\Emoji\personal_emoji\Ori`).
   * That folder holds the collected stickers at full resolution, one file per sticker named
   * after the MD5 of its bytes, and deletions in the client never propagate there - so it is
   * the authoritative library source. No panel is needed, hence nothing gets clipped.
   */
  async scanEmoji(dir = '') {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const payload = {};
    if (dir) payload.dir = String(dir);
    const response = await this.request('emojiscan', payload, 180_000);
    const result = response?.result;
    if (!response?.ok || !result?.ok) throw new Error(String(response?.error ?? result?.error ?? '读取表情目录失败'));
    return {
      dir: String(result.dir ?? ''),
      total: Number(result.count) || 0,
      items: Array.isArray(result.items) ? result.items : [],
    };
  }

  /**
   * Opens the 收藏表情 panel and returns the visible cells with their editable titles and
   * fingerprints. Used only to harvest titles for the folder-backed library (the panel paints
   * just the rows currently scrolled into view).
   */
  async listStickers() {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const response = await this.request('stickers', {}, 120_000);
    const result = response?.result;
    if (!response?.ok || !result?.ok) throw new Error(String(response?.error ?? result?.error ?? '读取表情面板失败'));
    return {
      dir: String(result.dir ?? ''),
      total: Number(result.seen) || 0,
      usable: Number(result.usable) || 0,
      panel: Number(result.panel) || 0,
      partial: Number(result.partial) || 0,
      items: Array.isArray(result.items) ? result.items : [],
    };
  }

  /**
   * Sends one sticker via a background click on its panel cell. The library is keyed by the
   * on-disk artwork, so the fingerprint (`fp`) is the primary identifier: the driver matches it
   * against the cells currently on screen and clicks the closest one.
   */
  /** Read the timeline without consuming it (used to verify that something really was sent). */
  async readTimeline({ limit = 40, target = '', chatType = '' } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const payload = { limit };
    // Only bind a chat when the caller names one. Post-send verification passes the chat it sent
    // into, so pictures from a freshly opened chat can never count as confirmation (A20).
    if (target) Object.assign(payload, this.contextPayload({ target, chatType }));
    const epoch = this.linkEpoch;
    const response = await this.request('read', payload, 20_000);
    if (epoch !== this.linkEpoch) {
      const error = new Error('读取消息列表时连接发生变化，本次结果已作废');
      error.code = 'link_changed';
      throw error;
    }
    if (!response?.ok) {
      const error = new Error(String(response?.error ?? '读取消息列表失败'));
      error.code = String(response?.code ?? response?.result?.code ?? '');
      throw error;
    }
    return { state: response.state ?? {}, chat: response.chat ?? '', items: response.items ?? [], stable: response.stable !== false };
  }

  /** Normalize a driver `sendsticker` result into the same delivery vocabulary as text sends. */
  stickerOutcome(result, { base = {}, hash = '', title = '' } = {}) {
    const r = result && typeof result === 'object' ? result : {};
    const clicked = r.clicked === true || r.ok === true;
    const submitted = r.submitted === true || clicked;
    const rawDelivery = String(r.delivery ?? '').toLowerCase();
    let delivery = 'not_sent';
    if (SEND_DELIVERY.has(rawDelivery)) delivery = rawDelivery;
    else if (clicked) delivery = 'sent';
    if (r.ok === false && clicked) delivery = 'uncertain';
    if (delivery === 'not_sent' && clicked) delivery = 'uncertain';
    if (delivery === 'not_sent' && submitted) delivery = 'uncertain';
    const warnings = [];
    if (delivery === 'uncertain') warnings.push('表情可能已经发出，但无法确认；请勿重复发送');
    return {
      ok: delivery !== 'not_sent',
      clicked,
      submitted,
      delivery,
      confirmed: null,
      target: String(base.target ?? ''),
      chat: String(this.state.chat?.Title ?? ''),
      chatKind: String(this.state.chat?.Kind ?? ''),
      self: String(this.state.self ?? ''),
      title: String(r.title ?? title ?? ''),
      hash: String(r.hash ?? hash ?? ''),
      matchedBy: String(r.matchedBy ?? ''),
      error: String(r.error ?? ''),
      code: String(r.code ?? ''),
      retryable: delivery === 'not_sent' && !clicked,
      warnings,
    };
  }

  failedStickerOutcome(error, epoch, base = {}, extra = {}) {
    const classified = classifySendFailure(error);
    const stale = epoch !== this.linkEpoch;
    const committed = classified.delivery === 'uncertain';
    return {
      ok: committed,
      clicked: committed,
      submitted: committed,
      delivery: classified.delivery,
      confirmed: null,
      target: String(base.target ?? ''),
      chat: String(this.state.chat?.Title ?? ''),
      chatKind: String(this.state.chat?.Kind ?? ''),
      self: String(this.state.self ?? ''),
      title: String(extra.title ?? ''),
      hash: String(extra.hash ?? ''),
      matchedBy: '',
      error: `${committed ? '发送结果未知：' : '未发送：'}${classified.error}`,
      code: stale ? 'link_changed' : classified.code,
      retryable: classified.retryable && !stale,
      warnings: committed ? ['表情发送请求可能已到达驱动；请勿直接重发'] : [],
    };
  }

  async sendSticker({ hash, title, index, fp, target = '', chatType = '' } = {}) {
    const base = { target: String(target ?? '').trim() };
    const wantKind = chatType === 'private' ? 'private' : chatType === 'group' ? 'group' : isKnownChatKind(this.state.chat?.Kind) ? String(this.state.chat.Kind).toLowerCase() : '';
    if (!this.connected) return this.sendFailure('not_connected', 'QQNT 驱动未运行', base);
    const guard = this.sendContextGuard({ target: base.target, chatType: wantKind });
    if (!guard.ok) return this.sendFailure(guard.code, guard.error, base);
    const payload = { ...this.contextPayload({ target: guard.target, chatType: guard.chatType }) };
    if (hash) payload.hash = String(hash);
    if (title) payload.title = String(title);
    if (fp) payload.fp = String(fp);
    if (Number.isInteger(index) && index >= 0) payload.index = index;
    if (!payload.hash && !payload.title && !payload.fp && payload.index === undefined) return this.sendFailure('missing_identifier', '缺少表情标识', base);
    const epoch = this.linkEpoch;
    let response;
    try {
      response = await this.request('sendsticker', payload, 90_000);
    } catch (error) {
      return this.failedStickerOutcome(error, epoch, base, { hash, title });
    }
    const outcome = this.stickerOutcome(response?.result, { base, hash, title });
    if (epoch !== this.linkEpoch) {
      const committed = outcome.delivery !== 'not_sent';
      return {
        ...outcome,
        ok: committed,
        submitted: committed,
        delivery: committed ? 'uncertain' : 'not_sent',
        code: committed ? 'link_changed' : outcome.code || 'link_changed',
        error: committed ? '表情发送请求已提交，但连接在等待期间发生变化，无法确认结果；请勿重复发送' : '连接在发送前发生变化，表情未发送',
        retryable: !committed,
        warnings: [...outcome.warnings, ...(committed ? ['连接变化发生在点击之后；请勿重复发送'] : [])],
      };
    }
    if (outcome.delivery !== 'not_sent') this.log('debug', `表情面板已点击「${outcome.title || title || hash || ''}」（是否真的发出由引擎确认）`);
    else this.log('warn', `表情未发送：${outcome.error}`);
    return outcome;
  }

  /**
   * Checks the whole library against the panel in ONE panel session.
   *
   * Opening/closing the panel per sticker made it flicker in QQ, so the driver compares every
   * entry from a single scan and returns the misses.
   */
  async checkStickers(items) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const entries = (items ?? []).slice(0, 200).map((item) => ({
      hash: String(item.hash ?? ''),
      title: String(item.title ?? ''),
      fp: String(item.fp ?? ''),
    }));
    if (entries.length === 0) throw new Error('表情库为空');
    const response = await this.request('checkstickers', { entries }, 300_000);
    const result = response?.result;
    if (!response?.ok || !result?.ok) throw new Error(String(response?.error ?? result?.error ?? '检测失败'));
    return {
      total: Number(result.total ?? entries.length),
      matched: Number(result.matched ?? 0),
      missing: Array.isArray(result.missing) ? result.missing : [],
      ambiguous: Array.isArray(result.ambiguous) ? result.ambiguous : [],
      loose: Array.isArray(result.loose) ? result.loose : [],
      panel: Number(result.panel ?? 0),
    };
  }

  /**
   * Resolves a library entry against the open panel without clicking anything.
   *
   * The panel and the on-disk folder drift apart (new stickers, deleted ones, reordering), so
   * the "检测表情库" action uses this to report which entries can still be found.
   */
  /**
   * Crops one sticker cell out of the panel and returns it as base64 PNG.
   *
   * QQ writes a sticker's artwork to `personal_emoji\Ori` with some delay (and never for animated
   * ones in some builds), so a freshly favourite sticker exists only in the panel. The library
   * stores this crop as its thumbnail so the entry is not a grey box.
   */
  async cellImage({ fp = '', title = '', index } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const payload = {};
    if (fp) payload.fp = String(fp);
    if (title) payload.title = String(title);
    if (Number.isInteger(index) && index >= 0) payload.index = index;
    if (Object.keys(payload).length === 0) throw new Error('缺少表情标识');
    const response = await this.request('cellimage', payload, 240_000);
    const result = response?.result;
    if (!response?.ok || !result?.ok) {
      throw new Error(String(response?.error ?? result?.error ?? '取不到这张表情的图'));
    }
    return { png: String(result.png ?? ''), title: String(result.title ?? ''), matchedBy: String(result.matchedBy ?? '') };
  }

  async matchSticker({ hash, title, index, fp } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const payload = {};
    if (hash) payload.hash = String(hash);
    if (title) payload.title = String(title);
    if (fp) payload.fp = String(fp);
    if (Number.isInteger(index) && index >= 0) payload.index = index;
    if (Object.keys(payload).length === 0) throw new Error('缺少表情标识');
    const response = await this.request('matchsticker', payload, 120_000);
    const result = response?.result;
    if (!response?.ok || !result?.ok) {
      return { ok: false, error: String(response?.error ?? result?.error ?? '找不到这张表情'), matchedBy: String(result?.matchedBy ?? '') };
    }
    return { ok: true, title: String(result.title ?? ''), matchedBy: String(result.matchedBy ?? ''), seen: Number(result.seen ?? 0) };
  }

  /**
   * Resolves a display name to the sender's QQ number.
   *
   * Group messages only carry a display name, and display names change. The QQ number is the
   * stable identity, so the driver clicks that sender's avatar in the background, reads the QQ
   * number off the profile card and closes the card again. Never call this in a hot loop: it
   * costs a few hundred milliseconds per unseen name.
   */
  async whois(name, { timeoutMs = 4500, y = 0, target = '', chatType = '' } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const who = String(name ?? '').trim();
    if (!who) throw new Error('昵称不能为空');
    const payload = { name: who, timeoutMs, y: Number(y) || 0, ...this.contextPayload({ target, chatType }) };
    const response = await this.request('whois', payload, 30_000);
    const result = response?.result;
    if (!response?.ok || !result?.ok) {
      const error = new Error(String(response?.error ?? result?.error ?? '识别发送人失败'));
      error.code = String(response?.code ?? result?.code ?? '');
      throw error;
    }
    return {
      name: String(result.name ?? who),
      uin: String(result.uin ?? ''),
      nickname: String(result.nickname ?? ''),
      ms: Number(result.ms ?? 0),
    };
  }

  /**
   * Commit a sticker that QQ only dropped into the composer as a draft.
   * Returns `{draft, flushed, delivery, ...}`; does nothing when the composer is empty. The request
   * carries the target chat so Enter is never pressed after the window switched, and the driver
   * refuses when the editor holds user text (audit A15/A01).
   */
  async flushDraft({ target = '', chatType = '' } = {}) {
    if (!this.connected) throw new Error('QQNT 驱动未运行');
    const wantTarget = String(target ?? '').trim() || String(this.state.chat?.Title ?? '');
    const wantKind = chatType === 'private' ? 'private' : chatType === 'group' ? 'group' : isKnownChatKind(this.state.chat?.Kind) ? String(this.state.chat.Kind).toLowerCase() : '';
    const guard = this.sendContextGuard({ target: wantTarget, chatType: wantKind });
    if (!guard.ok) {
      const error = new Error(guard.error);
      error.code = guard.code;
      throw error;
    }
    const response = await this.request('flush', this.contextPayload({ target: guard.target, chatType: guard.chatType }), 30_000);
    const result = response?.result;
    if (!response?.ok) throw new Error(String(response?.error ?? '提交草稿失败'));
    if (result?.flushed) this.log('info', '已提交输入框里的表情草稿');
    const rawDelivery = String(result?.delivery ?? '').toLowerCase();
    const delivery = SEND_DELIVERY.has(rawDelivery) ? rawDelivery : result?.flushed ? 'sent' : 'not_sent';
    return {
      draft: Boolean(result?.draft),
      flushed: Boolean(result?.flushed),
      submitted: result?.submitted === true || Boolean(result?.flushed),
      delivery,
      code: String(result?.code ?? ''),
      error: String(result?.error ?? ''),
      editorText: String(result?.editorText ?? ''),
      target: guard.target,
    };
  }

  /* -------------------------------- status -------------------------------- */

  status() {
    const chat = this.state.chat;
    return {
      transport: 'qqnt-ui',
      connected: this.connected && Boolean(chat),
      running: this.connected,
      connecting: this.connecting,
      desired: this.desired,
      window: this.state.window,
      minimized: this.state.minimized,
      geometry: this.state.geometry,
      scale: this.state.scale,
      dpi: this.state.dpi,
      dpiAware: this.state.dpiAware,
      chat: chat ? chat.Title : '',
      chatKind: chat ? chat.Kind : '',
      testChat: this.testChat(),
      mode: this.mode(),
      self: this.state.self,
      nickname: this.state.self,
      driver: this.driverPath,
      pollMs: Number(this.store.config.qqnt?.pollMs) || 1000,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      uiHiccups: this.uiHiccups ?? 0,
      startFailures: this.startFailures,
      paused: this.paused,
      linkEpoch: this.linkEpoch,
      hwnd: Number(this.state.hwnd) || 0,
      pid: Number(this.state.pid) || 0,
    };
  }
}
