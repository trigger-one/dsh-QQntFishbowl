/**
 * 安静关键词的优先级：即使长回合正开着（模型还在 qq_wait 里等），
 * 一条「安静」也要先于「轮次进行中只进收件箱」生效——当场收声、退场、安静一段时间。
 * Run: & $node mute-order-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  config.talk.muteKeywords = ['安静', '闭嘴'];
  config.talk.muteMs = 60_000;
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
    peopleList: () => [],
    nameIsAmbiguous: () => false,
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
  engine.attachClient({
    connected: true,
    status: () => ({ connected: true, chat: '安静测试群', chatKind: 'group' }),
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

const KEY = 'g:安静测试群';
const msg = (text) => ({ chatKey: KEY, chatType: 'group', target: '安静测试群', nickname: '群友1', userId: '100000002', text, kind: 'text' });

/* 1. 没有回合时：命中安静关键词也不算安静（只当普通消息） */
{
  const store = makeStore();
  const engine = makeEngine(store);
  const result = await engine.handleMessage(msg('你们安静一点'));
  const chat = engine.chatState(KEY);
  check('没在回合里不触发安静', result.muted !== true && !chat.mutedUntil, JSON.stringify({ result, mutedUntil: chat.mutedUntil }));
  check('没有写「被叫安静」日志', !store.entries.some((e) => e.text.includes('被叫安静')));
}

/* 2. 长回合开着时：命中安静关键词，先收声再退场 */
{
  const store = makeStore();
  const engine = makeEngine(store);
  const live = engine.liveState(KEY);
  live.open = true;
  engine.busy.add(KEY);
  const result = await engine.handleMessage(msg('闭嘴'));
  const chat = engine.chatState(KEY);
  check('回合开着也当场安静', result.muted === true && chat.mutedUntil > Date.now(), JSON.stringify(result));
  check('没有把「闭嘴」塞进收件箱', (engine.inbox.get(KEY) ?? []).length === 0, JSON.stringify(engine.inbox.get(KEY) ?? []));
  check('日志不是「只进收件箱」', !store.entries.some((e) => e.text.includes('只进收件箱')));
}

/* 3. 回合开着时的普通消息仍然只进收件箱（不抢占） */
{
  const store = makeStore();
  const engine = makeEngine(store);
  const live = engine.liveState(KEY);
  live.open = true;
  engine.busy.add(KEY);
  const result = await engine.handleMessage(msg('在吗'));
  const inbox = engine.inbox.get(KEY) ?? [];
  check('普通消息还是只进收件箱', result.queued === true && result.reason === '轮次进行中', JSON.stringify(result));
  check('收件箱里确实有这条', inbox.length === 1 && inbox[0].text === '在吗', JSON.stringify(inbox));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
