/**
 * 表情包改为「模型自己决定」之后的边界：
 *   1. 唤醒包只留动态现场信息，不再每轮塞固定规则/身份/表情包提示。
 *   2. 固定原则（发不发、收不收由模型判断，每轮上限由设置）在会话头的 FIXED_RULES 里，只出现一次。
 *   3. 服务端只按「一轮最多 N 张」拦；本地冷却已删除。
 * Run: & $node sticker-turn-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-sticker-turn-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');
const { FIXED_RULES } = await import('../lib/session.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const store = new BotStore();
store.config.qqnt.testChat = '';
const logs = [];
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: (kind, text) => logs.push(`[${kind}] ${text}`),
});
const KEY = 'g:表情轮次测试';
const MSG = { chatKey: KEY, chatType: 'group', target: '表情轮次测试', nickname: '群友1', text: '今天聊点啥呢', kind: 'text' };

/* ---------- 1. 唤醒包只留动态段 ---------- */
store.state.stickers = {
  items: [{ hash: 'aaa111', title: '笑', fp: 'a'.repeat(64), enabled: true, desc: '笑', mood: '开心', tags: [], contexts: [] }],
  total: 1,
};
const packet = engine.wakePacket(KEY, MSG);
check('唤醒包有动态段', /【唤醒】/.test(packet) && /【刚才这条】/.test(packet) && /【状态】/.test(packet), packet);
check('唤醒包不再带固定规则', !/【规则（重要）】/.test(packet) && !/【身份】/.test(packet), packet);
check('唤醒包不再带表情包提示', !/qq_sticker_send/.test(packet) && !/【表情包】/.test(packet), packet);

/* ---------- 2. 固定原则在会话头 ---------- */
check('固定规则含表情包原则', /【表情包】/.test(FIXED_RULES) && /自己决定/.test(FIXED_RULES), FIXED_RULES);
check('固定规则含每轮上限说明', /每轮最多发送数量由设置页限制/.test(FIXED_RULES), FIXED_RULES);
check('固定规则没有强制发表情', !/一定要发一张/.test(FIXED_RULES), FIXED_RULES);
check('固定规则含说话与退场', /qq_say/.test(FIXED_RULES) && /qq_wait_for_messages/.test(FIXED_RULES) && /qq_sleep/.test(FIXED_RULES));

/* ---------- 3. 一轮 N 张：额度只按张数算 ---------- */
{
  let pictures = 0;
  engine.client = {
    connected: true,
    status: () => ({ chat: '表情轮次测试' }),
    sendSticker: async () => {
      pictures += 1;
      return { ok: true, title: '笑' };
    },
    readTimeline: async () => ({ items: Array.from({ length: pictures }, () => ({ self: true, kind: 'image' })) }),
  };
  engine.currentChatKey = KEY;
  engine.chatState(KEY);
  store.config.sticker.maxPerTurn = 3;
  store.config.sticker.enabled = true;
  store.state.stickerChats = {};
  Object.assign(engine.liveState(KEY), { open: true, stickerSent: false, stickerCount: 0 });

  const first = await engine.stickerToolSend({ id: 'aaa111' });
  check('第一张发得出去', first.ok === true, JSON.stringify(first));
  const second = await engine.stickerToolSend({ id: 'aaa111' });
  const third = await engine.stickerToolSend({ id: 'aaa111' });
  check('同一轮第 2、3 张还能发', second.ok === true && third.ok === true, JSON.stringify({ second, third }));
  const fourth = await engine.stickerToolSend({ id: 'aaa111' });
  check('第 4 张被额度挡住', fourth.ok === false && /这一轮已经发过 3 张/.test(fourth.error), JSON.stringify(fourth));

  // 冷却已删除：即使刚发过（lastAt = 现在），新一轮额度内也能立刻再发。
  store.state.stickerChats = { [KEY]: { lastAt: Date.now(), times: [Date.now()] } };
  Object.assign(engine.liveState(KEY), { open: true, stickerSent: false, stickerCount: 0 });
  const again = await engine.stickerToolSend({ id: 'aaa111' });
  check('没有本地冷却', again.ok === true, JSON.stringify(again));
}

/* ---------- 4. 真机路径的唤醒包也不提表情 ---------- */
{
  let seen = '';
  engine.client = {
    connected: true,
    status: () => ({ chat: '表情轮次测试', chatKind: 'group' }),
    captureImage: async () => { throw new Error('没有图'); },
  };
  engine.getSessionChat = () => ({
    ask: async (_key, packetText) => {
      seen = packetText;
      return { ok: true, text: '', session: 'fake' };
    },
  });
  store.state.stickerChats = {};
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'observe', rounds: 0 });
  logs.length = 0;
  await engine.startTurn(KEY, { ...MSG, text: '发个表情包看看' }, { reason: '测试' });
  check('真机唤醒包不提表情工具', !/qq_sticker_send/.test(seen) && !/【表情包】/.test(seen), seen.slice(0, 160));
  check('真机唤醒包保留现场信息', /【唤醒】/.test(seen), seen.slice(0, 160));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
