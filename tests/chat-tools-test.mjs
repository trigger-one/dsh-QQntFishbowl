/**
 * 长回合三件工具（qq_say / qq_wait_for_messages / qq_sleep）的行为回归。
 * Run: & $node chat-tools-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { FIXED_RULES } from '../lib/session.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  config.talk.observeMs = 10;
  config.talk.preSleepWaitMs = 30_000; // 群静默后的兜底沉睡时长（不再是等待工具的门槛）
  const entries = [];
  const store = {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
    addLog(kind, text, extra = {}) {
      entries.push({ seq: entries.length + 1, kind, text, ...extra });
      return entries[entries.length - 1];
    },
    bumpStat(name) {
      this.state.stats[name] = (this.state.stats[name] ?? 0) + 1;
    },
    touchChat(key, patch) {
      this.state.chats[key] = { ...(this.state.chats[key] ?? {}), ...patch };
    },
    recordUsage() {},
    saveState() {},
    appendChatLog() {
      return '';
    },
    entries,
  };
  return store;
}

function makeEngine(store) {
  const sent = [];
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (...args) => store.addLog(...args),
  });
  engine.attachClient({
    status: () => ({ connected: true, chat: '测试群', chatKind: 'group' }),
    sendText: async (chatType, target, text) => {
      sent.push({ chatType, target, text });
      return { ok: true };
    },
  });
  return { engine, sent };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const CHAT = 'g:测试群';
// 等待工具内部的定时器都 unref 了（真实运行时靠别的句柄撑着），
// 测试里得自己留一个 keepalive，否则事件循环一空就「unsettled await」。
const keepalive = setInterval(() => {}, 1_000);
const inbound = (text, seq) => ({
  chatKey: CHAT,
  chatType: 'group',
  target: '测试群',
  groupId: '测试群',
  userId: '10001',
  nickname: '好友甲',
  atSelf: true,
  text,
  seq,
  receivedAt: Date.now(),
});

// 1) 唤醒包带规则
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  chat.lastWakeReason = '被 @ 了';
  chat.messages.push({ nickname: '好友甲', uin: '100000002', text: '在吗', fromSelf: false });
  const packet = engine.wakePacket(CHAT, inbound('在吗', 1));
  check('固定规则包含发言与退场', FIXED_RULES.includes('qq_say') && FIXED_RULES.includes('qq_sleep') && FIXED_RULES.includes('qq_wait_for_messages'));
  check('唤醒包不再重复固定规则', !packet.includes('【规则（重要）】'));
  check('唤醒包含为什么醒', packet.includes('被 @ 了'));
  check('唤醒包含在场/最近', packet.includes('【群里最近几条】') && packet.includes('好友甲'));
}

// 2) qq_say 一次多条 + 间隔
{
  const store = makeStore();
  const { engine, sent } = makeEngine(store);
  const result = await engine.sayInTurn({ messages: ['第一句', '第二句', '第三句'], gapMs: 5 }, CHAT);
  check('qq_say 三条都发出', result.ok && sent.length === 3, JSON.stringify(result));
  check('qq_say 内容顺序正确', sent.map((x) => x.text).join('|') === '第一句|第二句|第三句');
  const chat = engine.chatState(CHAT);
  check('qq_say 记账到轮次', chat.episodeOpen === true && chat.episodeReplies === 3, `open=${chat.episodeOpen} replies=${chat.episodeReplies}`);
  check('qq_say 后进参与态', chat.phase === 'engage' && chat.rounds === 1, `${chat.phase} ${chat.rounds}`);
}

// 3) 等待工具的结构 + 已读游标
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  chat.seq = 2;
  engine.chatState(CHAT).lastMessageAt = Date.now() - 5_000;
  const waiting = engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_500, quietMs: 10 }, CHAT);
  await wait(30);
  engine.noteInbound(CHAT, { seq: 2, name: '好友甲', uin: '100000002', text: '在呢', at: Date.now(), kind: 'text' });
  const result = await waiting;
  check('等待返回 arrived', result.ok && result.arrived === true, JSON.stringify(result).slice(0, 200));
  check('等待返回 newMessages', result.newMessages.length === 1 && result.newMessages[0].text === '在呢');
  check('等待推进已读游标', result.readThroughSeq === 2 && result.unreadCount === 0, `read=${result.readThroughSeq} unread=${result.unreadCount}`);
  check('等待报告是否说完', typeof result.speakerLikelyDone === 'boolean' && typeof result.lastMessageUnfinished === 'boolean');
}

// 4) 没观察就退场 → 拒绝
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const refused = await engine.sleepInTurn({ reason: '想睡' }, CHAT);
  check('没观察不让退场', refused.ok === false && refused.needObserve === true, JSON.stringify(refused));
  check('拒绝文案说明要先观察', String(refused.error).includes('qq_wait_for_messages'));
}

// 5) 空超时 → 允许退场，并写已读游标
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  chat.seq = 5;
  chat.lastMessageAt = Date.now() - 60_000;
  const observed = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_200, quietMs: 10 }, CHAT);
  check('空超时直接给出退场许可，且不算一次不接话', observed.sleepReady === true && observed.observationCount === 0, JSON.stringify(observed).slice(0, 180));
  const slept = await engine.sleepInTurn({ reason: '对方说晚安了' }, CHAT);
  check('允许退场', slept.ok === true && slept.sleeping === true, JSON.stringify(slept));
  check('退场写入已读游标', slept.readThroughSeq === 5, String(slept.readThroughSeq));
  check('退场后进入沉睡', chat.phase === 'sleep');
}

// 6) 观察期间有人说话 → 记一次不接话观望，但只一次还不放行
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  chat.seq = 1;
  chat.lastMessageAt = Date.now() - 60_000;
  const waiting = engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_500, quietMs: 10 }, CHAT);
  await wait(30);
  engine.noteInbound(CHAT, { seq: 1, name: '好友甲', uin: '1', text: '别睡', at: Date.now(), kind: 'text' });
  const result = await waiting;
  check('收到消息但还没够次数：sleepReady=false、已观望1次', result.sleepReady === false && result.observationCount === 1 && result.observationLimit === 3, JSON.stringify(result).slice(0, 180));
  const refused = await engine.sleepInTurn({}, CHAT);
  check('此时退场仍被拒', refused.ok === false);
}

// 7) 同一次长回合里累计三次不接话 → 允许退场
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  let last = null;
  for (let i = 1; i <= 3; i += 1) {
    const waiting = engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_500, quietMs: 10 }, CHAT);
    await wait(20);
    chat.seq = i;
    engine.noteInbound(CHAT, { seq: i, name: '好友甲', uin: '1', text: `第 ${i} 条`, at: Date.now(), kind: 'text' });
    last = await waiting;
    if (i < 3) check(`第 ${i} 次观望还不放行`, last.sleepReady === false && last.observationCount === i, JSON.stringify(last).slice(0, 180));
  }
  check('累计三次观望后 sleepReady=true', last.sleepReady === true && last.observationCount === 3 && last.observationLimit === 3, JSON.stringify(last).slice(0, 180));
  const slept = await engine.sleepInTurn({ reason: '观察三次都不接' }, CHAT);
  check('达门槛后可以正常退场', slept.ok === true && slept.sleeping === true && chat.phase === 'sleep', JSON.stringify(slept));
}

// 8) 成功发言会清零观望，并收回之前的退场许可
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  for (let i = 1; i <= 2; i += 1) {
    const waiting = engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_500, quietMs: 10 }, CHAT);
    await wait(20);
    chat.seq = i;
    engine.noteInbound(CHAT, { seq: i, name: '好友甲', uin: '1', text: `第 ${i} 条`, at: Date.now(), kind: 'text' });
    await waiting;
  }
  check('发言前已累计两次', engine.liveState(CHAT).observations === 2);
  const said = await engine.sayInTurn({ messages: ['我接一句'] }, CHAT);
  check('测试发言成功', said.ok === true, JSON.stringify(said).slice(0, 200));
  check('成功发言清零观望并撤回许可', engine.liveState(CHAT).observations === 0 && engine.liveState(CHAT).quietAtSeq === -1 && engine.sleepGate(CHAT, engine.liveState(CHAT), chat).ready === false);
}

// 9) 空等得到的退场许可会被新消息收回；判断不接必须继续等待
{
  const store = makeStore();
  const { engine } = makeEngine(store);
  const chat = engine.chatState(CHAT);
  chat.seq = 1;
  chat.lastMessageAt = Date.now() - 60_000;
  const empty = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_000, quietMs: 10 }, CHAT);
  check('空等结束时有退场许可', empty.sleepReady === true && empty.timedOut === true, JSON.stringify(empty).slice(0, 180));
  chat.seq = 2;
  engine.noteInbound(CHAT, { seq: 2, name: '好友甲', uin: '1', text: '还有一句', at: Date.now(), kind: 'text' });
  const refused = await engine.sleepInTurn({}, CHAT);
  check('新消息让旧的空等许可失效', refused.ok === false && refused.needObserve === true && refused.sleepReady === false, JSON.stringify(refused).slice(0, 200));
  const waiting = engine.waitInTurn({ purpose: 'messages', timeoutMs: 1_500, quietMs: 10 }, CHAT);
  await wait(20);
  chat.seq = 3;
  engine.noteInbound(CHAT, { seq: 3, name: '好友甲', uin: '1', text: '你接不接', at: Date.now(), kind: 'text' });
  const noticed = await waiting;
  check('继续等待后只从第1次不接话重新计数', noticed.observationCount === 1 && noticed.sleepReady === false, JSON.stringify(noticed).slice(0, 180));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
clearInterval(keepalive);
process.exit(failed === 0 ? 0 : 1);
