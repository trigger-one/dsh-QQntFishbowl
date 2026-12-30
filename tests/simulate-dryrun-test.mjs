/**
 * 演练（/simulate 不带 live）必须真的「只看不碰」：只判断会不会接、会说什么，
 * 不能进入 DSH 会话，更不能把 qq_say / 表情发到 QQ。
 *
 * 背景：generate() 在「有会话」时默认走会话（`preferDirect` 为 false），而会话里注册着
 * `qq_say`。于是「干跑」一旦模型调了工具，就会真的发到 QQ——文档、设置页与
 * `simulate()` 自己的注释却都写着「默认不会发」。这条用例把「干跑不碰 QQ」钉住。
 *
 * Run: node tests/simulate-dryrun-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  // 这条用例只测数值路径：把随机唤醒按住，避免 5% 的概率把「不接」变成「接」。
  config.talk.wakeProbability = 0;
  const state = {
    chats: {},
    bot: { selfId: '', nickname: '' },
    people: {},
    names: {},
    stats: { received: 0, replied: 0, sent: 0, errors: 0 },
    usage: {},
  };
  return {
    config,
    state,
    addLog() {},
    bumpStat(name) {
      state.stats[name] = (state.stats[name] ?? 0) + 1;
    },
    touchChat(key, patch) {
      state.chats[key] = { ...(state.chats[key] ?? {}), ...patch };
    },
    recordUsage() {},
    saveState() {},
    appendChatLog() {
      return '';
    },
  };
}

const store = makeStore();
let sessionAsks = 0;
const sentToQq = [];

const client = {
  connected: true,
  status: () => ({ chat: '示例好友', chatKind: 'private' }),
  sendText: async (chatType, target, text) => {
    sentToQq.push({ chatType, target, text });
    return { ok: true };
  },
};

let engine = null;
const session = {
  async ask(chatKey) {
    sessionAsks += 1;
    // 模拟「模型在会话里调 qq_say」：这是真实会话路径下会发生的事，演练必须挡住。
    await engine.sayInTurn({ messages: ['这句不该出现在 QQ 里'] }, chatKey);
    return { ok: true, text: '预览文本', turns: 1, session: 'fake-session' };
  },
};

const fakeLlm = {
  stream: async function* () {
    yield { type: 'text-delta', text: '预览文本' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  },
};

engine = new ChatEngine({
  store,
  getLlm: () => fakeLlm,
  getDefaultSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  getSessionChat: () => session,
  log: () => {},
});
engine.attachClient(client);

let failed = 0;
const check = (ok, message) => {
  if (ok) console.log(`PASS ${message}`);
  else {
    console.log(`FAIL ${message}`);
    failed += 1;
  }
};

const result = await engine.simulate({
  text: '在吗？今天吃什么',
  chatType: 'private',
  userId: '10001',
  nickname: '自检',
});

check(result.decision?.reply === true, `演练判定应先给出「会接」：${result.decision?.reason ?? '(无判定)'}`);
check(sessionAsks === 0, `干跑不应进入 DSH 会话（实际 ${sessionAsks} 次）`);
check(
  sentToQq.length === 0,
  `干跑不应把任何消息发到 QQ（实际 ${sentToQq.length} 条：${JSON.stringify(sentToQq)}）`,
);
check(result.answer === '预览文本', `干跑应返回直连模型的预览文本（实际 ${JSON.stringify(result.answer)}）`);
check(result.simulated === true, '结果要带 simulated 标记');

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
