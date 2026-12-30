/**
 * 收藏表情（qq_sticker_collect）的拒绝路径与接线：
 *   1. 没有会话、驱动没接、没有可收的图 → 明确拒绝；
 *   2. 成功：并进表情库、返回标题/是否缺含义；**没有任何次数或间隔限制**，同一轮连收两张也行；
 *   3. 失败：如实回报，只按失败原因分档冷却（60 秒 / 2 分钟 / 10 分钟），成功后清掉冷却；
 *   4. 配置里不再有 sticker.collect（旧配置里留着也不影响启动）；
 *   5. 会话工具注册成 qq_sticker_collect，render 带上识别出的含义；唤醒包也提到它。
 * Run: & $node sticker-collect-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-sticker-collect-'));
process.env.DSH_HOME = tmp;

const { BotStore, sanitizeConfig } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');
const { SessionChat, FIXED_RULES } = await import('../lib/session.js');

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

const KEY = 'g:收藏表情测试';
/* 16×16 指纹：要有起伏，纯常量字节的方差为 0，fpDistance 会判成「无法比较」。 */
const fpBytes = (seed) => Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 37 + seed * 91) % 251));
const FPA = fpBytes(1).toString('base64');
const FPB = fpBytes(4).toString('base64');
const IMG = { chatKey: KEY, chatType: 'group', target: '收藏表情测试', nickname: '群友1', text: '[图片]', kind: 'image', y: 300, messageId: 'm2' };
const OLD = { chatKey: KEY, chatType: 'group', target: '收藏表情测试', nickname: '群友1', text: '[图片]', kind: 'image', y: 100, messageId: 'm1' };
const SELF = { ...IMG, fromSelf: true, messageId: 'm3', y: 500 };

const seedChat = () => {
  engine.currentChatKey = KEY;
  const chat = engine.chatState(KEY);
  chat.messages = [OLD, IMG, SELF];
  chat.collectBlockedUntil = 0;
  chat.collectBlockedReason = '';
  return chat;
};

/* ----------------------- 1. 拒绝路径 ----------------------- */
seedChat();
engine.currentChatKey = '';
let r = await engine.stickerToolCollect({});
check('没有正在回复的会话 → 拒绝', r.ok === false && /没有正在回复/.test(r.error), JSON.stringify(r));

seedChat();
engine.client = null;
r = await engine.stickerToolCollect({});
check('驱动没接 → 拒绝', r.ok === false && /驱动/.test(r.error), JSON.stringify(r));

seedChat();
engine.client = { collectSticker: async () => ({ added: true }), scanEmoji: async () => ({ items: [] }) };
const chat = engine.chatState(KEY);
chat.messages = [SELF, { ...IMG, kind: 'text', messageId: 'm9' }];
r = await engine.stickerToolCollect({});
check('只有自己发的 / 纯文本 → 拒绝', r.ok === false && /没看到/.test(r.error), JSON.stringify(r));

/* ----------------------- 2. 成功路径 ----------------------- */
seedChat();
const calls = [];
let seq = 0;
engine.client = {
  collectSticker: async (args) => {
    calls.push(args);
    seq += 1;
    return { added: true, hash: `newhash0${seq}`, bytes: 4000 + seq, elapsedMs: 18000, via: 'invoke' };
  },
  scanEmoji: async () => ({
    dir: '/tmp/fake-emoji',
    items: [
      { id: 'newhash01', file: 'newhash01.jpg', bytes: 4001, fp: FPA },
      { id: 'newhash02', file: 'newhash02.jpg', bytes: 4002, fp: FPB },
    ],
  }),
  /* 判据是「我的收藏」面板：两张都在，标题来自面板格子。 */
  listStickers: async () => ({ panel: 2, partial: 0, items: [{ title: '新图', fp: FPA }, { title: '第二张', fp: FPB }] }),
};
store.state.stickers = { items: [], total: 0, dir: '' };
r = await engine.stickerToolCollect({});
check('成功收进来', r.ok === true && r.hash === 'newhash01', JSON.stringify(r));
check('传了最近一条图的 y', calls.at(-1)?.rowY === 300, JSON.stringify(calls.at(-1)));
check('收完并进了表情库', store.listStickers().some((item) => item.hash === 'newhash01') === true);
check('返回了库里的标题', r.title === '新图', JSON.stringify(r));
check('面板已刷新', r.panel === 2, JSON.stringify(r));
check('没含义时 needsDesc 为真', r.needsDesc === true, JSON.stringify(r));
check('成功不留冷却', !engine.chatState(KEY).collectBlockedUntil);
check('日志写了收藏', logs.some((line) => /收藏了一张表情/.test(line)), logs.slice(-3).join(' | '));

/* ----------------------- 3. 不再有次数/间隔限制 ----------------------- */
r = await engine.stickerToolCollect({});
check('同一轮紧接第二张也允许（没有每轮/每小时/间隔限制）', r.ok === true && calls.length === 2, JSON.stringify(r));

/* ----------------------- 4. messageId 指定旧图 ----------------------- */
seedChat();
calls.length = 0;
r = await engine.stickerToolCollect({ messageId: 'm1' });
check('指定 messageId 时收那一张', r.ok === true && calls.at(-1)?.rowY === 100, JSON.stringify(calls.at(-1)));

/* ----------------------- 5. 失败与冷却分档 ----------------------- */
seedChat();
engine.client = {
  collectSticker: async () => ({ added: false, reason: '菜单点到了，但表情目录里没有出现新文件', elapsedMs: 20000 }),
  scanEmoji: async () => ({ items: [] }),
};
r = await engine.stickerToolCollect({});
check('点了但面板里没新图 → 失败且说清原因', r.ok === false && /我的收藏」里没有新增/.test(r.error), JSON.stringify(r));
let blocked = engine.chatState(KEY).collectBlockedUntil - Date.now();
check('点了却没进库 → 冷却接近 1 分钟', blocked > 50_000 && blocked <= 60_000, String(blocked));
r = await engine.stickerToolCollect({});
check('冷却期内再收 → 直接拒绝（不再空等 30 秒）', r.ok === false && /收藏先缓一缓/.test(r.error), JSON.stringify(r));

seedChat();
engine.client = {
  collectSticker: async () => ({ added: false, reason: '右键菜单里没有「添加到表情」', elapsedMs: 200 }),
  scanEmoji: async () => ({ items: [] }),
};
r = await engine.stickerToolCollect({});
blocked = engine.chatState(KEY).collectBlockedUntil - Date.now();
check('菜单项缺失 → 冷却接近 10 分钟', r.ok === false && blocked > 590_000 && blocked <= 600_000, String(blocked));

seedChat();
engine.client = {
  collectSticker: async () => ({ added: false, reason: '没定位到这条消息里的图', elapsedMs: 300 }),
  scanEmoji: async () => ({ items: [] }),
};
r = await engine.stickerToolCollect({});
blocked = engine.chatState(KEY).collectBlockedUntil - Date.now();
check('定位不到图 → 冷却接近 60 秒', r.ok === false && blocked > 50_000 && blocked <= 60_000, String(blocked));

/* ----------------------- 5.1 冷却后成功会清掉它 ----------------------- */
engine.chatState(KEY).collectBlockedUntil = 0;
engine.client = {
  collectSticker: async () => ({ added: true, hash: 'newhash02', bytes: 4002, elapsedMs: 16000 }),
  scanEmoji: async () => ({ dir: '/tmp/fake-emoji', items: [{ hash: 'newhash02', file: 'newhash02.jpg', bytes: 4002, fp: 'b'.repeat(64), title: '' }] }),
};
r = await engine.stickerToolCollect({});
check('冷却结束后能再收，且成功后清掉冷却', r.ok === true && !engine.chatState(KEY).collectBlockedUntil, JSON.stringify(r));

/* ----------------------- 6. 驱动抛错 ----------------------- */
seedChat();
engine.client = { collectSticker: async () => { throw new Error('QQNT 驱动未运行'); }, scanEmoji: async () => ({ items: [] }) };
r = await engine.stickerToolCollect({});
check('驱动抛错 → 带上原因', r.ok === false && /收藏失败/.test(r.error), JSON.stringify(r));

/* ----------------------- 7. 配置里不再有 sticker.collect ----------------------- */
{
  const cfg = sanitizeConfig({ sticker: { collect: { enabled: false, maxPerTurn: 9, maxPerHour: 99, minGapMs: -5 } } });
  check('sanitize 不再生成 sticker.collect', cfg.sticker.collect === undefined, JSON.stringify(cfg.sticker.collect));
  check('旧配置里的 sticker.collect 不影响表情开关', cfg.sticker.enabled === true && cfg.sticker.sendProbability === undefined);
  const defaults = sanitizeConfig({});
  check('默认配置里没有 sticker.collect', defaults.sticker.collect === undefined);
}

/* ----------------------- 8. 会话工具接线 ----------------------- */
{
  const registered = new Map();
  const agentCtx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition);
        return () => {};
      },
      definitions: () => [],
      restrict: () => {},
    },
    effect(fn) { fn(); },
    get: () => null,
  };
  const toolCalls = [];
  const session = new SessionChat({
    getAgents: () => null,
    store: { config: {}, state: {} },
    stickerTools: {
      list: async () => ({ total: 0, items: [] }),
      send: async () => ({ ok: false, error: '测试里不发' }),
      collect: async (args) => {
        toolCalls.push(args);
        return { ok: true, hash: 'newhash01', title: '收好了', desc: '熊猫头说「你正常点我害怕」' };
      },
    },
    log: () => {},
  });
  session.registerStickerTools(agentCtx);
  check('注册了 qq_sticker_collect', registered.has('qq_sticker_collect'));
  const tool = registered.get('qq_sticker_collect');
  check('工具说明不再写每轮一张', !/每轮最多一张/.test(tool.description), tool.description);
  const output = await tool.execute({ messageId: 'm1' });
  check('execute 转给桥', toolCalls.length === 1 && toolCalls[0].messageId === 'm1', JSON.stringify(toolCalls));
  const rendered = JSON.stringify(tool.output.render(null, output));
  check('render 说人话并带上含义', /已收进表情库/.test(rendered) && /熊猫头/.test(rendered), rendered);
  const renderedNoDesc = JSON.stringify(tool.output.render(null, { ok: true, hash: 'h', title: '收好了' }));
  check('含义还没识别出来时如实说', /含义识别中/.test(renderedNoDesc), renderedNoDesc);
}

/* ----------------------- 9. 唤醒包提到收藏工具 ----------------------- */
{
  store.config.sticker.enabled = true;
  store.state.stickers = { items: [{ hash: 'aaa111', title: '笑', fp: 'a'.repeat(64), enabled: true, desc: '笑', mood: '开心', tags: [], contexts: [] }], total: 1 };
  const packet = engine.wakePacket(KEY, IMG, '', { ok: true, asked: false });
  check('固定规则提到 qq_sticker_collect', /qq_sticker_collect/.test(FIXED_RULES));
  check('唤醒包不再写「每轮最多一张」', !/每轮最多一张/.test(packet));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
