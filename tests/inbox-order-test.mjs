/**
 * 轮次进行中的收件箱顺序：图片识别是异步的，但日志和交给模型的 newMessages 必须按入站 seq 排序。
 * 复现：后到的图先识别完 → 旧代码日志倒序、收件箱倒序，且最后一条的新消息被当成终点。
 * Run: & $node inbox-order-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 等待工具内部的定时器都 unref，测试进程要自己保活。
const keepalive = setInterval(() => {}, 1000);
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const KEY = 'g:收件箱顺序群';
const entries = [];
const store = {
  config: defaultConfig(),
  state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
  get logSeq() {
    return entries.length;
  },
  addLog(kind, text, extra = {}) {
    entries.push({ seq: entries.length + 1, kind, text, ...extra });
    return entries[entries.length - 1];
  },
  bumpStat() {},
  touchChat() {},
  recordUsage() {},
  saveState() {},
  appendChatLog() {
    return '';
  },
};
store.config.enabled = true;
store.config.access.allowAll = true;
store.config.qqnt.testChat = '';
store.config.talk.observeMs = 20;
store.config.talk.onMentionObserveMs = 5;

const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: (...args) => store.addLog(...args),
});
engine.identifySerially = async (msg) => ({ name: msg.nickname, uin: '100001', renamedFrom: '', fresh: false });
engine.describeImages = async () => '一张测试图';
const delays = { '看慢图的甲': 80, '看快图的乙': 5, '看中图的丙': 20 };
const finished = [];
engine.inboundImageNote = async (msg) => {
  await wait(delays[msg.nickname] ?? 0);
  finished.push(msg.nickname);
  return `${msg.nickname}的画面描述`;
};
engine.inboundQuoteImageNote = async () => '';
engine.busy.add(KEY);

const message = (nickname, id, text) => ({
  chatKey: KEY,
  chatType: 'group',
  target: '收件箱顺序群',
  groupId: '收件箱顺序群',
  userId: `user-${id}`,
  nickname,
  messageId: id,
  text,
  kind: 'image',
  rect: { x: 10, y: 10, w: 50, h: 50 },
  atSelf: false,
  receivedAt: Date.now(),
});

// 三条消息几乎同时到达：甲最早到但看图最慢，乙最快，丙居中。
const results = await Promise.all([
  engine.handleMessage(message('看慢图的甲', 'msg-1', '甲的第一张图')),
  engine.handleMessage(message('看快图的乙', 'msg-2', '乙的第二张图')),
  engine.handleMessage(message('看中图的丙', 'msg-3', '丙的第三张图')),
]);
check('三条消息都在轮次中排队', results.every((r) => r.inbox === true), JSON.stringify(results));
check('异步识别完成顺序确实乱序（测试前提）', finished.join(',') === '看快图的乙,看中图的丙,看慢图的甲', finished.join(','));

const inbox = engine.inbox.get(KEY) ?? [];
check('收件箱 seq 按入站顺序排列', inbox.map((m) => m.seq).join(',') === '1,2,3', JSON.stringify(inbox.map((m) => ({ seq: m.seq, name: m.name, text: m.text }))));
check('收件箱正文顺序正确', inbox.map((m) => m.name).join(',') === '看慢图的甲,看快图的乙,看中图的丙', inbox.map((m) => m.name).join(','));
const msgLogs = entries.filter((e) => e.kind === 'msg');
check('日志「收」顺序与入站消息顺序一致', msgLogs.length === 3 && msgLogs.every((e, i) => e.text.includes(['甲的','乙的','丙的'][i])), msgLogs.map((e) => e.text).join(' | '));
check('日志保留「轮次进行中，只进收件箱」标记', msgLogs.every((e) => e.text.includes('轮次进行中，只进收件箱') && e.inbox === true), JSON.stringify(msgLogs.map((e) => e.extra)));
check('图片消息的日志 image 标记未丢失', msgLogs.every((e) => e.image === true), JSON.stringify(msgLogs.map((e) => e.image)));

// 模型此时调用 qq_wait_for_messages（waitInTurn），必须拿到按 seq 排序的消息，且已读游标以最大 seq 为准。
const waited = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_200, quietMs: 1, minNew: 3 }, KEY);
check('qq_wait_for_messages 返回三条', waited.newMessages?.length === 3, JSON.stringify(waited.newMessages));
check('newMessages seq 是 1,2,3', waited.newMessages.map((m) => m.seq).join(',') === '1,2,3', JSON.stringify(waited.newMessages.map((m) => m.seq)));
check('newMessages 正文带各自画面描述且顺序正确', waited.newMessages.every((m, i) => m.text.includes(['甲的画面描述','乙的画面描述','丙的画面描述'][i])), waited.newMessages.map((m) => m.text).join(' | '));
check('readThroughSeq 取最大 seq=3', waited.readThroughSeq === 3 && waited.unreadCount === 0, JSON.stringify({ read: waited.readThroughSeq, unread: waited.unreadCount }));

// 直接乱序 noteInbound（模型侧/测试注入）也只按 seq 返回；无 seq 的旧手工条目排在后面稳定保留。
engine.noteInbound(KEY, { seq: 5, name: '甲', text: '五' });
engine.noteInbound(KEY, { seq: 4, name: '乙', text: '四' });
engine.noteInbound(KEY, { name: '无序号', text: '未知' });
const sorted = engine.takeInbox(KEY);
check('乱序 noteInbound 后 takeInbox 仍按 seq 升序', sorted.slice(0, 2).map((m) => m.seq).join(',') === '4,5' && sorted[2]?.name === '无序号', JSON.stringify(sorted.map((m) => m.seq ?? m.name)));

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
clearInterval(keepalive);
process.exit(failed ? 1 : 0);
