/**
 * 等待工具不能被「上一轮遗留的退场请求」一秒弹回。
 * 只有当前回合真的开着时，exitRequest 才让 qq_wait_for_messages 立刻返回；
 * 回合结束/新回合开始时必须清掉，别把「插件要求退场」说成「没人说话」。
 * Run: & $node wait-exit-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  const store = {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
    addLog() {},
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
    patchEpisode() {
      return {};
    },
    peopleList: () => [],
    nameIsAmbiguous: () => false,
  };
  return store;
}

function makeEngine(store) {
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: () => {},
  });
  engine.attachClient({
    connected: true,
    status: () => ({ connected: true, chat: '等待测试', chatKind: 'private' }),
    sendText: async () => ({ ok: true }),
  });
  return engine;
}

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const KEY = 'p:等待测试';
// waitForMessages 里的定时器都 unref 了；测试进程得自己挂一个心跳，否则会「未settled」。
const keepAlive = setInterval(() => {}, 1000);

/* 1. 回合已关闭但残留 exitRequest：不许一秒弹回，要老实等到超时 */
{
  const engine = makeEngine(makeStore());
  const live = engine.liveState(KEY);
  live.open = false;
  live.exitRequest = { reason: '记忆开关', at: Date.now() };
  const started = Date.now();
  const result = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 500 }, KEY);
  check('关闭的回合忽略残留退场请求', result.timedOut === true && result.waitedMs >= 450 && result.exitRequested === '', JSON.stringify({ waitedMs: result.waitedMs, timedOut: result.timedOut }));
  check('残留请求被当成正常超时', result.sleepReady === true && result.exitRequested === '', result.hint);
  void started;
}

/* 2. 回合开着且有退场请求：立刻返回，并明确让模型 qq_sleep */
{
  const engine = makeEngine(makeStore());
  const live = engine.liveState(KEY);
  live.open = true;
  live.exitRequest = { reason: '记忆开关', at: Date.now() };
  const result = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 5000 }, KEY);
  check('开着的回合被要求退场时立刻返回', result.waitedMs < 400, String(result.waitedMs));
  check('返回里带退场原因', result.exitRequested === '记忆开关', result.exitRequested);
  check('提示明确要求 qq_sleep', /qq_sleep/.test(result.hint) && /退场/.test(result.hint), result.hint);
}

/* 3. 回合关闭时清掉退场请求 */
{
  const engine = makeEngine(makeStore());
  const chat = engine.chatState(KEY);
  chat.episode = 1;
  chat.episodeOpen = true;
  const live = engine.liveState(KEY);
  live.open = false;
  live.exitRequest = { reason: '旧请求', at: Date.now() };
  engine.closeEpisode(KEY, '静默');
  check('closeEpisode 清掉退场请求', live.exitRequest === null, JSON.stringify(live.exitRequest));
}

/* 4. 积压消息也要从「开始等」起安静够久才返回（否则生成慢一点就会瞬间弹回） */
{
  const engine = makeEngine(makeStore());
  const chat = engine.chatState(KEY);
  chat.lastMessageAt = Date.now() - 20_000;
  engine.liveState(KEY).open = true;
  engine.inbox.set(KEY, [{ seq: 1, name: '对方', uin: '1', text: '在吗', at: Date.now() }]);
  const result = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 3000, quietMs: 250 }, KEY);
  check('积压消息要等够安静才返回', result.arrived === true && result.newMessages.length === 1 && result.waitedMs >= 200, JSON.stringify({ waitedMs: result.waitedMs }));
}

/* 5. 对方一直在输入、没有停顿：等待不能被新消息「顶」成立即返回 */
{
  const engine = makeEngine(makeStore());
  const chat = engine.chatState(KEY);
  chat.lastMessageAt = Date.now() - 20_000;
  engine.liveState(KEY).open = true;
  const startedAt = Date.now();
  const typing = setInterval(() => {
    const at = Date.now();
    chat.lastMessageAt = at;
    engine.noteInbound(KEY, { seq: 0, name: '对方', uin: '1', text: '打字中', at });
  }, 100);
  const result = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 2000, quietMs: 400 }, KEY);
  clearInterval(typing);
  const typingMs = Date.now() - startedAt;
  check('持续输入时不会提前返回', result.timedOut === true && typingMs >= 1900, JSON.stringify({ waitedMs: result.waitedMs, timedOut: result.timedOut }));
}

/* 6. 积压 + 继续输入：等对方停下来才把消息一起交回 */
{
  const engine = makeEngine(makeStore());
  const chat = engine.chatState(KEY);
  chat.lastMessageAt = Date.now() - 20_000;
  engine.liveState(KEY).open = true;
  engine.inbox.set(KEY, [{ seq: 1, name: '对方', uin: '1', text: '旧消息', at: Date.now() }]);
  let count = 0;
  const typing = setInterval(() => {
    count += 1;
    const at = Date.now();
    chat.lastMessageAt = at;
    engine.noteInbound(KEY, { seq: 100 + count, name: '对方', uin: '1', text: '新消息' + count, at });
    if (count >= 6) clearInterval(typing);
  }, 100);
  const result = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 4000, quietMs: 300 }, KEY);
  clearInterval(typing);
  check('输入停止后一起交回', result.arrived === true && result.newMessages.length >= 6 && result.waitedMs >= 700, JSON.stringify({ waitedMs: result.waitedMs, got: result.newMessages.length }));
}

if (failed) {
  clearInterval(keepAlive);
  console.error(`${failed} 项失败`);
  process.exit(1);
}
clearInterval(keepAlive);
console.log('全部通过');
