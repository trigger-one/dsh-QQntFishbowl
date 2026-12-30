/**
 * 发送安全回归（审计 A01/A15/A16/A19/A20）：
 *   1. 目标绑定：回复/任务/手动发送都按聊天 key 校验实时窗口，不拿 status.chat 当目标；
 *      窗口切到别的会话、类型未知/不符、账号切换中 → 拒绝而不是发错。
 *   2. 发送结果三值：未发送（可重试）/ 已提交但不确定（绝不重试）/ 已发送；
 *      编码替换、原文核验失败不再被误判成“没发出去”。
 *   3. 表情发送走同一套 guard；已点击但无法确认时不重发。
 *   4. 延迟 UIA 操作（whois / 看图 / 收藏）把聊天上下文带给驱动；上下文已变不记失败冷却。
 *   5. qq_say / qq_sticker_send 的 render 会把不确定态和提醒讲给模型听。
 * Run: node tests/send-safety-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-send-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');
const { SessionChat } = await import('../lib/session.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
  }
};
function makeEngine({ status, sendText, sendSticker, whois, readTimeline, collectSticker, locateImage, captureImage } = {}) {
  const store = new BotStore();
  store.config.qqnt.testChat = '';
  store.config.quiet.enabled = false;
  store.config.quiet.peak.enabled = false;
  store.config.debug.dryRun = false;
  const logs = [];
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (kind, text) => logs.push(`[${kind}] ${text}`),
  });
  const base = { connected: true, running: true, chat: '群A', chatKind: 'group' };
  engine.attachClient({
    connected: true,
    running: true,
    status: status ?? (() => base),
    ...(sendText ? { sendText } : {}),
    ...(sendSticker ? { sendSticker } : {}),
    ...(whois ? { whois } : {}),
    ...(readTimeline ? { readTimeline } : {}),
    ...(collectSticker ? { collectSticker } : {}),
    ...(locateImage ? { locateImage } : {}),
    ...(captureImage ? { captureImage } : {}),
  });
  return { engine, store, logs };
}

const KEY_A = 'g:群A';
const msgA = (text = '在吗') => ({
  chatKey: KEY_A,
  chatType: 'group',
  groupId: '群A',
  target: '群A',
  nickname: '群友1',
  userId: '10001',
  text,
  kind: 'text',
  atSelf: false,
});

/* ============================ 1. 目标绑定 ============================ */

/* 1.1 窗口切到群 B 时，群 A 的 qq_say 必须拒绝（A01 的核心场景） */
{
  const calls = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群B', chatKind: 'group' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  const r = await engine.sayInTurn({ messages: ['这句是给群A的'] }, KEY_A);
  check('窗口在群B时，群A的发言被拒', r.ok === false && calls.length === 0, JSON.stringify(r));
  check('拒绝原因说清目标与当前窗口', /群A/.test(r.error) && /群B/.test(r.error), r.error);
  check('拒绝结果是 not_sent + 可重试', r.delivery === 'not_sent' && r.retryable === true, JSON.stringify({ delivery: r.delivery, retryable: r.retryable }));
}

/* 1.1b 轮询还没追上、但实时窗口确实回到了目标：允许刷新一次后正常发送 */
{
  const calls = [];
  let liveChat = '群B';
  let refreshes = 0;
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: liveChat, chatKind: 'group' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  engine.client.refreshState = async () => {
    refreshes += 1;
    liveChat = '群A';
    return engine.client.status();
  };
  const r = await engine.sayInTurn({ messages: ['轮询慢了一拍，实时窗口已在群A'] }, KEY_A);
  check('缓存过期但实时窗口已回到目标 → 刷新后正常发送', r.ok === true && refreshes === 1 && calls.length === 1 && calls[0][1] === '群A', JSON.stringify({ r, refreshes, calls: calls.length }));
}
{
  const calls = [];
  let refreshes = 0;
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群B', chatKind: 'group' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  engine.client.refreshState = async () => {
    refreshes += 1;
    return engine.client.status();
  };
  const r = await engine.sayInTurn({ messages: ['刷新后窗口仍在群B'] }, KEY_A);
  check('刷新后窗口仍是群B → 仍然拒绝', r.ok === false && refreshes === 1 && calls.length === 0 && /群B/.test(r.error ?? ''), JSON.stringify({ r, refreshes }));
}

/* 1.2 缓存里的 chat.title 过期也不能把目标带偏：目标来自本轮 chatKey */
{
  const calls = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群A', chatKind: 'group' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  const chat = engine.chatState(KEY_A);
  chat.title = '上一轮缓存里的旧名字';
  const r = await engine.sayInTurn({ messages: ['按 key 发到群A'] }, KEY_A);
  check('目标取本轮 chatKey，不取过期缓存', r.ok === true && calls.length === 1 && calls[0][1] === '群A', JSON.stringify(calls[0]?.slice(0, 3)));
  check('发送时把 chatKey 交给 transport', calls[0]?.[3]?.chatKey === KEY_A, JSON.stringify(calls[0]?.[3]));
}

/* 1.3 类型未知（A19）拒绝发送；类型不符也拒绝 */
{
  const calls = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群A', chatKind: 'unknown' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  const r = await engine.sayInTurn({ messages: ['类型不明别发'] }, KEY_A);
  check('类型 unknown 时拒绝发送', r.ok === false && calls.length === 0 && /类型|无法识别/.test(r.error), JSON.stringify(r));
}
{
  const calls = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群A', chatKind: 'private' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  const r = await engine.sayInTurn({ messages: ['群聊回复不能发进私聊'] }, KEY_A);
  check('群/私聊类型不符时拒绝发送', r.ok === false && calls.length === 0 && /类型/.test(r.error), JSON.stringify(r));
}

/* 1.4 账号切换中直接拒发 */
{
  const calls = [];
  const { engine } = makeEngine({
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  engine.beginAccountSwitch('切换账号');
  const r = await engine.sayInTurn({ messages: ['切换中不发'] }, KEY_A);
  check('账号切换中 qq_say 被拒', r.ok === false && calls.length === 0 && /切换/.test(r.error), JSON.stringify(r));
}

/* 1.5 手动 /send：目标与当前窗口不一致时抛错，不猜目标 */
{
  const calls = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群A', chatKind: 'group' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true, delivery: 'sent', submitted: true, confirmed: true };
    },
  });
  let error = null;
  try {
    await engine.say({ chatType: 'group', target: '群B', text: '手动发错目标' });
  } catch (e) {
    error = e;
  }
  check('手动发送目标不符 → 抛错且不发', Boolean(error) && /不一致/.test(error.message) && calls.length === 0, error?.message);
  const ok = await engine.say({ chatType: 'group', target: '群A', text: '手动发当前群' });
  check('手动发送目标一致 → 正常发出', ok.ok === true && calls.length === 1 && calls[0][1] === '群A', JSON.stringify(ok));
}
{
  const calls = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群A', chatKind: 'unknown' }),
    sendText: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  let error = null;
  try {
    await engine.say({ chatType: 'group', target: '群A', text: 'x' });
  } catch (e) {
    error = e;
  }
  check('手动发送遇到 unknown 类型也拒绝', Boolean(error) && calls.length === 0 && /类型|无法识别/.test(error.message), error?.message);
}

/* 1.6 定时任务：生成期间用户切走，就拒绝发送，不把群A的播报发进群B */
{
  const sent = [];
  const live = { chat: '群A', kind: 'group' };
  const { engine } = makeEngine({
    status: () => ({ connected: true, running: true, chat: live.chat, chatKind: live.kind }),
    sendText: async (...args) => {
      sent.push(args);
      return { ok: true };
    },
  });
  engine.lookup = async () => ({ text: '', query: '', error: '' });
  engine.complete = async () => {
    live.chat = '群B'; // 用户在这期间切到了另一个群
    return '早安，今天也要加油';
  };
  const result = await engine.runTask({ id: 't-send-guard', label: '早安', time: '08:00', prompt: '说早安', enabled: true, days: [] }, {});
  check('任务生成期间切群 → 一条都不发', result.ok === false && sent.length === 0, JSON.stringify({ result, sent }));
  check('任务结果说明目标与窗口不一致', /群A/.test(result.error ?? '') && /群B/.test(result.error ?? ''), result.error);
  check('任务结果 delivery=not_sent', result.delivery === 'not_sent', JSON.stringify(result));
}
/* 1.7 类型未知时任务连模型都不该白跑：taskBlocker 直接跳过 */
{
  const sent = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, running: true, chat: '群A', chatKind: 'unknown' }),
    sendText: async (...args) => {
      sent.push(args);
      return { ok: true };
    },
  });
  engine.lookup = async () => ({ text: '', query: '', error: '' });
  engine.complete = async () => '不该生成的内容';
  const result = await engine.runTask({ id: 't-unknown', label: '任务', time: '08:00', prompt: '说早安', enabled: true, days: [] }, {});
  check('unknown 类型下任务直接跳过', result.ok === false && result.skipped === true && sent.length === 0 && /无法识别/.test(result.error ?? ''), JSON.stringify(result));
}

/* ============================ 2. 发送结果三值 ============================ */

/* 2.1 驱动返回：已提交但聊天记录没确认 + 编码替换 → 视为已发送，绝不重试 */
{
  let calls = 0;
  const { engine, store } = makeEngine({
    sendText: async () => {
      calls += 1;
      return {
        ok: true,
        delivery: 'uncertain',
        submitted: true,
        confirmed: false,
        encodeReplaced: true,
        error: '已按下回车提交，但聊天记录里暂未看到这条消息（可能渲染慢）；请勿重复发送',
        warnings: ['已按下回车提交，但聊天记录里暂未看到这条消息（可能渲染慢）；请勿重复发送'],
      };
    },
  });
  const sentBefore = store.state.stats.sent;
  const r = await engine.sayInTurn({ messages: ['早上好呀～Ciallo 😀'] }, KEY_A);
  check('已提交但未确认 → ok=true 防重发', r.ok === true && r.count === 1 && calls === 1, JSON.stringify({ r, calls }));
  check('结果带 delivery=uncertain / uncertain=true', r.delivery === 'uncertain' && r.uncertain === true && r.retryable === false, JSON.stringify(r));
  check('提醒保留“请勿重复发送”', (r.warnings ?? []).some((line) => /请勿重复发送|暂未看到/.test(line)), JSON.stringify(r.warnings));
  check('已提交的条数照常记账（避免模型以为没发）', store.state.stats.sent === sentBefore + 1, `${sentBefore} -> ${store.state.stats.sent}`);
}

/* 2.2 驱动明确报 target_mismatch / 草稿 → not_sent，可重试，不记账 */
{
  let calls = 0;
  const { engine, store } = makeEngine({
    sendText: async () => {
      calls += 1;
      return { ok: false, delivery: 'not_sent', submitted: false, error: '未发送：QQ 输入框里有尚未发送的草稿', code: 'editor_has_draft', retryable: true };
    },
  });
  const sentBefore = store.state.stats.sent;
  const r = await engine.sayInTurn({ messages: ['会被草稿挡住'] }, KEY_A);
  check('驱动明确未发 → ok=false 且可重试', r.ok === false && r.delivery === 'not_sent' && r.retryable === true && calls === 1, JSON.stringify(r));
  check('未发送不记 sent', store.state.stats.sent === sentBefore, `${sentBefore} -> ${store.state.stats.sent}`);
  check('未发送记 errors', store.state.stats.errors >= 1, String(store.state.stats.errors));
}

/* 2.3 请求超时/断流（可能已经按了回车）→ 按 uncertain 处理，不重试 */
{
  let calls = 0;
  const { engine } = makeEngine({
    sendText: async () => {
      calls += 1;
      throw new Error('驱动响应超时（send）');
    },
  });
  const r = await engine.sayInTurn({ messages: ['超时也算提交过'] }, KEY_A);
  check('超时按已提交不确定处理', r.ok === true && r.delivery === 'uncertain' && r.uncertain === true && calls === 1, JSON.stringify(r));
  check('超时结果标记不可重试', r.retryable === false, JSON.stringify(r));
}

/* 2.4 明确的前置失败（驱动没运行）→ not_sent */
{
  let calls = 0;
  const { engine } = makeEngine({
    sendText: async () => {
      calls += 1;
      throw new Error('QQNT 驱动未运行');
    },
  });
  const r = await engine.sayInTurn({ messages: ['驱动没运行'] }, KEY_A);
  check('驱动未运行 → not_sent', r.ok === false && r.delivery === 'not_sent' && r.retryable === true && calls === 1, JSON.stringify(r));
}

/* 2.5 一条不确定后，后面的条数不再继续发（避免叠在无法核对的消息上） */
{
  let calls = 0;
  const { engine } = makeEngine({
    sendText: async () => {
      calls += 1;
      return { ok: true, delivery: 'uncertain', submitted: true, confirmed: false, error: '无法确认' };
    },
  });
  const r = await engine.sayInTurn({ messages: ['第一条', '第二条', '第三条'] }, KEY_A);
  check('不确定后停止后续发送', calls === 1 && r.count === 1 && r.uncertain === true, JSON.stringify({ calls, r }));
  check('提醒里说明后面的没继续发', (r.warnings ?? []).some((line) => /后面的内容没有继续发/.test(line)), JSON.stringify(r.warnings));
}

/* 2.6 旧 transport（只 resolve / {ok:true}）保持兼容，按已发送处理 */
{
  const { engine } = makeEngine({ sendText: async () => undefined });
  const r = await engine.sayInTurn({ messages: ['旧接口成功'] }, KEY_A);
  check('旧 transport 返回 undefined → 视为已发送', r.ok === true && r.delivery === 'sent' && r.count === 1, JSON.stringify(r));
}

/* 2.7 发送期间开始账号切换：旧通道结果不得写进新账号状态 */
{
  let committed = false;
  const { engine, store } = makeEngine({
    sendText: async () => {
      engine.beginAccountSwitch('切换中');
      committed = true;
      return { ok: true, delivery: 'sent', submitted: true, confirmed: true };
    },
  });
  store.state.stats.sent = 0;
  const r = await engine.sayInTurn({ messages: ['切换时在途的消息'] }, KEY_A);
  check('切换期间提交的消息结果为 stale/uncertain', r.stale === true && r.delivery === 'uncertain' && r.uncertain === true && committed, JSON.stringify(r));
  check('旧通道结果不写入新账号统计', store.state.stats.sent === 0, String(store.state.stats.sent));
  check('结果说明账号切换、请勿重发', /账号|切换/.test(r.error ?? '') && r.retryable === false, r.error);
}

/* ============================ 3. 表情发送 ============================ */

const sticker = { hash: 'abc123', title: '守卫表情', fp: 'f'.repeat(64) };

/* 3.1 窗口切走：表情也不点 */
{
  const clicks = [];
  const { engine } = makeEngine({
    status: () => ({ connected: true, chat: '群B', chatKind: 'group' }),
    sendSticker: async (...args) => {
      clicks.push(args);
      return { ok: true };
    },
  });
  const details = {};
  const ok = await engine.sendSticker(KEY_A, sticker, { details });
  check('窗口在群B时不点表情', ok === false && clicks.length === 0, JSON.stringify({ ok, details }));
  check('表情拒绝原因是目标不符', details.code === 'target_mismatch' && /群A/.test(details.error ?? ''), JSON.stringify(details));
}

/* 3.2 已点击但无法确认 → 不重试，返回 true + 不确定；qq_sticker_send 如实说明 */
{
  let clicks = 0;
  const store = new BotStore();
  store.config.sticker.enabled = true;
  store.config.sticker.maxPerTurn = 3;
  store.config.quiet.enabled = false;
  store.config.quiet.peak.enabled = false;
  store.state.stickers = { items: [{ ...sticker, enabled: true, desc: '笑', tags: [], contexts: [] }], total: 1 };
  const logs = [];
  const engine = new ChatEngine({ store, getLlm: () => null, getDefaultSelection: () => null, log: (kind, text) => logs.push(`[${kind}] ${text}`) });
  engine.attachClient({
    connected: true,
    status: () => ({ connected: true, chat: '群A', chatKind: 'group' }),
    sendSticker: async () => {
      clicks += 1;
      throw Object.assign(new Error('已点击表情，但后续操作出错'), { delivery: 'uncertain', clicked: true, code: 'post_click_error' });
    },
  });
  engine.currentChatKey = KEY_A;
  const chat = engine.chatState(KEY_A);
  chat.messages = [msgA('发个表情')];
  // 没有可读时间线时，不验证“有没有进聊天记录”；这里直接模拟“6 秒没看到”。
  engine.waitPictureCount = async () => false;
  const result = await engine.stickerToolSend({ id: sticker.hash });
  check('点击后出错只点一次（不重发）', clicks === 1, `clicks=${clicks}`);
  check('结果 ok=true 但标记 uncertain', result.ok === true && result.uncertain === true && result.delivery === 'uncertain', JSON.stringify(result));
  check('提醒模型不要重发', /请勿重复发送/.test(result.warning ?? ''), result.warning);
  check('日志保留“已点击发送…不再重发”', logs.some((line) => /没在聊天记录里看到|不再重发/.test(line)), logs.slice(-3).join(' | '));
}

/* 3.3 明确没点出去（not_sent）才允许重试一次；两次都没点出去就如实失败 */
{
  let clicks = 0;
  const { engine } = makeEngine({
    sendSticker: async () => {
      clicks += 1;
      return { ok: false, clicked: false, delivery: 'not_sent', error: '面板没有打开', code: 'panel_not_open', retryable: true };
    },
  });
  const details = {};
  const ok = await engine.sendSticker(KEY_A, sticker, { details });
  check('明确没点出去 → 重试一次后失败', ok === false && clicks === 2 && details.delivery === 'not_sent', JSON.stringify({ ok, clicks, details }));
}
{
  let clicks = 0;
  let pictures = 0;
  const { engine } = makeEngine({
    sendSticker: async () => {
      clicks += 1;
      if (clicks === 1) return { ok: false, clicked: false, delivery: 'not_sent', error: '面板没有打开', retryable: true };
      pictures += 1;
      return { ok: true, clicked: true, submitted: true, delivery: 'sent', title: sticker.title };
    },
    readTimeline: async () => ({ items: Array.from({ length: pictures }, () => ({ self: true, kind: 'image' })) }),
  });
  const details = {};
  const ok = await engine.sendSticker(KEY_A, sticker, { details });
  check('第一次没点出去、第二次成功 → 只点两次', ok === true && clicks === 2 && details.delivery === 'sent', JSON.stringify({ ok, clicks, details }));
}

/* ============================ 4. 延迟 UIA 操作带上下文 ============================ */

/* 4.1 whois 带目标聊天；上下文变化不写失败冷却 */
{
  let args = null;
  const { engine, store } = makeEngine({
    whois: async (name, options) => {
      args = { name, ...options };
      throw Object.assign(new Error('会话已切换，已取消识别发送人'), { code: 'target_mismatch' });
    },
  });
  store.state.whoisMiss = {};
  const ident = await engine.identifySender({ ...msgA('你好'), nickname: '新来的', y: 120 });
  check('whois 调用带 target/chatType/y', args?.target === '群A' && args?.chatType === 'group' && args?.y === 120, JSON.stringify(args));
  check('whois 上下文变化 → 不缓存失败', ident.name === '新来的' && !store.state.whoisMiss?.[KEY_A]?.['新来的'], JSON.stringify(store.state.whoisMiss));
}

/* 4.2 看图：locateImage / captureImage 带目标聊天与行位置 */
{
  const calls = [];
  const { engine } = makeEngine({
    locateImage: async (options) => {
      calls.push({ kind: 'locate', ...options });
      return { rect: { x: 10, y: 200, w: 320, h: 240 }, y: options.y };
    },
    captureImage: async (rect, options) => {
      calls.push({ kind: 'capture', rect, ...options });
      return { data: Buffer.alloc(80, 7), width: 320, height: 240 };
    },
  });
  engine.config.auto.readImages = true;
  engine.config.auto.preferOriginalImage = false;
  engine.visionSupported = async () => true;
  engine.getAttachments = () => ({ saveImage: async () => ({ id: 'att-1' }) });
  const images = await engine.collectImages({ ...msgA('[图片]'), kind: 'image', messageId: 'm1', y: 300, rect: null });
  const locate = calls.find((c) => c.kind === 'locate');
  const capture = calls.find((c) => c.kind === 'capture');
  check('locateImage 带目标上下文', locate?.target === '群A' && locate?.chatType === 'group' && locate?.y === 300, JSON.stringify(locate));
  check('captureImage 带行位置与目标上下文', capture?.y === 300 && capture?.target === '群A' && capture?.chatType === 'group', JSON.stringify(capture));
  check('图片照常保存', images.length === 1 && images[0].id === 'att-1', JSON.stringify(images));
}

/* 4.3 收藏表情：带上下文；上下文已变不设冷却 */
{
  const collected = [];
  const { engine } = makeEngine({
    readTimeline: async () => ({ items: [] }),
    collectSticker: async (args) => {
      collected.push(args);
      return { added: false, code: 'target_mismatch', reason: '会话已切换，已取消收藏' };
    },
  });
  engine.currentChatKey = KEY_A;
  const chat = engine.chatState(KEY_A);
  chat.messages = [{ ...msgA('[图片]'), kind: 'image', y: 300, messageId: 'm1' }];
  const r = await engine.stickerToolCollect({});
  check('collectSticker 带 target/chatType', collected[0]?.target === '群A' && collected[0]?.chatType === 'group', JSON.stringify(collected[0]));
  check('上下文切换不算收藏失败、不设冷却', r.ok === false && /会话已切换/.test(r.error ?? '') && !chat.collectBlockedUntil, JSON.stringify({ r, blocked: chat.collectBlockedUntil }));
}

/* ============================ 5. 模型看到的工具输出 ============================ */

{
  const registered = new Map();
  const agentCtx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition);
        return () => {};
      },
    },
    effect(fn) {
      fn();
    },
    get: () => null,
  };
  const session = new SessionChat({
    getAgents: () => null,
    store: { config: {}, state: {} },
    talkTools: {
      say: async () => ({
        ok: true,
        count: 1,
        sent: ['在的'],
        delivery: 'uncertain',
        uncertain: true,
        warnings: ['已按下回车，但聊天记录里暂时没看到这条消息（可能渲染/同步慢，或发送失败）；请勿重复发送'],
        chat: '群A',
      }),
      wait: async () => ({}),
      sleep: async () => ({ ok: true }),
    },
    stickerTools: {
      list: async () => ({ total: 0, items: [] }),
      send: async () => ({
        ok: true,
        title: '笑',
        id: 'abc123',
        delivery: 'uncertain',
        uncertain: true,
        warning: '已点击发送，但无法确认是否送达；请勿重复发送',
      }),
      collect: async () => ({ ok: true }),
    },
    log: () => {},
  });
  session.registerTalkTools(agentCtx);
  session.registerStickerTools(agentCtx);

  const say = registered.get('qq_say');
  const uncertainRender = say.output.render({}, await say.execute({ messages: ['在的'] }))[0].text;
  check('qq_say render 说明不确定、勿重发', /已发出 1 条/.test(uncertainRender) && /无法完全确认/.test(uncertainRender) && /请勿重复发送/.test(uncertainRender), uncertainRender);
  const notSentRender = say.output.render({}, { ok: false, error: '未发送：QQ 当前打开的是「群B」', delivery: 'not_sent', retryable: true })[0].text;
  check('qq_say render 保留没发出去的原因', /没发出去/.test(notSentRender) && /群B/.test(notSentRender), notSentRender);
  const hardFailRender = say.output.render({}, { ok: false, error: '结果未知', delivery: 'uncertain', retryable: false })[0].text;
  check('qq_say render 对不可重试的失败提醒别重发', /请勿直接重发|不要直接重发/.test(hardFailRender), hardFailRender);

  const stickerSend = registered.get('qq_sticker_send');
  const stickerRender = stickerSend.output.render({}, await stickerSend.execute({ id: 'abc123' }))[0].text;
  check('qq_sticker_send render 说明不确定、勿重发', /已点击发送/.test(stickerRender) && /无法确认/.test(stickerRender) && /请勿重复发送/.test(stickerRender), stickerRender);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
