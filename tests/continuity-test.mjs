/**
 * 「这一句是不是在跟我说话」：对话延续不能被判成「观望中：这句不接」。
 * Run: & $node continuity-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-cont-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const store = new BotStore();
store.config.qqnt.testChat = ''; // 关掉「测试窗口无条件回复」，否则测不到判定
store.config.talk.wakeProbability = 0; // 随机唤醒关掉，结果才是确定的
store.config.talk.engageWindowMs = 120_000;

const logs = [];
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: (kind, text) => logs.push(`[${kind}] ${text}`),
});
engine.client = { connected: true, status: () => ({}) };

const KEY = 'g:测试群';
const msgOf = (nickname, text, extra = {}) => ({
  chatKey: KEY,
  chatType: 'group',
  groupId: '测试群',
  target: '测试群',
  nickname,
  userId: '',
  text,
  kind: 'text',
  atSelf: false,
  ...extra,
});

// 场景 1：刚回过「群友1」，他接着说 → 必须接，且理由说明是在延续对话
{
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'observe', rounds: 1, engageUntil: 0, lastPeer: '群友1', lastSelfAt: Date.now() - 5000 });
  const d = engine.decide(msgOf('群友1', '那我先去睡了'));
  check('跟我说话的人接着说 → 接', d.reply === true, JSON.stringify(d));
  check('理由认得出是延续对话', /接着你刚才的话说/.test(d.reason), d.reason);
  check('不再报「观望中」', !/观望/.test(d.reason), d.reason);
}

// 场景 2：换了个群友（不是我在跟他聊的人）→ 仍然走原来的规矩
{
  const d = engine.decide(msgOf('群友2', '那我先去睡了'));
  check('旁人插话不享受延续待遇', d.reply === false, JSON.stringify(d));
  check('旁人就该是观望/沉睡', /观望|沉睡/.test(d.reason), d.reason);
}

// 场景 3：跟我说话的人是隔了很久才回 → 过了对话窗口，回到原来的判定
{
  const chat = engine.chatState(KEY);
  chat.lastPeer = '群友1';
  chat.lastSelfAt = Date.now() - 200_000;
  const d = engine.decide(msgOf('群友1', '那我先去睡了'));
  check('超过对话窗口就不算延续', d.reply === false, JSON.stringify(d));
}

// 场景 4：这一轮还开着、他已经补了一句 → 把话说完整再回（absorb），不是「不接」
{
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'observe', rounds: 0, engageUntil: 0, lastPeer: '', lastSelfAt: 0 });
  engine.pendingMsg.set(KEY, { ...msgOf('群友1', '在吗'), receivedAt: Date.now() });
  const d = engine.decide({ ...msgOf('群友1', '我想问你个事'), receivedAt: Date.now() });
  check('同一轮里补一句 → 吸收', d.reply === true && d.absorb === true, JSON.stringify(d));
  check('吸收的理由不是「不接」', !/不接/.test(d.reason), d.reason);

  // handleMessage 里不应该记成「未回复」
  logs.length = 0;
  const saved = await engine.handleMessage({ ...msgOf('群友1', '我想问你个事'), receivedAt: Date.now() });
  check('并入同一轮而不是未回复', saved?.queued === true, JSON.stringify(saved));
  check('日志里没有「未回复」', !logs.some((l) => l.includes('未回复')), logs.join(' | '));
  const timer = engine.burstTimers.get(KEY);
  if (timer) clearTimeout(timer);
  engine.pendingMsg.delete(KEY);
}

// 场景 5：被点名时依然立刻醒（回归：延续逻辑不能盖掉「被叫到必唤醒」）
{
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'sleep', sleepUntil: Date.now() + 600_000, lastPeer: '', lastSelfAt: 0 });
  const d = engine.decide(msgOf('群友3', `@${store.config.persona.name} 出来`, { atSelf: true }));
  check('@ 仍然直接唤醒', d.reply === true && d.direct === true, JSON.stringify(d));
}

// 场景 6：私聊照旧必回
{
  const pm = { ...msgOf('好友甲', '嗯'), chatKey: 'p:好友甲', chatType: 'private', groupId: '', target: '好友甲' };
  const d = engine.decide(pm);
  check('私聊必醒', d.reply === true, JSON.stringify(d));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
