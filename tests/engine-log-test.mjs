/**
 * Verifies that EVERY incoming message leaves a log line, whether or not it is answered.
 * Run: & $node engine-log-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  // 这里测的是「每条消息都留痕」，不是随机唤醒：把概率按住，否则 5% 的随机唤醒会让用例偶发失败。
  // （`auto.triggerProbability` / `auto.skipProbability` 早在 2.6.x 的死配置清理里删掉了，别再写。）
  config.talk.wakeProbability = 0;
  config.auto.skipProbability = 0;
  config.access.allowAll = true;
  const entries = [];
  return {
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
    entries,
  };
}

const store = makeStore();
const engine = new ChatEngine({ store, getLlm: () => null, getDefaultSelection: () => null, log: (...args) => store.addLog(...args) });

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

const cases = [
  ['普通闲聊（不命中关键词）', { ...base, text: '今天好热' }, '没被叫到'],
  ['非文本消息', { ...base, text: '' }, '消息没有文本内容'],
  ['命中关键词但被概率跳过', { ...base, text: '鱼鱼？' }, ''],
];

let failed = 0;
for (const [name, msg, expect] of cases) {
  store.entries.length = 0;
  await engine.handleMessage(msg);
  const line = store.entries.find((entry) => entry.kind === 'msg');
  if (!line) {
    console.log(`FAIL ${name}: 没有任何 msg 日志`);
    failed += 1;
    continue;
  }
  if (expect && !line.text.includes(expect)) {
    console.log(`FAIL ${name}: 日志里没有「${expect}」→ ${line.text}`);
    failed += 1;
    continue;
  }
  console.log(`PASS ${name}: ${line.text}`);
}

// A disabled bot must still record what arrived.
store.entries.length = 0;
store.config.enabled = false;
await engine.handleMessage({ ...base, text: '停用以后也要留痕' });
const disabledLine = store.entries.find((entry) => entry.kind === 'msg');
if (!disabledLine || !disabledLine.text.includes('机器人已停用')) {
  console.log('FAIL 停用状态留痕');
  failed += 1;
} else {
  console.log(`PASS 停用状态留痕: ${disabledLine.text}`);
}

// The test window answers everything, even without a keyword, ignoring cooldown and limits.
store.config.enabled = true;
// 默认值已改为空串，这里显式指定一个测试窗口，避免依赖个人默认值。
store.config.qqnt.testChat = "测试好友";
const testChat = store.config.qqnt.testChat;
const testMsg = {
  ...base,
  chatKey: `p:${testChat}`,
  chatType: 'private',
  target: testChat,
  groupId: '',
  text: '随便说点什么',
};
const testDecision = engine.decide(testMsg);
const expectedReason = '测试窗口，直接回复';
if (!testDecision.reply || testDecision.reason !== expectedReason) {
  console.log(`FAIL 测试窗口直接回复: reply=${testDecision.reply} reason=${testDecision.reason}`);
  failed += 1;
} else {
  console.log(`PASS 测试窗口直接回复: ${testDecision.reason}`);
}

// A group window must still follow the normal rules.
// （先清掉前面用例可能留下的「正在等的这一句」，否则会按「同一轮里补一句」被吸收——那是另一条规则。）
// 随机唤醒要按死成 0，否则 5% 的 `Math.random() < wakeProbability` 会让这条用例偶发失败。
engine.pendingMsg.clear();
engine.chatState(base.chatKey).phase = 'sleep';
engine.chatState(base.chatKey).wakeTimes = [];
store.config.talk.wakeProbability = 0;
const groupDecision = engine.decide({ ...base, text: '随便说点什么' });
if (groupDecision.reply) {
  console.log(`FAIL 普通窗口仍按规则: reply=${groupDecision.reply} reason=${groupDecision.reason}`);
  failed += 1;
} else {
  console.log(`PASS 普通窗口仍按规则: ${groupDecision.reason}`);
}

// A store that DOES provide a transcript must be called exactly once (a self-recursive wrapper
// would overflow the stack here — that bug shipped once, so it is pinned).
{
  const calls = [];
  const withLog = makeStore();
  withLog.appendChatLog = (key, entry) => {
    calls.push({ key, entry });
    return 'stub.jsonl';
  };
  const engine2 = new ChatEngine({ store: withLog, getLlm: () => null, getDefaultSelection: () => null, log: (...args) => withLog.addLog(...args) });
  let threw = '';
  try {
    await engine2.handleMessage({ ...base, text: '转写一次' });
  } catch (error) {
    threw = error?.message ?? String(error);
  }
  if (threw) {
    console.log(`FAIL 转写只写一次：抛错 ${threw}`);
    failed += 1;
  } else if (calls.length !== 1) {
    console.log(`FAIL 转写只写一次：实际调用 ${calls.length} 次`);
    failed += 1;
  } else if (!calls[0].entry?.text?.includes('转写一次')) {
    console.log(`FAIL 转写只写一次：内容不对 ${JSON.stringify(calls[0].entry)}`);
    failed += 1;
  } else {
    console.log('PASS 转写只写一次');
  }
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
