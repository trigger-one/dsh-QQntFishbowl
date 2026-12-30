/**
 * 两个「日志说发了、实际没发」的守卫：
 *   1. 表情发出去要验证（面板点了但没进聊天记录 → 重试一次，再失败就报错，不再谎报成功）。
 *   2. 「我插不上，这轮就不出声了」这种旁白不能当发言发出去。
 * Run: & $node guard-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-guard-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine, isSpectatorNote } = await import('../lib/engine.js');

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
const KEY = 'g:守卫测试';

/* ------------------------- 1. 旁白判定 ------------------------- */
check('旁白：插不上/不出声', isSpectatorNote('还是他们聊游戏里的赚钱路子，我插不上，这轮就不出声了。'));
check('旁白：不掺和/继续听着', isSpectatorNote('还是他俩在聊刷本，我不掺和，继续听着。'));
check('旁白：[SKIP]', isSpectatorNote('[SKIP]'));
check('正常回复不算旁白：我不去', !isSpectatorNote('我不去'));
check('正常回复不算旁白：他们在聊刷本，我也在打', !isSpectatorNote('他们在聊刷本，我也在打'));

/* ------------------- 2. 没调 qq_say 就一个字都不发（含旁白） ------------------- */
{
  let delivered = 0;
  const before = engine.deliver;
  engine.deliver = async () => {
    delivered += 1;
    return { sent: 1, drilled: false };
  };
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'engage', episodeOpen: true, rounds: 1 });
  engine.client = { connected: true, status: () => ({ chat: '守卫测试', chatKind: 'group' }), captureImage: async () => { throw new Error('没有图'); } };
  // 模型这一轮只写了文本（旁白/判断），一个工具都没调
  engine.getSessionChat = () => ({
    ask: async () => ({ ok: true, text: '还是他们聊游戏里的赚钱路子，我插不上，这轮就不出声了。', session: 'fake' }),
  });
  logs.length = 0;
  await engine.startTurn(KEY, { chatKey: KEY, chatType: 'group', target: '守卫测试', nickname: '群友1', text: '聊起刷本了', kind: 'text' }, { reason: '测试' });
  check('只写了文本没调 qq_say → 一条都不发', delivered === 0, `delivered=${delivered}`);
  check('不发但会说清楚为什么不发', logs.some((line) => /没调 qq_say/.test(line)), logs.join(' | '));
  engine.deliver = before;
}

/* ------------------------- 3. 表情发送要验证 ------------------------- */
const sticker = { hash: 'abc123', title: '守卫表情', fp: 'f'.repeat(64) };
{
  // 面板返回 ok 后图一直没进聊天记录：只点一次、如实记 warn，不再补发（防止连发两张）
  let clicks = 0;
  engine.client = {
    connected: true,
    status: () => ({ chat: '守卫测试' }),
    sendSticker: async () => {
      clicks += 1;
      return { ok: true, title: sticker.title };
    },
    readTimeline: async () => ({ items: [] }),
  };
  const realWait = engine.waitPictureCount;
  engine.waitPictureCount = async () => false;
  logs.length = 0;
  const ok = await engine.sendSticker(KEY, sticker, {});
  engine.waitPictureCount = realWait;
  check('点击确认后不再补发', ok === true && clicks === 1, `ok=${ok} clicks=${clicks}`);
  check('渲染慢如实记 warn', logs.some((line) => /没在聊天记录里看到|不再重发/.test(line)), logs.join(' | '));
}
{
  // 图在点击后姗姗来迟：只点一次，等到了就记成功
  let clicks = 0;
  let pictures = 0;
  engine.client = {
    connected: true,
    status: () => ({ chat: '守卫测试' }),
    sendSticker: async () => {
      clicks += 1;
      setTimeout(() => {
        pictures += 1;
      }, 150);
      return { ok: true, title: sticker.title };
    },
    readTimeline: async () => ({ items: Array.from({ length: pictures }, () => ({ self: true, kind: 'image' })) }),
  };
  logs.length = 0;
  const ok = await engine.sendSticker(KEY, { ...sticker, hash: 'def456' }, {});
  check('慢图只点一次就算成功', ok === true && clicks === 1, `ok=${ok} clicks=${clicks}`);
  check('成功日志说明发了张表情', logs.some((line) => /发了 一张表情|发了一张表情/.test(line)), logs.join(' | '));
}
{
  // 驱动不支持读时间线（返回 -1）→ 不能因为验证不了就报失败
  engine.client = {
    connected: true,
    status: () => ({ chat: '守卫测试' }),
    sendSticker: async () => ({ ok: true, title: sticker.title }),
    readTimeline: async () => {
      throw new Error('驱动不支持');
    },
  };
  const ok = await engine.sendSticker(KEY, { ...sticker, hash: 'aaa111' }, {});
  check('无法验证时按成功处理', ok === true, `ok=${ok}`);
}

/* ------------------------- 4. qq_say 不吃旁白 ------------------------- */
{
  const sent = [];
  engine.client = {
    connected: true,
    status: () => ({ chat: '守卫测试' }),
    sendText: async (_type, _target, text) => {
      sent.push(text);
      return { ok: true };
    },
  };
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'engage', episodeOpen: true, title: '守卫测试' });
  engine.currentChatKey = KEY;
  const out = await engine.sayInTurn({ messages: ['还是他俩在聊刷本，我不掺和，继续听着。', '行，那我也不刷了'] }, KEY);
  check('qq_say 过滤掉旁白，只发真话', out.ok === true && sent.length === 1 && sent[0] === '行，那我也不刷了', JSON.stringify(sent));
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
