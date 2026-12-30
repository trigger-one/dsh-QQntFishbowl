// Regression tests for asynchronous stdin failures in the QQNT transport.
// A dying PowerShell child must not crash the DSH host with an unhandled EPIPE.
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QqntUiClient,
  classifySendFailure,
  isKnownChatKind,
  normalizeSendReceipt,
  parseLockRecord,
  titlesMatch,
  validateProcessIdentity,
} from '../lib/qqnt.js';

class FakeStdin extends EventEmitter {
  constructor(mode = 'epipe') {
    super();
    this.mode = mode;
  }

  write(_line, callback) {
    if (this.mode === 'epipe') {
      queueMicrotask(() => {
        const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        this.emit('error', error);
        callback?.(error);
      });
    }
    return false;
  }
}

class FakeChild extends EventEmitter {
  constructor(mode = 'epipe') {
    super();
    this.pid = 4321;
    this.killed = false;
    this.stdin = new FakeStdin(mode);
  }

  kill() {
    this.killed = true;
  }
}

const logs = [];
const store = { config: { qqnt: { pollMs: 1000 }, debug: { verbose: true } } };
const makeClient = () => new QqntUiClient({
  store,
  log: (kind, text) => logs.push(`${kind}: ${text}`),
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

const driverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'qqnt-driver.ps1');

/** A connected-looking transport whose `request()` is scripted per test. */
const makeTransport = ({ chat = { Title: '群A', Kind: 'group' }, self = '测试号', hwnd = 100, pid = 200, onEvent = () => {} } = {}) => {
  const logs = [];
  const requests = [];
  const client = new QqntUiClient({
    store: { config: { qqnt: {} }, state: {}, saveState() {} },
    onEvent,
    log: (kind, text) => logs.push(`${kind}: ${text}`),
    driverPath,
  });
  client.proc = { pid: 111, killed: false, stdin: { write() {} } };
  client.state = client.normalizeState({ window: true, chat, self, hwnd, pid, rect: { x: 0, y: 0, w: 800, h: 600 } });
  client.currentChat = String(chat?.Title ?? '');
  client.__respond = null;
  client.request = async (cmd, extra, timeoutMs) => {
    requests.push({ cmd, extra, timeoutMs });
    if (typeof client.__respond === 'function') return client.__respond({ cmd, extra, timeoutMs });
    return { ok: true };
  };
  return { client, logs, requests };
};

let pass = 0;
let fail = 0;
const check = (name, actual, expected) => {
  if (actual === expected) {
    pass += 1;
    console.log(`PASS ${name} -> ${actual}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} -> got ${actual}, want ${expected}`);
  }
};
/** Boolean assertions with a free-form detail shown only on failure. */
const checkOk = (name, condition, detail = '') => {
  if (condition === true) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
};

// 1. A request written to a pipe that reports EPIPE rejects cleanly.
{
  const client = makeClient();
  const child = new FakeChild();
  client.proc = child;
  client.watchChildInput(child);
  let rejected = null;
  try {
    await client.request('read');
  } catch (error) {
    rejected = error;
  }
  check('async EPIPE rejects the request', rejected?.code, 'EPIPE');
  check('failed request leaves no pending entries', client.pending.size, 0);
  check('input failure is remembered', /QQNT 驱动输入流错误/.test(client.lastError), true);
}

// 2. Closing an idle driver with a broken stdin does not leave an uncaught error.
{
  logs.length = 0;
  const client = makeClient();
  const child = new FakeChild();
  client.proc = child;
  client.watchChildInput(child);
  client.killDriver();
  await tick();
  await tick();
  check('idle kill clears the process', client.proc, null);
  check('idle kill still terminates the child', child.killed, true);
  check('old input error is only logged', logs.some((line) => line.includes('已忽略旧 QQNT 驱动输入流错误')), true);
}

// 3. A late error from an old child cannot fail pending work of the new child.
{
  const client = makeClient();
  const oldChild = new FakeChild('silent');
  const newChild = new FakeChild('silent');
  client.proc = newChild;
  client.watchChildInput(newChild);
  let settled = false;
  const pending = client.request('read').then((value) => {
    settled = true;
    return value;
  });
  client.failPending(new Error('old child exited'), oldChild);
  await tick();
  check('old child error leaves new pending request alive', settled, false);
  check('new pending request is still tracked', client.pending.size, 1);
  client.onLine(JSON.stringify({ id: client.nextId - 1, ok: true, state: {} }));
  const answer = await pending;
  check('new pending request still resolves', answer.ok, true);
}

// 4. Windows PowerShell 5.1 reads a BOM-less script as ANSI; Chinese string literals then fail to
// parse and the child exits before the hello request can be written (the EPIPE symptom above).
{
  const raw = fs.readFileSync(new URL('../resources/qqnt-driver.ps1', import.meta.url));
  check('driver keeps UTF-8 BOM for Windows PowerShell', raw.subarray(0, 3).toString('hex'), 'efbbbf');
  const text = raw.toString('utf8');
  check('driver uses renamed temporary/lock names', text.includes('dsh-QQntFishbowl-'), true);
  check('driver has no old renamed temporary/lock names', /dsh-fishbowl-/.test(text), false);
}

/* ------------------------- 5. lock record + process identity (A05) ------------------------- */
{
  const startedAt = '2026-12-19T06:00:00.000Z';
  const json = JSON.stringify({ pid: 4321, startedAt, exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', driver: 'C:\\x\\qqnt-driver.ps1' });
  const parsed = parseLockRecord(json);
  check('lock JSON keeps pid/startedAt', `${parsed?.pid}|${parsed?.startedAt}|${parsed?.legacy}`, `4321|${startedAt}|false`);
  check('legacy bare-pid lock is marked legacy', `${parseLockRecord('4321')?.pid}|${parseLockRecord('4321')?.legacy}`, '4321|true');
  check('empty / broken lock records are ignored', `${parseLockRecord('')}|${parseLockRecord('{"pid":0}')}|${parseLockRecord('garbage')}`, 'null|null|null');

  const started = '2026-12-19T06:00:00.000Z';
  const cmd = `powershell.exe -NoProfile -NoLogo -ExecutionPolicy Bypass -File "${driverPath}"`;
  const good = { pid: 4321, name: 'powershell.exe', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', commandLine: cmd, creationTime: started };
  const goodVerdict = validateProcessIdentity(good, { driverPath, startedAt: started });
  checkOk('verified driver process passes', goodVerdict.ok === true, goodVerdict.reason);
  const reused = validateProcessIdentity({ ...good, creationTime: '2026-12-19T06:05:00.000Z' }, { driverPath, startedAt: started });
  checkOk('same PID with different creation time is rejected', reused.ok === false && /创建时间/.test(reused.reason), reused.reason);
  const other = validateProcessIdentity({ ...good, name: 'notepad.exe' }, { driverPath, startedAt: started });
  checkOk('non-PowerShell process is rejected', other.ok === false && /PowerShell/.test(other.reason), other.reason);
  const wrongExe = validateProcessIdentity({ ...good, executablePath: 'C:\\Windows\\System32\\cmd.exe' }, { driverPath, startedAt: started });
  checkOk('non-PowerShell executable path is rejected', wrongExe.ok === false && /可执行文件/.test(wrongExe.reason), wrongExe.reason);
  const shell = validateProcessIdentity({ ...good, commandLine: `powershell.exe -NoProfile -Command "Get-Content ${driverPath}"` }, { driverPath, startedAt: started });
  checkOk('-Command shell that merely mentions the driver is rejected', shell.ok === false && /-Command/.test(shell.reason), shell.reason);
  const foreign = validateProcessIdentity({ ...good, commandLine: 'powershell.exe -NoProfile -File "C:\\other\\qqnt-driver.ps1"' }, { driverPath, startedAt: started });
  checkOk('a driver from another path is rejected', foreign.ok === false && /驱动路径/.test(foreign.reason), foreign.reason);
  const noTime = validateProcessIdentity({ ...good, creationTime: '' }, { driverPath, startedAt: started });
  checkOk('missing creation time is rejected', noTime.ok === false && /创建时间/.test(noTime.reason), noTime.reason);

  const killed = [];
  const lockClient = makeTransport().client;
  lockClient.inspectProcess = () => ({ ok: true, entry: { ...good, creationTime: '2026-12-19T06:05:00.000Z' } });
  lockClient.taskkill = (pid) => {
    killed.push(pid);
    return 0;
  };
  check('reused-PID lock does not call taskkill', lockClient.terminateDriver({ pid: 4321, startedAt: started, legacy: false }, 'test'), false);
  check('...and nothing was killed', killed.length, 0);
  lockClient.inspectProcess = () => {
    throw new Error('legacy lock must not be inspected');
  };
  check('legacy bare-PID lock does not call taskkill', lockClient.terminateDriver({ pid: 4321, startedAt: '', legacy: true }, 'test'), false);
  check('...and legacy lock leaves the process alone', killed.length, 0);
  lockClient.inspectProcess = () => ({ ok: true, entry: good });
  check('verified driver is terminated', lockClient.terminateDriver({ pid: 4321, startedAt: started, legacy: false }, 'test'), true);
  check('verified PID reached taskkill', killed.join(','), '4321');
}

/* ------------------------- 6. chat kind + title helpers (A19) ------------------------- */
{
  check('group/private are known kinds', `${isKnownChatKind('group')}|${isKnownChatKind('private')}`, 'true|true');
  check('unknown / empty kinds are not guessed as group', `${isKnownChatKind('unknown')}|${isKnownChatKind('')}|${isKnownChatKind('GROUP')}`, 'false|false|true');
  check('title with member count matches the stripped title', titlesMatch('示例群 (12)', '示例群'), true);
  check('different titles do not match', titlesMatch('群A', '群B'), false);
}

/* ------------------------- 7. send receipts: sent / uncertain / not_sent (A16) ------------------------- */
{
  const encoded = normalizeSendReceipt(
    {
      ok: true,
      delivery: 'sent',
      submitted: true,
      inputVerified: true,
      confirmed: false,
      encodeReplaced: true,
      original: '早上好呀～Ciallo 😀',
      expected: '早上好呀～Ciallo ?',
      typed: '早上好呀～Ciallo ?',
      target: '群A',
      chat: '群A',
      chatKind: 'group',
      code: 'not_confirmed',
      error: '已按下回车提交，但聊天记录里暂未看到这条消息（可能渲染慢）；请勿重复发送',
    },
    { text: '早上好呀～Ciallo 😀', target: '群A' },
  );
  check('GBK replacement still counts as sent', `${encoded.ok}|${encoded.delivery}|${encoded.encodeReplaced}`, 'true|sent|true');
  check('unconfirmed delivery is a separate flag', `${encoded.confirmed}|${encoded.retryable}`, 'false|false');
  checkOk('warnings explain both GBK replacement and missing confirmation', encoded.warnings.some((w) => /GBK/.test(w)) && encoded.warnings.some((w) => /暂时没看到|暂未看到/.test(w)), JSON.stringify(encoded.warnings));

  const uncertain = normalizeSendReceipt({ ok: true, delivery: 'uncertain', submitted: true, confirmed: null, error: '已提交但无法确认；请勿重复发送' });
  check('uncertain receipt stays ok=true and not retryable', `${uncertain.ok}|${uncertain.delivery}|${uncertain.retryable}`, 'true|uncertain|false');
  checkOk('uncertain receipt warns against resending', uncertain.warnings.some((w) => /请勿重复发送/.test(w)), JSON.stringify(uncertain.warnings));

  const refused = normalizeSendReceipt({ ok: false, delivery: 'not_sent', submitted: false, error: '未发送：QQ 输入框里有尚未发送的草稿', code: 'editor_has_draft', retryable: true });
  check('not_sent receipt is retryable', `${refused.ok}|${refused.delivery}|${refused.retryable}|${refused.code}`, 'false|not_sent|true|editor_has_draft');
  const draftCleared = normalizeSendReceipt({ ok: false, delivery: 'not_sent', submitted: false, draftCleared: true, code: 'mention_not_found', retryable: true });
  check('draft-cleared flag survives a pre-flight refusal', `${draftCleared.draftCleared}|${draftCleared.code}`, 'true|mention_not_found');

  const legacy = normalizeSendReceipt({ typed: '你好', cleared: 0, bytes: 4 }, { text: '你好', target: '群A' });
  check('legacy driver receipt still counts as sent', `${legacy.ok}|${legacy.delivery}|${legacy.legacy}`, 'true|sent|true');
  const legacyGbk = normalizeSendReceipt({ typed: '你好?', cleared: 0, bytes: 8 }, { text: '你好😀', target: '群A' });
  check('legacy GBK mismatch is uncertain, never "not sent"', `${legacyGbk.ok}|${legacyGbk.delivery}|${legacyGbk.retryable}`, 'true|uncertain|false');

  const timeout = classifySendFailure(new Error('驱动响应超时（send）'));
  check('send timeout is uncertain (may have pressed Enter)', `${timeout.delivery}|${timeout.retryable}`, 'uncertain|false');
  const noDriver = classifySendFailure(new Error('QQNT 驱动未运行'));
  check('driver-not-running is a proven pre-flight refusal', `${noDriver.delivery}|${noDriver.retryable}`, 'not_sent|true');
  const mismatched = classifySendFailure(Object.assign(new Error('当前打开的会话是「群B」，与目标「群A」不一致'), { code: 'target_mismatch' }));
  check('target mismatch is not retried as an uncertain send', `${mismatched.delivery}|${mismatched.retryable}`, 'not_sent|true');
}

/* ------------------------- 8. transport pre-flight + structured send result (A01/A16) ------------------------- */
{
  const { client, requests } = makeTransport();
  client.__respond = () => {
    throw new Error('request must not be sent when the cached chat does not match');
  };
  const out = await client.sendText('group', '群B', '给群B的话');
  check('cached window mismatch never reaches the driver', `${out.delivery}|${out.code}|${requests.length}`, 'not_sent|target_mismatch|0');
  checkOk('mismatch error names both chats', /群A/.test(out.error) && /群B/.test(out.error), out.error);
}
{
  const { client, requests } = makeTransport({ chat: { Title: '群A', Kind: 'unknown' } });
  const out = await client.sendText('group', '群A', '类型不明');
  check('unknown chat kind refuses before typing', `${out.delivery}|${out.code}|${requests.length}`, 'not_sent|chat_kind_unknown|0');
}
{
  const { client, requests } = makeTransport({ chat: { Title: '好友甲', Kind: 'private' } });
  const out = await client.sendText('group', '好友甲', '类型不符');
  check('group/private mismatch refuses before typing', `${out.delivery}|${out.code}|${requests.length}`, 'not_sent|chat_kind_mismatch|0');
}
{
  const { client, requests } = makeTransport({ chat: { Title: '群B', Kind: 'group' } });
  client.__respond = () => ({ ok: true, state: { window: true, chat: { Title: '群A', Kind: 'group' }, self: '测试号', hwnd: 100, pid: 200 } });
  await client.refreshState();
  check('refreshState asks the driver for the live state', `${requests.at(-1)?.cmd}|${client.state.chat?.Title}`, 'state|群A');
}
{
  const { client, requests } = makeTransport();
  client.__respond = () => ({
    ok: true,
    state: { window: true, chat: { Title: '群A', Kind: 'group' }, self: '测试号', hwnd: 100, pid: 200 },
    result: {
      ok: true,
      delivery: 'sent',
      submitted: true,
      inputVerified: true,
      confirmed: true,
      original: '你好😀',
      expected: '你好?',
      typed: '你好?',
      encodeReplaced: true,
      target: '群A',
      chat: '群A',
      chatKind: 'group',
      self: '测试号',
      code: '',
      error: '',
    },
  });
  const out = await client.sendText('group', '群A', '你好😀');
  const req = requests[0];
  check('send request carries target/chatType/self/hwnd/pid', `${req?.cmd}|${req?.extra?.target}|${req?.extra?.chatType}|${req?.extra?.self}|${req?.extra?.hwnd}|${req?.extra?.pid}`, 'send|群A|group|测试号|100|200');
  check('structured receipt: sent + verified + encoded', `${out.ok}|${out.delivery}|${out.confirmed}|${out.encodeReplaced}|${out.inputVerified}`, 'true|sent|true|true|true');
  checkOk('GBK replacement is reported as a warning, not a failure', out.warnings.some((w) => /GBK/.test(w)), JSON.stringify(out.warnings));
  check('send state is merged back', client.state.chat?.Title, '群A');
}
{
  const { client, requests } = makeTransport();
  client.__respond = () => ({
    ok: true,
    state: { window: true, chat: { Title: '群A', Kind: 'group' }, self: '测试号' },
    result: {
      ok: true,
      delivery: 'sent',
      submitted: true,
      inputVerified: true,
      confirmed: true,
      typed: '@洛炙羽 你好',
      expected: '@洛炙羽 你好',
      original: '@洛炙羽 你好',
      target: '群A',
      chat: '群A',
      chatKind: 'group',
      self: '测试号',
    },
  });
  const out = await client.sendText('group', '群A', '@洛炙羽 你好，看看这个');
  const parts = requests[0]?.extra?.parts;
  check('send request carries structured mention/text parts', JSON.stringify(parts), JSON.stringify([
    { kind: 'mention', name: '洛炙羽' },
    { kind: 'text', text: ' 你好，看看这个' },
  ]));
  check('mention send succeeds without pretending @ is plain text', `${out.ok}|${out.delivery}`, 'true|sent');
}
{
  const { client } = makeTransport();
  client.__respond = () => ({
    ok: true,
    state: { window: true, chat: { Title: '群A', Kind: 'group' } },
    result: { ok: false, delivery: 'not_sent', submitted: false, code: 'editor_has_draft', error: '未发送：QQ 输入框里有尚未发送的草稿', retryable: true },
  });
  const out = await client.sendText('group', '群A', '会被草稿挡');
  check('driver not_sent is surfaced, not thrown', `${out.ok}|${out.delivery}|${out.code}|${out.retryable}`, 'false|not_sent|editor_has_draft|true');
}
{
  const { client } = makeTransport();
  client.__respond = () => ({
    ok: true,
    state: { window: true, chat: { Title: '群A', Kind: 'group' } },
    result: { ok: true, delivery: 'uncertain', submitted: true, confirmed: null, code: 'context_changed_after_submit', error: '已按下回车，但发送后目标环境发生变化；请勿重复发送' },
  });
  const out = await client.sendText('group', '群A', '提交后窗口变了');
  check('driver uncertain is ok=true but warns against resending', `${out.ok}|${out.delivery}|${out.retryable}`, 'true|uncertain|false');
  checkOk('uncertain warning mentions not resending', out.warnings.some((w) => /请勿重复发送/.test(w)), JSON.stringify(out.warnings));
}
{
  const { client } = makeTransport();
  client.__respond = () => {
    throw new Error('驱动响应超时（send）');
  };
  const out = await client.sendText('group', '群A', '超时');
  check('send timeout becomes uncertain (never auto-retry)', `${out.ok}|${out.delivery}|${out.retryable}`, 'true|uncertain|false');
}
{
  const { client } = makeTransport();
  client.__respond = () => {
    throw new Error('QQNT 驱动未运行');
  };
  const out = await client.sendText('group', '群A', '驱动没运行');
  check('pre-flight transport failure is not_sent', `${out.ok}|${out.delivery}|${out.retryable}`, 'false|not_sent|true');
}
{
  const { client } = makeTransport();
  client.__respond = () => {
    client.linkEpoch += 1;
    return {
      ok: true,
      state: { window: true, chat: { Title: '群B', Kind: 'group' } },
      result: { ok: true, delivery: 'sent', submitted: true, confirmed: true, target: '群A' },
    };
  };
  const out = await client.sendText('group', '群A', '连接中途变了');
  check('link change during send → uncertain/link_changed', `${out.ok}|${out.delivery}|${out.code}`, 'true|uncertain|link_changed');
  check('stale result does not overwrite the current state', client.state.chat?.Title, '群A');
}
{
  const { client, requests } = makeTransport();
  client.__respond = () => {
    throw new Error('sendsticker must not run without a matching target');
  };
  const out = await client.sendSticker({ hash: 'abc123', title: '笑', target: '群B', chatType: 'group' });
  check('sticker target mismatch refuses before clicking', `${out.delivery}|${out.code}|${requests.length}`, 'not_sent|target_mismatch|0');
}
{
  const { client, requests } = makeTransport();
  client.__respond = () => ({
    ok: true,
    state: { window: true, chat: { Title: '群A', Kind: 'group' } },
    result: { ok: true, clicked: true, submitted: true, delivery: 'sent', title: '笑', hash: 'abc123', matchedBy: 'fp' },
  });
  const out = await client.sendSticker({ hash: 'abc123', title: '笑', target: '群A', chatType: 'group' });
  check('sticker request carries the chat binding', `${requests[0]?.cmd}|${requests[0]?.extra?.target}|${requests[0]?.extra?.chatType}`, 'sendsticker|群A|group');
  check('sticker click receipt is explicit', `${out.ok}|${out.clicked}|${out.submitted}|${out.delivery}`, 'true|true|true|sent');
}
{
  const { client, requests } = makeTransport();
  let error = null;
  try {
    await client.flushDraft({ target: '群B', chatType: 'group' });
  } catch (e) {
    error = e;
  }
  check('flush refuses a mismatched target', `${error?.code}|${requests.length}`, 'target_mismatch|0');
  let draftError = null;
  client.__respond = () => {
    throw Object.assign(new Error('未提交：输入框里除了表情草稿还有文字'), { code: 'editor_has_draft' });
  };
  try {
    await client.flushDraft({ target: '群A', chatType: 'group' });
  } catch (e) {
    draftError = e;
  }
  check('flush keeps the driver draft-protection error', draftError?.code, 'editor_has_draft');
}

/* --------------- 9. delayed UIA ops carry chat/row context (A20) --------------- */
{
  const { client } = makeTransport();
  const attempts = [];
  client.request = async (cmd, extra) => {
    attempts.push({ cmd, extra });
    if (cmd === 'imageat') return { ok: true, result: { rect: { x: 1, y: 2, w: 30, h: 40 }, y: extra.y, text: '[图片]' } };
    if (cmd === 'whois') return { ok: true, result: { ok: true, name: '甲', uin: '123', nickname: '甲', ms: 1 } };
    if (cmd === 'read') return { ok: true, result: {}, state: {}, chat: '群A', items: [], stable: true };
    throw new Error('stop-after-record');
  };
  const found = await client.locateImage({ y: 300, target: '群A', chatType: 'group' });
  check('imageat carries target/y', `${attempts.at(-1)?.cmd}|${attempts.at(-1)?.extra?.target}|${attempts.at(-1)?.extra?.chatType}|${attempts.at(-1)?.extra?.y}`, 'imageat|群A|group|300');
  check('imageat result still returned', found?.rect?.w, 30);
  await client.whois('甲', { y: 120, target: '群A', chatType: 'group' });
  check('whois carries target/y', `${attempts.at(-1)?.cmd}|${attempts.at(-1)?.extra?.target}|${attempts.at(-1)?.extra?.chatType}|${attempts.at(-1)?.extra?.y}`, 'whois|群A|group|120');
  await client.readTimeline({ limit: 10, target: '群A', chatType: 'group' });
  check('readTimeline carries the expected target', `${attempts.at(-1)?.cmd}|${attempts.at(-1)?.extra?.target}|${attempts.at(-1)?.extra?.chatType}`, 'read|群A|group');
  let shotError = null;
  try {
    await client.captureImage({ x: 1, y: 2, w: 30, h: 40 }, { y: 300, target: '群A', chatType: 'group' });
  } catch (e) {
    shotError = e;
  }
  const shot = attempts.find((item) => item.cmd === 'shot');
  check('shot carries rowY + target so the driver re-locates the picture', `${shot?.extra?.rowY}|${shot?.extra?.target}|${shot?.extra?.chatType}`, '300|群A|group');
  checkOk('capture only failed because the test stopped it', /stop-after-record/.test(shotError?.message ?? ''), shotError?.message);
}

/* --------------- 10. poll: stale epoch / unknown kind / unstable read (A19/A20) --------------- */
const makePoller = (chat) => {
  const events = [];
  const logs = [];
  const client = new QqntUiClient({
    store: { config: { qqnt: {} }, state: {}, saveState() {} },
    onEvent: (message) => events.push(message),
    log: (kind, text) => logs.push(`${kind}: ${text}`),
    driverPath,
  });
  client.proc = { pid: 1, killed: false, stdin: { write() {} } };
  client.state = client.normalizeState({ window: true, chat, self: '测试号', hwnd: 1, pid: 2 });
  client.currentChat = String(chat?.Title ?? '');
  let reply = { ok: true, stable: true, state: { window: true, chat, self: '测试号' }, items: [] };
  client.request = async () => reply;
  return { client, events, logs, reply: (value) => {
    reply = value;
  } };
};
const pollItem = (text, y) => ({ sender: '甲', self: false, text, kind: 'text', y, time: '10:00' });
{
  const p = makePoller({ Title: '群A', Kind: 'unknown' });
  const unknownState = { window: true, chat: { Title: '群A', Kind: 'unknown' }, self: '测试号' };
  p.reply({ ok: true, stable: true, state: unknownState, chat: { Title: '群A', Kind: 'unknown' }, items: [pollItem('第一条', 100)] });
  await p.client.poll();
  check('unknown kind dispatches nothing', p.events.length, 0);
  check('unknown kind warns once', p.logs.filter((line) => /无法确认当前会话/.test(line)).length, 1);
  check('unknown kind keeps following the chat title', p.client.currentChat, '群A');
  await p.client.poll();
  check('unknown kind does not repeat the warning', p.logs.filter((line) => /无法确认当前会话/.test(line)).length, 1);
  p.reply({ ok: true, stable: true, state: { window: true, chat: { Title: '群A', Kind: 'group' }, self: '测试号' }, chat: { Title: '群A', Kind: 'group' }, items: [pollItem('第一条', 100)] });
  await p.client.poll();
  check('when the kind becomes known again, the backlog becomes the baseline', `${p.events.length}|${p.client.primed}`, '0|true');
  p.reply({ ok: true, stable: true, state: { window: true, chat: { Title: '群A', Kind: 'group' }, self: '测试号' }, chat: { Title: '群A', Kind: 'group' }, items: [pollItem('第一条', 100), pollItem('第二条', 140)] });
  await p.client.poll();
  check('new message after recovery is dispatched to the right chat', `${p.events.length}|${p.events[0]?.chatKey}|${p.events[0]?.text}`, '1|g:群A|第二条');
}
{
  const p = makePoller({ Title: '群A', Kind: 'group' });
  p.client.primed = true;
  p.client.prevTail = ['甲|0|第一条'];
  p.reply({ ok: true, stable: false, state: { window: true, chat: { Title: '群B', Kind: 'group' }, self: '测试号' }, chat: { Title: '群B', Kind: 'group' }, items: [pollItem('群A的消息', 100)] });
  await p.client.poll();
  check('unstable read drops the rows and follows the new chat', `${p.events.length}|${p.client.currentChat}`, '0|群B');
  checkOk('unstable read is logged', p.logs.some((line) => /本次结果已丢弃/.test(line)), p.logs.slice(-3).join(' | '));
  p.reply({ ok: true, stable: true, state: { window: true, chat: { Title: '群B', Kind: 'group' }, self: '测试号' }, chat: { Title: '群B', Kind: 'group' }, items: [pollItem('B1', 100)] });
  await p.client.poll();
  check('first stable read of the new chat becomes its baseline', p.events.length, 0);
  p.reply({ ok: true, stable: true, state: { window: true, chat: { Title: '群B', Kind: 'group' }, self: '测试号' }, chat: { Title: '群B', Kind: 'group' }, items: [pollItem('B1', 100), pollItem('B2', 140)] });
  await p.client.poll();
  check('later messages of the new chat are dispatched with its key', `${p.events.length}|${p.events[0]?.chatKey}|${p.events[0]?.text}`, '1|g:群B|B2');
}
{
  const p = makePoller({ Title: '群A', Kind: 'group' });
  p.client.primed = true;
  p.client.prevTail = ['甲|0|旧消息'];
  p.client.request = async () => {
    p.client.linkEpoch += 1;
    return { ok: true, stable: true, state: { window: true, chat: { Title: '群A', Kind: 'group' }, self: '测试号' }, chat: { Title: '群A', Kind: 'group' }, items: [pollItem('旧消息', 100), pollItem('新消息', 140)] };
  };
  await p.client.poll();
  check('read that finishes after a link change is dropped', p.events.length, 0);
  check('stale poll leaves the previous baseline untouched', JSON.stringify(p.client.prevTail), JSON.stringify(['甲|0|旧消息']));
}

/* ------------------------- 11. driver source checks (A01/A15/A16/A19/A05/BOM) ------------------------- */
{
  const raw = fs.readFileSync(new URL('../resources/qqnt-driver.ps1', import.meta.url));
  check('driver keeps UTF-8 BOM for Windows PowerShell', raw.subarray(0, 3).toString('hex'), 'efbbbf');
  const text = raw.toString('utf8');
  check('driver reports unknown chat kind instead of guessing group', /else \{ \$kind = 'unknown' \}/.test(text), true);
  check('send handler passes the request guard to Invoke-SendText', /Invoke-SendText \$ctx \(\[string\]\$req\.text\) \$req/.test(text), true);
  check('send verifies the live chat before typing', /function Test-SendContext/.test(text) && /function Invoke-SendText/.test(text) && /\$guard = Test-SendContext \$ctx \$req \$true/.test(text), true);
  check('driver has no unprotected Backspace clearing of a draft', !/staleLen/.test(text) && !/\(\$staleLen \+ 3\)/.test(text), true);
  check('driver clears a stale draft before typing instead of refusing it', /if \(\$draftNorm\.Length -gt 0\) \{/.test(text) && /Clear-EditorDraft \$root \$render/.test(text) && /\$outcome\.draftCleared = \$true/.test(text) && /code = 'draft_clear_failed'/.test(text), true);
  check('driver selects a QQ @ candidate by exact visible name and verifies the chip', /function Select-AtMentionCandidate/.test(text) && /Get-EditorMentionNames \$root/.test(text) && /code = 'mention_unverified'/.test(text), true);
  const mentionSelect = text.slice(text.indexOf('function Select-AtMentionCandidate'), text.indexOf('function Invoke-SendText'));
  check('driver selects @ candidates with Down/Enter without a window-message click', mentionSelect.includes('Send-Vk $render 0x28 1') && mentionSelect.includes('Send-Vk $render 0x0D 1') && !mentionSelect.includes('Invoke-Click $ctx.Handle $hit.node'), true);
  check('driver uses WM_ACTIVATE for background typing and hands temporary focus back', text.includes('if ([QqD.Native]::GetForegroundWindow() -ne $ctx.Handle) {') && text.includes('SendMessage($ctx.Handle, 0x0006, [System.IntPtr]1, [System.IntPtr]::Zero)') && text.includes('SendMessage($ctx.Handle, 0x0006, [System.IntPtr]0, [System.IntPtr]::Zero)') && /\$activatedInBackground = \$true/.test(text), true);
  check('driver only removes text it can prove it inserted', /function Remove-InsertedText/.test(text) && /Normalize-ChatText \$raw\) -ne \$expected/.test(text), true);
  check('driver verifies the round-tripped GBK text, not the raw string', /function ConvertTo-GbkRoundTrip/.test(text) && /\$roundTrip = ConvertTo-GbkRoundTrip \$body/.test(text) && /\$encodeReplaced/.test(text) && /\$inputVerified/.test(text), true);
  check('driver uses the same GBK round-trip for structured text and the expected read-back', /function ConvertTo-GbkRoundTrip/.test(text) && /\$roundTrip = ConvertTo-GbkRoundTrip \$body/.test(text) && /\$chunk = ConvertTo-GbkRoundTrip \(\[string\]\$part\.text\)/.test(text) && /\$expectedBuilder\.Append\(\$chunk\)/.test(text), true);
  check('driver never presses Enter on unverified input', /if \(-not \$inputVerified\) \{/.test(text) && /code = 'input_unverified'/.test(text), true);
  check('driver re-checks target immediately before Enter', /\$guard3 = Test-SendContext \$ctx \$req \$true/.test(text) && /code = 'editor_changed'/.test(text), true);
  check('driver reports committed-but-unconfirmed and checks the timeline', /function Confirm-SentInTimeline/.test(text) && /code = 'not_confirmed'/.test(text), true);
  check('driver sends structured triple-state delivery', /delivery       = 'not_sent'/.test(text) && /delivery = 'uncertain'/.test(text) && /delivery = 'sent'/.test(text), true);
  check('driver writes a verifiable lock record (pid+startedAt+driver)', /startedAt = \$script:DriverStartedAt/.test(text) && /driver    = \$script:DriverPath/.test(text), true);
  check('driver removes its own lock on exit', /function Remove-OwnLock/.test(text) && /finally \{[\s\S]{0,80}Remove-OwnLock/.test(text), true);
  check('driver verifies a live lock owner is a real driver before yielding', /function Test-ProcessIsLockOwner/.test(text) && /if \(-not \(Test-ProcessIsLockOwner \$rec\)\) \{ return \$true \}/.test(text), true);
  check('driver no longer writes a bare PID into the lock file', !text.includes('[System.IO.File]::WriteAllText($script:LockFile, [string]$PID)'), true);
  const blockOf = (name) => {
    const start = text.indexOf(`'${name}' {`);
    if (start < 0) return '';
    const rest = text.slice(start + 1);
    const next = rest.search(/\n            '[a-z]+' \{/);
    return next > 0 ? text.slice(start, start + 1 + next) : text.slice(start);
  };
  const guardChecks = {
    whois: /\$guardReq = \$req/.test(blockOf('whois')) && /Invoke-Whois[^\n]*\$guardReq/.test(blockOf('whois')),
    imageat: /Test-SendContext/.test(blockOf('imageat')) && /Invoke-LocateImage \$ctx \$targetY \$waitMs \$guardReq/.test(blockOf('imageat')),
    shot: /Test-SendContext/.test(blockOf('shot')) && /Invoke-LocateImage \$ctx \$rowY 1200 \$guardReq/.test(blockOf('shot')),
    collectsticker: /Test-SendContext/.test(blockOf('collectsticker')) && /Invoke-LocateImage \$ctx \$rowY 3000 \$guardReq/.test(blockOf('collectsticker')),
    ctxmenu: /Test-SendContext/.test(blockOf('ctxmenu')) && /Invoke-LocateImage \$ctx \$rowY 2500 \$guardReq/.test(blockOf('ctxmenu')),
    flush: /Test-SendContext \$ctx \$req \$true/.test(blockOf('flush')) && /editor_has_draft/.test(blockOf('flush')),
    sendsticker: /Invoke-SendSticker \$ctx \$hash \$title \$index \$dhash \$fp 14 60 \$req/.test(blockOf('sendsticker')),
    read: /Test-SendContext \$ctx \$req \$false/.test(blockOf('read')) && /stable = \$false/.test(blockOf('read')),
    // Debug-only commands that can still press Enter / invoke a menu item are guarded too.
    vk: /Test-SendContext \$ctx \$req \$true/.test(blockOf('vk')),
    keys: /Test-SendContext \$ctx \$req \$true/.test(blockOf('keys')),
    invokeitem: /Test-SendContext \$ctx \$req \$true/.test(blockOf('invokeitem')),
    clickitem: /Test-SendContext \$ctx \$req \$true/.test(blockOf('clickitem')),
  };
  const missingGuards = Object.entries(guardChecks).filter(([, ok]) => !ok).map(([name]) => name);
  check('delayed UIA commands carry the guard (whois/imageat/shot/collectsticker/ctxmenu/flush/sendsticker/read)', missingGuards.join(',') || 'all', 'all');
  check('read returns stable=false instead of mixing chats', /stable = \$false/.test(text) && /code = 'context_changed'/.test(text), true);
  check('shot re-locates the picture row before cropping', /Invoke-LocateImage \$ctx \$rowY 1200 \$guardReq/.test(text), true);
  check('whois verifies the opened card belongs to the requested name', /if \(\$info\.nickname -and -not \(Test-SameDisplayName \$info\.nickname \$name\)\)/.test(text), true);
  check('node no longer does the post-Enter raw-text check', !fs.readFileSync(new URL('../lib/qqnt.js', import.meta.url), 'utf8').includes('输入框内容与预期不一致'), true);

  if (process.platform === 'win32') {
    const parseScript = '$e=$env:DSH_FB_DRIVER;$t=$null;$er=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($e,[ref]$t,[ref]$er);Write-Output ([string]$er.Count)';
    const parsed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parseScript], {
      windowsHide: true,
      timeout: 20_000,
      encoding: 'utf8',
      env: { ...process.env, DSH_FB_DRIVER: driverPath },
    });
    check('driver parses with Windows PowerShell 5.1', String(parsed.stdout ?? '').trim(), '0');
  } else {
    console.log('SKIP driver PowerShell parse (not Windows)');
  }
}

/* ------------------------- 12. R02: only the identity-matched owner removes its lock ------------------------- */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-lock-owner-'));
  try {
    const file = path.join(dir, 'lock.json');
    const record = {
      pid: 4321,
      startedAt: '2026-12-23T17:00:00.000Z',
      exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      driver: 'C:\\x\\qqnt-driver.ps1',
    };
    fs.writeFileSync(file, JSON.stringify(record));
    const client = makeClient();
    checkOk('lock cleanup refuses a record without startedAt', client.clearLockIfOwned(4321, { ...record, startedAt: '' }, file) === false && fs.existsSync(file));
    checkOk('lock cleanup refuses a different process start time', client.clearLockIfOwned(4321, { ...record, startedAt: '2026-12-23T17:00:01.000Z' }, file) === false && fs.existsSync(file));
    checkOk('lock cleanup refuses a different driver path', client.clearLockIfOwned(4321, { ...record, driver: 'C:\\x\\other.ps1' }, file) === false && fs.existsSync(file));
    checkOk('lock cleanup removes the record only for the exact owner identity', client.clearLockIfOwned(4321, record, file) === true && fs.existsSync(file) === false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
