/**
 * 参与模型（唤醒 → 观望 → 轮次 → 沉睡）的行为回归。
 * Run: & $node talk-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore(overrides = {}) {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  config.talk.wakeProbability = 0;
  config.talk.observeMs = 20;
  config.talk.onMentionObserveMs = 5;
  Object.assign(config.talk, overrides.talk ?? {});
  const entries = [];
  const store = {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
    get logSeq() {
      return entries.length;
    },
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
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (...args) => store.addLog(...args),
  });
  return engine;
}

/**
 * 假会话：一次长回合里唯一的发言出口是 qq_say → engine.sayInTurn()。
 * 旧版测试靠覆写 engine.reply 伪造「说话」，兜底直发删掉之后那条路已经不存在，
 * 这里改成「假会话 + 直接把发言记账」，只验证参与模型的状态机（唤醒/观望/轮次/沉睡）。
 */
function attachSpeaker(engine, { speak = true, onSay = () => {} } = {}) {
  engine.resolveModel = () => ({ provider: 'test', model: 'test' });
  engine.getSessionChat = () => ({
    ask: async (chatKey) => {
      if (!speak) return { ok: true, text: '' };
      const chat = engine.chatState(chatKey);
      chat.lastReplyAt = Date.now();
      chat.rounds = Math.min((chat.rounds ?? 0) + 1, engine.config.talk.maxRounds);
      chat.phase = 'engage';
      chat.engageUntil = Date.now() + engine.config.talk.engageWindowMs;
      engine.liveState(chatKey).said += 1;
      onSay('在呢');
      return { ok: true, text: '' };
    },
    withInitiator: async (fn) => fn(),
  });
}

const base = {
  chatKey: 'g:测试群',
  chatType: 'group',
  target: '测试群',
  groupId: '测试群',
  userId: '10001',
  nickname: '好友甲',
  atSelf: false,
  replyId: '',
  receivedAt: Date.now(),
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

// 1) 没被叫到、概率 0 → 沉睡/观望，不排队
{
  const store = makeStore();
  const engine = makeEngine(store);
  let replied = 0;
  attachSpeaker(engine, { speak: false });
  const decision = await engine.handleMessage({ ...base, text: '今天好热啊' });
  check('没被叫到不唤醒', decision.reply === false, JSON.stringify(decision));
  await wait(60);
  check('没被叫到不生成回复', replied === 0, `replied=${replied}`);
  engine.dispose();
}

// 2) 关键词唤醒 → 停顿后判断一次
{
  const store = makeStore();
  const engine = makeEngine(store);
  let replied = 0;
  attachSpeaker(engine, { onSay: () => { replied += 1; } });
  const decision = await engine.handleMessage({ ...base, text: '鱼鱼在不在' });
  check('关键词唤醒', decision.reply === true && decision.queued === true, JSON.stringify(decision));
  check('唤醒后先不进轮次', engine.chatState('g:测试群').phase === 'observe', engine.chatState('g:测试群').phase);
  await wait(60);
  const chat = engine.chatState('g:测试群');
  check('停顿后判断并出声一次', replied === 1, `replied=${replied}`);
  check('出声后进入轮次', chat.phase === 'engage' && chat.rounds === 1, `phase=${chat.phase} rounds=${chat.rounds}`);
  engine.dispose();
}

// 3) 一串消息只判断一次（停顿被重置）
{
  const store = makeStore();
  const engine = makeEngine(store);
  let replied = 0;
  attachSpeaker(engine, { onSay: () => { replied += 1; } });
  await engine.handleMessage({ ...base, text: '鱼鱼' });
  await engine.handleMessage({ ...base, text: '鱼鱼你说话' });
  await engine.handleMessage({ ...base, text: '鱼鱼？' });
  await wait(60);
  check('三条连发只判断一次', replied === 1, `replied=${replied}`);
  engine.dispose();
}

// 4) 轮次窗口内直接续上，不用重新唤醒
{
  const store = makeStore();
  const engine = makeEngine(store);
  attachSpeaker(engine);
  await engine.handleMessage({ ...base, text: '鱼鱼' });
  await wait(60);
  const decision = await engine.handleMessage({ ...base, text: '那你说说今天干啥了' });
  check('轮次内直接续上', decision.reply === true && /接上一轮/.test(decision.reason), JSON.stringify(decision));
  engine.dispose();
}

// 5) 会话（回合开着）期间的消息不参与唤醒，只进收件箱
{
  const store = makeStore({ talk: { maxRounds: 3 } });
  const engine = makeEngine(store);
  let replied = 0;
  attachSpeaker(engine, { onSay: () => { replied += 1; } });
  await engine.handleMessage({ ...base, text: '鱼鱼' });
  await wait(60);
  const chat = engine.chatState('g:测试群');
  check('第一轮出声后进入会话', chat.phase === 'engage', `phase=${chat.phase}`);
  engine.busy.add('g:测试群');
  const decision = await engine.handleMessage({ ...base, text: '鱼鱼你继续说' });
  engine.busy.delete('g:测试群');
  check('会话中不再唤醒', decision.inbox === true && decision.reply === false, JSON.stringify(decision));
  check('会话中不再出声', replied === 1, `replied=${replied}`);
  check('会话中消息进收件箱', engine.takeInbox('g:测试群').length >= 1);
  engine.dispose();
}

// 6) 没接话不再按连续次数自动罚睡；是否退场由模型判断后调用 qq_sleep
{
  const store = makeStore({ talk: { noActionLimit: 1 } });
  const engine = makeEngine(store);
  attachSpeaker(engine, { speak: false });
  await engine.handleMessage({ ...base, text: '鱼鱼' });
  await wait(60);
  const chat = engine.chatState('g:测试群');
  check('没接话、没调 qq_sleep 就留在观望，不自动罚睡', chat.phase === 'observe', `phase=${chat.phase}`);
  check('旧的连续没接话计数不再累加', (chat.noAction ?? 0) === 0, String(chat.noAction));
  engine.dispose();
}

// 6b) 模型在长回合里攒够观望并主动 qq_sleep，即使没发言也不能被 engage 改回观望
{
  const store = makeStore();
  const engine = makeEngine(store);
  let sleepResult = null;
  engine.resolveModel = () => ({ provider: 'test', model: 'test' });
  engine.getSessionChat = () => ({
    ask: async (chatKey) => {
      sleepResult = await engine.sleepInTurn({ reason: '对方说了晚安' }, chatKey);
      return { ok: true, text: '' };
    },
    withInitiator: async (fn) => fn(),
  });
  await engine.handleMessage({ ...base, text: '鱼鱼晚安', receivedAt: Date.now() });
  await wait(70);
  const chat = engine.chatState('g:测试群');
  const live = engine.liveState('g:测试群');
  check('模型主动 qq_sleep 成功', sleepResult?.ok === true && sleepResult?.sleeping === true, JSON.stringify(sleepResult));
  check('没发言、已主动退场后保持 sleep（engage 不覆盖）', chat.phase === 'sleep' && live.slept === true, `phase=${chat.phase} slept=${live.slept}`);
  engine.dispose();
}

// 7) 沉睡前观察：群里 5 分钟没消息
{
  const store = makeStore({ talk: { preSleepWaitMs: 300000 } });
  const engine = makeEngine(store);
  attachSpeaker(engine, { speak: false });
  await engine.handleMessage({ ...base, text: '鱼鱼' });
  const chat = engine.chatState('g:测试群');
  chat.phase = 'observe';
  chat.lastMessageAt = Date.now() - 301000;
  engine.tickChats();
  check('安静够久进入沉睡', chat.phase === 'sleep', `phase=${chat.phase}`);
  engine.dispose();
}

// 8) 沉睡中只有被叫到才醒
{
  const store = makeStore();
  const engine = makeEngine(store);
  attachSpeaker(engine, { speak: false });
  const chat = engine.chatState('g:测试群');
  chat.phase = 'sleep';
  chat.sleepUntil = Date.now() + 300000;
  const ignored = engine.decide({ ...base, text: '今天好热啊' }, { state: chat });
  check('沉睡中普通消息不醒', ignored.reply === false, JSON.stringify(ignored));
  const woken = engine.decide({ ...base, text: '鱼鱼在吗' }, { state: chat });
  check('沉睡中被叫到必醒', woken.reply === true && woken.direct === true, JSON.stringify(woken));
  engine.dispose();
}

// 9) 一轮没结束时来的消息进收件箱，不再开新一轮
{
  const store = makeStore();
  const engine = makeEngine(store);
  let replied = 0;
  attachSpeaker(engine, { speak: false });
  engine.busy.add('g:测试群');
  const decision = await engine.handleMessage({ ...base, text: '鱼鱼你听我说' });
  check('轮次内新消息进收件箱', decision.inbox === true, JSON.stringify(decision));
  check('收件箱收到 1 条', engine.inbox.get('g:测试群')?.length === 1, String(engine.inbox.get('g:测试群')?.length));
  await wait(60);
  check('收件箱消息不触发第二次生成', replied === 0, `replied=${replied}`);
  engine.dispose();
}

// 10) 等待工具：等到新消息就返回
{
  const store = makeStore();
  const engine = makeEngine(store);
  attachSpeaker(engine, { speak: false });
  const pending = engine.waitForMessages('g:测试群', { timeoutMs: 2000, quietMs: 0, minNew: 1 });
  await wait(30);
  engine.noteInbound('g:测试群', { name: '好友甲', text: '还在吗', at: Date.now() });
  const result = await pending;
  check('等待工具拿到新消息', result.ok && result.messages.length === 1 && result.messages[0].text === '还在吗', JSON.stringify(result));
  check('消息取走后收件箱清空', (engine.inbox.get('g:测试群') ?? []).length === 0, '');
  engine.dispose();
}

// 11) 等待工具：没人说话就超时返回
{
  const store = makeStore();
  const engine = makeEngine(store);
  attachSpeaker(engine, { speak: false });
  // 超时定时器是 unref 的（生产环境里由别的句柄撑着），测试里要自己撑一下事件循环。
  const keepalive = setTimeout(() => {}, 1200);
  const result = await engine.waitForMessages('g:测试群', { timeoutMs: 300, quietMs: 0, minNew: 1 });
  clearTimeout(keepalive);
  check('没人说话按时超时', result.timedOut === true && result.messages.length === 0, JSON.stringify(result));
  engine.dispose();
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
