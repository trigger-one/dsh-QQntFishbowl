/**
 * Quoted-message regression:
 * - the driver/record shape normalizes to { sender, text, kind, rect, self };
 * - quoted originals stay before the reply and carry source/media/@target text;
 * - quote changes count as new messages, but never become part of the current body;
 * - the quote is carried through prompt, wake packet, inbox, transcript and history search.
 * Run: node quote-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeQuote, formatQuote, withQuote, extractMentions, quoteIsSelf, QUOTE_KINDS } from '../lib/quote.js';
import { QqntUiClient } from '../lib/qqnt.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-quote-'));
process.env.DSH_HOME = tmp;
const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');
const { SessionChat } = await import('../lib/session.js');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
};
const unionBranches = (schema) => (Array.isArray(schema?.oneOf) ? schema.oneOf : []);
const quoteObjectSchema = (schema) => unionBranches(schema).find((branch) => branch?.type === 'object');
const nullableUnion = (schema) => unionBranches(schema).some((branch) => branch?.type === 'null');

// 1) Normalized quote shape and the split quote-original / reply representation.
{
  const raw = {
    sender: ' 老友 ',
    text: '第一行\n第二行',
    kind: 'image',
    rect: { x: 10.2, y: 20.6, w: 80, h: 90 },
    self: true,
  };
  const q = normalizeQuote(raw);
  check('quote normalizes sender/text/kind', q.sender === '老友' && q.text === '第一行 第二行' && q.kind === 'image', JSON.stringify(q));
  check('quote does not mutate raw record', raw.text === '第一行\n第二行' && raw.sender === ' 老友 ');
  check('quote has exactly five fields', JSON.stringify(Object.keys(q)) === '["sender","text","kind","rect","self"]', JSON.stringify(q));
  check('quote normalizes rect and keeps self flag', q.rect.x === 10 && q.rect.y === 21 && q.rect.w === 80 && q.rect.h === 90 && q.self === true, JSON.stringify(q));
  const groupOpts = { chatType: 'group', chatLabel: '引用测试群', selfName: '蓝色大肥鱼' };
  const formatted = formatQuote(q, groupOpts);
  check(
    'formatQuote names source and splits original from reply',
    formatted === '【引用原文】来自 你（老友）（群聊「引用测试群」） 的图片：\n第一行 第二行\n（这是你自己之前发出的图片，模型无法查看这张被引用原图的内容。）',
    formatted,
  );
  check('withQuote puts quote before reply', withQuote('正文', q, groupOpts) === `${formatted}\n【回复】正文`, JSON.stringify(withQuote('正文', q, groupOpts)));
  check('withQuote does not add an empty line', withQuote('正文', null) === '正文' && withQuote('正文', {}) === '正文');
  check(
    'withQuote handles empty body',
    withQuote('', { sender: '甲', text: '原文', kind: 'text' }) === '【引用原文】来自 甲：原文\n【回复】（这条回复没有附带文字）',
  );
  check('quote rejects empty/non-object values', normalizeQuote(null) === null && normalizeQuote('x') === null && normalizeQuote({}) === null);
  check('quote kind is allowlisted', QUOTE_KINDS.length === 4 && normalizeQuote({ sender: '甲', text: 'x', kind: 'video' }).kind === 'text');
  check('quote media fallback text', normalizeQuote({ sender: '甲', kind: 'file' }).text === '[文件]' && normalizeQuote({ sender: '甲', kind: 'sticker' }).text === '[表情]');
  const long = normalizeQuote({ sender: '甲'.repeat(100), text: '长'.repeat(500), kind: 'text' });
  check('quote length is bounded', long.sender.length <= 80 && long.text.length <= 400 && long.text.endsWith('…'), `${long.sender.length}/${long.text.length}`);

  const quotedPic = { sender: '朋友', text: '[图片]', kind: 'image', rect: { x: 10, y: 20, w: 80, h: 90 }, self: false };
  const picNote = formatQuote(quotedPic, { chatType: 'group', chatLabel: '引用测试群', quoteImageNote: '一只橘色的小猫' });
  check(
    'quoted picture note follows quoted original',
    picNote.startsWith('【引用原文】来自 朋友（群聊「引用测试群」） 的图片：\n[图片]\n【引用原文里的图】一只橘色的小猫') && !picNote.includes('【回复】'),
    picNote,
  );
  const selfPic = formatQuote({ ...quotedPic, self: true }, { selfName: '蓝色大肥鱼', quoteImageNote: '不应描述' });
  check('self-quoted picture is not described', selfPic.includes('模型无法查看') && !selfPic.includes('不应描述') && !selfPic.includes('一只橘色的小猫'), selfPic);
  const friendFile = withQuote('', { sender: '朋友', text: 'DETAIL.md 42.79 KB', kind: 'file' }, groupOpts);
  check(
    'quoted file says it is not the model file and cannot be read',
    friendFile.includes('发出的文件：\nDETAIL.md 42.79 KB\n（这条被引用的文件消息是别人之前发出的，不是你自己发出的文件；当前的回复是在回复这条文件消息；模型无法查看文件内容，只能看到文件名、大小和发送者。）') &&
      friendFile.endsWith('【回复】（回复了上面的文件，没有附带文字）'),
    friendFile,
  );
  const selfFile = formatQuote({ sender: '蓝色大肥鱼', text: '[文件]', kind: 'file', self: true }, groupOpts);
  check('self-quoted file is labelled as the model file', selfFile.includes('这条被引用的文件消息是你自己之前发出的') && !selfFile.includes('不是你自己发出的文件'), selfFile);
  const replyFile = withQuote('@一梦 README.md 42.79 KB', { sender: '朋友', text: '原文', kind: 'text' }, {
    ...groupOpts,
    replyKind: 'file',
    replySpeaker: '好友甲',
    knownNames: ['一梦'],
  });
  check(
    'current file reply is labelled as the replyer file, not the quoted file',
    replyFile.includes('【回复】好友甲 用文件回复了上面的消息：\n@一梦 README.md 42.79 KB\n（这条文件 @ 了：@一梦）') &&
      replyFile.includes('这是回复者发出的文件，不是引用原文里的文件；模型无法查看文件内容，只能看到文件名、大小和回复关系。'),
    replyFile,
  );
  const publicFileReply = withQuote('README.md 42.79 KB', { sender: '朋友', text: '原文', kind: 'text' }, { ...groupOpts, replyKind: 'file' });
  check(
    'unaddressed group file reply is marked as a public file',
    publicFileReply.includes('这条文件没有 @ 特定的人，是公开给群聊所有人的文件。') && publicFileReply.includes('回复者 用文件回复了上面的消息'),
    publicFileReply,
  );
  check('file without a quote stays the default body', withQuote('@一梦 README.md 42.79 KB', null, { replyKind: 'file' }) === '@一梦 README.md 42.79 KB');
  const mentionFmt = formatQuote({ sender: '甲', text: '@一梦 @大鱼 看', kind: 'text' }, { knownNames: ['一梦', '大鱼'] });
  check('quoted mention targets are listed after the original', mentionFmt === '【引用原文】来自 甲：@一梦 @大鱼 看\n（原文@目标：@一梦 @大鱼）', mentionFmt);
  check(
    'mention extraction handles known names and punctuation fallback',
    JSON.stringify(extractMentions('@一梦 看下', ['一梦'])) === '["一梦"]' && JSON.stringify(extractMentions('@小明，看下', [])) === '["小明"]',
  );
  const replyWithPic = withQuote('哈哈', { sender: '朋友', text: '原图', kind: 'text' }, { imageNote: '一只趴着的小狗' });
  check('current reply picture stays out of the quoted original', replyWithPic === '【引用原文】来自 朋友：原图\n【回复】哈哈\n【这条回复里的图】一只趴着的小狗', replyWithPic);
}

// 2) qqnt poll: same current text with a different quote is a new message; a second identical one still counts.
{
  const events = [];
  const store = {
    config: { qqnt: { pollMs: 1000, testChat: '示例好友' }, auto: {} },
    state: { bot: { selfId: '' }, stats: {}, chats: {} },
    bumpStat() {},
    touchChat() {},
  };
  const client = new QqntUiClient({ store, log: () => {}, onEvent: (msg) => events.push(msg) });
  let timeline = [];
  client.request = async () => ({
    ok: true,
    state: { window: true, chat: { Title: '示例好友', Kind: 'private' }, self: '测试号' },
    items: timeline,
  });
  client.proc = { killed: false };
  client.paused = false;
  const msg = (quote) => ({ sender: '示例好友', text: '原话', self: false, kind: 'text', time: '20:00', rect: null, quote });
  const poll = async () => {
    events.length = 0;
    await client.poll();
    return events.length;
  };

  timeline = [msg({ sender: '甲', text: '旧引用', kind: 'text' })];
  check('quote baseline emits nothing', (await poll()) === 0);
  timeline = [...timeline, msg({ sender: '甲', text: '新引用', kind: 'text' })];
  check('changed quote emits a new message', (await poll()) === 1);
  check('polled message keeps quote separately', events[0]?.text === '原话' && events[0]?.kind === 'text' && events[0]?.quote?.text === '新引用', JSON.stringify(events[0]));
  timeline = [...timeline, msg({ sender: '甲', text: '新引用', kind: 'text' })];
  check('same body and same quote still emits again', (await poll()) === 1);
  check('no change emits nothing', (await poll()) === 0);
  timeline = [...timeline, msg(undefined)];
  await poll();
  check('missing quote becomes null', events[0]?.quote === null, JSON.stringify(events[0]?.quote));
}

// 3) Engine: decide / prompt / wake packet / inbox / wait / transcript / archive / history.
{
  const store = new BotStore();
  store.config.enabled = true;
  store.config.access.allowAll = true;
  store.config.quiet.peak.enabled = false;
  store.config.talk.wakeProbability = 0;
  store.config.talk.observeMs = 10;
  store.config.memory.enabled = true;
  const engine = new ChatEngine({ store, getLlm: () => null, getDefaultSelection: () => null, log: () => {} });
  const CHAT = 'g:引用测试群';
  const quote = { sender: '老友', text: '大鱼 暗号', kind: 'text' };
  const msg = {
    chatKey: CHAT,
    chatType: 'group',
    target: '引用测试群',
    groupId: '引用测试群',
    userId: '100001',
    nickname: '好友甲',
    text: '今天天气不错',
    kind: 'text',
    atSelf: false,
    quote,
    receivedAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
  };
  const chat = engine.chatState(CHAT);
  chat.lastMessageAt = Date.now() - 5_000;
  chat.phase = 'sleep';
  chat.sleepUntil = 0;

  const decision = engine.decide(msg, { state: chat });
  check('quote text does not trigger wake keywords', decision.reply === false, JSON.stringify(decision));
  const quotedSelf = {
    sender: store.config.persona.name,
    text: '[图片]',
    kind: 'image',
    rect: { x: 150, y: 894, w: 80, h: 80 },
    self: true,
  };
  const quoteSelfMsg = { ...msg, text: '\n [图片]', quote: quotedSelf };
  const quotedDecision = engine.decide(quoteSelfMsg, { state: chat });
  check(
    'quoting the bot itself wakes as a direct mention',
    quotedDecision.reply === true && quotedDecision.direct === true && /引用/.test(quotedDecision.reason || ''),
    JSON.stringify(quotedDecision),
  );
  check('quoteIsSelf finds the bot from the self flag', quoteIsSelf(quotedSelf, { selfName: '另一个昵称' }));
  check(
    'quoting the bot with no body text still wakes',
    engine.decide({ ...msg, text: '', quote: quotedSelf }, { state: chat }).reply === true,
  );
  store.config.talk.atMention = false;
  const quotedOff = engine.decide(quoteSelfMsg, { state: chat });
  check('turning off @/quote wake also disables quoted-self wake', quotedOff.reply === false, JSON.stringify(quotedOff));
  store.config.talk.atMention = true;
  check('empty text without a quote still does not wake', engine.decide({ ...msg, text: '', quote: null }, { state: chat }).reply === false);
  check(
    'a quote from somebody else does not wake by itself',
    engine.decide({ ...msg, quote: { sender: '老友', text: '普通聊天', kind: 'text', self: false } }, { state: chat }).reply === false,
  );
  chat.messages.push({ ...msg, fromSelf: false, uin: '100001' });
  const transcript = engine.transcript(chat, msg, { limit: 5, maxChars: 10_000 });
  const quotedLine = '【引用原文】来自 老友（群聊「引用测试群」）：大鱼 暗号\n【回复】今天天气不错';
  check('transcript includes quote line', transcript.includes(`好友甲(100001): ${quotedLine}`), transcript);
  const packet = engine.wakePacket(CHAT, msg, '');
  check('wake packet current message includes quote', packet.includes(`【刚才这条】好友甲(100001)：${quotedLine}`), packet.slice(0, 350));
  check('wake packet recent tail includes quote', packet.includes(`好友甲#100001：${quotedLine}`));
  const fileReplyMsg = { ...msg, kind: 'file', text: '@一梦 README.md 42.79 KB' };
  chat.messages[chat.messages.length - 1] = { ...fileReplyMsg, fromSelf: false, uin: '100001' };
  const fileTranscript = engine.transcript(chat, fileReplyMsg, { limit: 5, maxChars: 10_000 });
  check(
    'transcript renders a file reply as the replyer file with its @target',
    fileTranscript.includes('好友甲(100001): 【引用原文】来自 老友（群聊「引用测试群」）：大鱼 暗号\n【回复】好友甲 用文件回复了上面的消息：\n@一梦 README.md 42.79 KB\n（这条文件 @ 了：@一梦）')
      && fileTranscript.includes('这是回复者发出的文件，不是引用原文里的文件；模型无法查看文件内容，只能看到文件名、大小和回复关系。'),
    fileTranscript,
  );
  chat.messages[chat.messages.length - 1] = { ...msg, fromSelf: false, uin: '100001' };

  engine.noteInbound(CHAT, { seq: 1, name: '好友甲', uin: '100001', text: msg.text, quote, at: Date.now(), kind: 'text' });
  check('inbox entry carries quote', engine.takeInbox(CHAT)[0]?.quote?.text === '大鱼 暗号');

  store.config.talk.observeMs = 10;
  const keepalive = setInterval(() => {}, 1000);
  const waiting = engine.waitInTurn({ purpose: 'messages', timeoutMs: 1500, quietMs: 10 }, CHAT);
  await new Promise((resolve) => setTimeout(resolve, 30));
  engine.noteInbound(CHAT, { seq: 2, name: '好友甲', uin: '100001', text: msg.text, quote, at: Date.now(), kind: 'text' });
  const waited = await waiting;
  clearInterval(keepalive);
  check('waitInTurn newMessages carries quote', waited.newMessages?.[0]?.quote?.text === '大鱼 暗号', JSON.stringify(waited.newMessages));
  check('waitInTurn newMessages renders quote before reply', waited.newMessages?.[0]?.text === '【引用原文】来自 老友（群聊「引用测试群」）：大鱼 暗号\n【回复】今天天气不错', JSON.stringify(waited.newMessages));
  check('waitInTurn lastMessageUnfinished ignores quote question mark', waited.lastMessageUnfinished === false, String(waited.lastMessageUnfinished));

  const ep = engine.startEpisode(CHAT);
  engine.appendTranscript(CHAT, { ts: Date.now(), chat: CHAT, chatType: 'group', target: '引用测试群', dir: 'in', name: '好友甲', uin: '100001', kind: 'text', text: '正文里没有关键词', quote, episode: ep, episodeAt: Date.now() });
  engine.noteEpisodeSpeaker(CHAT, '好友甲');
  engine.noteEpisodeReply(CHAT);
  engine.appendTranscript(CHAT, { ts: Date.now(), dir: 'out', name: store.config.persona.name, uin: '', kind: 'text', text: '收到', episode: ep, episodeAt: Date.now() });
  engine.closeEpisode(CHAT, '测试收尾');
  const searched = engine.historySearch({ chatKey: CHAT, query: '暗号' });
  check('history search finds quote-only keyword', searched.hits.some((row) => row.quote?.text === '大鱼 暗号'), JSON.stringify(searched.hits));
  const rows = engine.historyEpisodes({ chatKey: CHAT, from: ep, to: ep });
  check('history episode rows keep quote', rows.rows.some((row) => row.quote?.text === '大鱼 暗号'), JSON.stringify(rows.rows));
  const registeredHistoryTools = [];
  const historySession = new SessionChat({
    getAgents: () => null,
    store,
    historyTools: {
      index: (args) => engine.historyIndex(args),
      episodes: (args) => engine.historyEpisodes(args),
      search: (args) => engine.historySearch(args),
    },
  });
  historySession.registerHistoryTools({ tools: { register: (def) => { registeredHistoryTools.push(def); return () => {}; } }, effect: (fn) => fn() });
  const episodeTool = registeredHistoryTools.find((def) => def.name === 'qq_history_episode');
  const searchTool = registeredHistoryTools.find((def) => def.name === 'qq_history_search');
  const episodeQuoteSchema = episodeTool?.output?.schema?.properties?.rows?.items?.properties?.quote;
  const searchQuoteSchema = searchTool?.output?.schema?.properties?.hits?.items?.properties?.quote;
  check(
    'history tools document quote in output schema',
    Boolean(quoteObjectSchema(episodeQuoteSchema)?.properties?.sender)
      && Boolean(quoteObjectSchema(searchQuoteSchema)?.properties?.sender),
  );
  check(
    'history quote schemas accept null quote and null rect',
    nullableUnion(episodeQuoteSchema) && nullableUnion(searchQuoteSchema)
      && nullableUnion(quoteObjectSchema(episodeQuoteSchema)?.properties?.rect)
      && nullableUnion(quoteObjectSchema(searchQuoteSchema)?.properties?.rect),
  );
  const episodeValue = await episodeTool.execute({ chatKey: CHAT, from: ep, to: ep });
  const episodeText = (episodeTool.output.render({}, episodeValue) ?? []).map((block) => String(block?.text ?? '')).join('\n');
  check('history episode rendering puts quote before reply', episodeText.includes('好友甲(#100001)：【引用原文】来自 老友（群聊「引用测试群」）：大鱼 暗号\n【回复】正文里没有关键词'), episodeText);

  let summaryPrompt = '';
  engine.complete = async (_system, user) => {
    summaryPrompt = user;
    return '{"summary":"测试摘要"}';
  };
  await engine.summarizeEpisode(CHAT, ep);
  check('episode summary prompt includes quote', summaryPrompt.includes('好友甲：【引用原文】来自 老友（群聊「引用测试群」）：大鱼 暗号\n【回复】正文里没有关键词'), summaryPrompt.slice(-240));
  engine.dispose();
}

// 3b) 等待工具的输出 schema 也要把引用原文与引用图片标出来，不能只在 text 里可见。
{
  const registered = [];
  const talkSession = new SessionChat({ talkTools: { say: () => {}, wait: () => {}, sleep: () => {} } });
  talkSession.registerTalkTools({
    tools: { register: (def) => { registered.push(def); return () => {}; } },
    effect: (fn) => fn(),
  });
  const waitTool = registered.find((def) => def.name === 'qq_wait_for_messages');
  const itemProps = waitTool?.output?.schema?.properties?.newMessages?.items?.properties;
  const waitQuoteSchema = itemProps?.quote;
  check(
    'wait tool schema documents quote and picture',
    Boolean(quoteObjectSchema(waitQuoteSchema)?.properties?.sender) && Boolean(quoteObjectSchema(waitQuoteSchema)?.properties?.self)
      && itemProps?.picture?.type === 'boolean',
    JSON.stringify(itemProps),
  );
  check(
    'wait quote schema accepts null quote and null rect',
    nullableUnion(waitQuoteSchema) && nullableUnion(quoteObjectSchema(waitQuoteSchema)?.properties?.rect),
    JSON.stringify(waitQuoteSchema),
  );
}

// 4) Quoted pictures are captured from the quoted bubble, not the current message,
//    and pictures sent by the model itself are never sent to vision.
{
  const fake = {
    config: { persona: { name: '蓝色大肥鱼' }, auto: { readImages: true } },
    imageNotes: new Map(),
    captured: [],
    async collectImages(input) {
      this.captured.push(input);
      return [{ kind: 'image', data: 'fake' }];
    },
    async describeImages() {
      return '一只橘色的小猫趴在窗台';
    },
  };
  const base = {
    messageId: 'sample|quote-image',
    kind: 'text',
    text: '你刚发的这个是什么',
    rect: { x: 1, y: 2, w: 3, h: 4 },
    quote: { sender: '朋友', text: '[图片]', kind: 'image', rect: { x: 138, y: 542, w: 64, h: 72 }, self: false },
  };
  const note = await ChatEngine.prototype.inboundQuoteImageNote.call(fake, base);
  check('quoted image note uses the quoted rect', note === '一只橘色的小猫趴在窗台' && fake.captured.length === 1 && fake.captured[0].kind === 'image' && fake.captured[0].rect.x === 138 && fake.captured[0].rect.y === 542 && fake.captured[0].y === 0, JSON.stringify(fake.captured));
  await ChatEngine.prototype.inboundQuoteImageNote.call(fake, base);
  check('quoted image note is cached per message', fake.captured.length === 1, String(fake.captured.length));
  const selfNote = await ChatEngine.prototype.inboundQuoteImageNote.call(fake, { ...base, quote: { ...base.quote, self: true } });
  check('self-quoted image is not sent to the vision model', selfNote === '' && fake.captured.length === 1, String(fake.captured.length));
  const textNote = await ChatEngine.prototype.inboundQuoteImageNote.call(fake, { ...base, quote: { sender: '朋友', text: '文字', kind: 'text' } });
  check('quoted text does not trigger picture capture', textNote === '' && fake.captured.length === 1, String(fake.captured.length));
  const noRectNote = await ChatEngine.prototype.inboundQuoteImageNote.call(fake, { ...base, quote: { ...base.quote, rect: null } });
  check('quoted image without a rect falls back to no capture', noRectNote === '' && fake.captured.length === 1, String(fake.captured.length));
  const packet = new ChatEngine({ store: { config: { auto: { readImages: true } }, state: {}, metrics: {} }, getLlm: () => null, getDefaultSelection: () => null, log: () => {} }).wakePacket('g:引用测试群', { ...base, userId: '1', nickname: '朋友', chatType: 'group' }, '', '一只橘色的小猫趴在窗台');
  check('wake packet shows quoted image note', packet.includes('【引用原文】来自 朋友（群聊「引用测试群」） 的图片：\n[图片]\n【引用原文里的图】一只橘色的小猫趴在窗台'), packet.slice(0, 500));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
