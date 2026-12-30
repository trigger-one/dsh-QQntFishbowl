/**
 * 安静关键词：有人叫闭嘴时，当场收声 + 一段时间内不再被唤醒。
 * Run: & $node mute-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-mute-'));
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

const logs = [];
const store = new BotStore();
store.config.qqnt.testChat = '';
store.config.talk.wakeProbability = 0;
store.config.talk.engageWindowMs = 120_000;
store.config.talk.muteMs = 300_000;

const sent = [];
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: (kind, text) => logs.push(`[${kind}] ${text}`),
});
engine.client = {
  connected: true,
  status: () => ({ chat: '测试群', chatKind: 'group' }),
  sendText: async (chatType, target, text) => {
    sent.push(text);
  },
};

const KEY = 'g:测试群';
const OTHER = 'g:别的群';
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

// 0. 默认配置里有安静关键词，且能被识别
{
  check('默认配置带安静关键词', JSON.stringify(store.config.talk.muteKeywords) === '["鱼鱼house"]', JSON.stringify(store.config.talk.muteKeywords));
  check('默认安静 5 分钟', store.config.talk.muteMs === 300_000, String(store.config.talk.muteMs));
  check('命中「鱼鱼house」', engine.muteHit('鱼鱼house 别插话') === '鱼鱼house', engine.muteHit('鱼鱼house 别插话'));
  check('大小写不敏感', engine.muteHit('鱼鱼HOUSE') === '鱼鱼house', engine.muteHit('鱼鱼HOUSE'));
  check('普通闲聊不命中', engine.muteHit('今天天气不错') === '', engine.muteHit('今天天气不错'));
}

// 1. 对话中有人叫闭嘴 → 当场安静 + 结束这一轮
{
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'engage', rounds: 2, engageUntil: Date.now() + 60_000, sleepUntil: 0, mutedUntil: 0 });
  engine.liveState(KEY).observations = 3;
  engine.liveState(KEY).open = true;
  engine.busy.add(KEY);
  const before = Date.now();
  const result = await engine.handleMessage(msgOf('群友1', '鱼鱼house'));
  engine.busy.delete(KEY);
  const chatAfter = engine.chatState(KEY);
  check('命中就返回 muted', result.muted === true, JSON.stringify(result));
  check('进入安静期（约 5 分钟）', chatAfter.mutedUntil - before >= 295_000 && chatAfter.mutedUntil - before <= 305_000, String(chatAfter.mutedUntil - before));
  check('退回沉睡', chatAfter.phase === 'sleep', chatAfter.phase);
  check('本轮作废（rounds 归零）', chatAfter.rounds === 0, String(chatAfter.rounds));
  check('每轮 live 标记 muted', engine.liveState(KEY).muted === true, JSON.stringify(engine.liveState(KEY)));
  check('日志写清命中哪个词', logs.some((line) => /被叫安静：命中「鱼鱼house」/.test(line)), logs.slice(-3).join(' | '));
}

// 2. 安静期内任何消息都不唤醒（连测试窗口都不例外）
{
  store.config.qqnt.testChat = '测试群';
  const d = engine.decide(msgOf('群友1', '鱼鱼在吗'));
  check('安静期内不回复', d.reply === false, JSON.stringify(d));
  check('理由说明还剩几分钟', /被叫安静/.test(d.reason) && /分钟/.test(d.reason), d.reason);
  store.config.qqnt.testChat = '';
}

// 3. 安静期内模型想发言会被拒
{
  const said = await engine.sayInTurn({ messages: ['我还能说话吗'] }, KEY);
  check('安静期内 qq_say 被拒', said.ok === false && said.muted === true, JSON.stringify(said));
  check('没有真的发出去', sent.length === 0, sent.join(' / '));
}

// 4. 安静期内等待立刻返回，不干耗
{
  const started = Date.now();
  const waited = await engine.waitInTurn({ purpose: 'messages', timeoutMs: 30_000 }, KEY);
  check('等待立刻返回', Date.now() - started < 1000, String(Date.now() - started));
  check('返回 muted 标记', waited.muted === true, JSON.stringify(waited).slice(0, 120));
  check('killing 掉等待的提示', /别再等/.test(waited.hint), waited.hint);
}

// 5. 安静期结束后恢复正常判定
{
  const chat = engine.chatState(KEY);
  chat.mutedUntil = Date.now() - 1000;
  engine.liveState(KEY).muted = false;
  const d = engine.decide(msgOf('群友1', '人呢'));
  check('安静结束又能正常判断', d.muted !== true, JSON.stringify(d));
}

// 6. 别的群不受影响
{
  const other = engine.chatState(OTHER);
  check('别的群没有安静标记', !other.mutedUntil, String(other.mutedUntil));
  const d = engine.decide({ ...msgOf('群友1', '在吗'), chatKey: OTHER, target: '别的群', groupId: '别的群' });
  check('别的群照常走规则', d.muted !== true, JSON.stringify(d));
}

// 7. 关掉关键词（清空）就不再触发
{
  store.config.talk.muteKeywords = [];
  const chat = engine.chatState(KEY);
  chat.mutedUntil = 0;
  engine.liveState(KEY).muted = false;
  const result = await engine.handleMessage(msgOf('群友1', '鱼鱼house'));
  check('关键词清空后不触发', result.muted !== true, JSON.stringify(result));
  check('也没有进入安静期', !engine.chatState(KEY).mutedUntil, String(engine.chatState(KEY).mutedUntil));
}

// 8. 自定义时长
{
  store.config.talk.muteKeywords = ['安静点'];
  store.config.talk.muteMs = 60_000;
  const chat = engine.chatState(KEY);
  chat.mutedUntil = 0;
  engine.liveState(KEY).muted = false;
  const before = Date.now();
  await engine.handleMessage(msgOf('群友1', '安静点'));
  const span = engine.chatState(KEY).mutedUntil - before;
  check('安静时长跟随配置（1 分钟）', span >= 59_000 && span <= 61_000, String(span));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
