/**
 * Quoted-message helpers.
 *
 * A quote is context attached to the current message, never part of the current
 * message's own text: wake keywords, image recognition and sticker lookup keep
 * looking at `msg.text` / `msg.kind` only. A quote that replies to the bot's own
 * message is the exception for waking — it is treated like an @ while talk.atMention
 * is enabled. Prompt-facing text keeps the quoted
 * original and the reply as two separate blocks, original first.
 */
import { truncate } from './util.js';

export const QUOTE_KINDS = Object.freeze(['text', 'image', 'file', 'sticker']);
const MAX_SENDER = 80;
const MAX_TEXT = 400;
const MAX_MENTIONS = 12;

function oneLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeQuad(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w ?? raw.width);
  const h = Number(raw.h ?? raw.height);
  if (![x, y, w, h].every(Number.isFinite) || w < 8 || h < 8) return null;
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/** Normalize the driver/record quote object; null means this message has no quote. */
export function normalizeQuote(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawKind = String(raw.kind ?? '').toLowerCase();
  const kind = QUOTE_KINDS.includes(rawKind) ? rawKind : 'text';
  const sender = truncate(oneLine(raw.sender), MAX_SENDER);
  let text = truncate(oneLine(raw.text), MAX_TEXT);
  if (!text) {
    if (kind === 'image') text = '[图片]';
    else if (kind === 'sticker') text = '[表情]';
    else if (kind === 'file') text = '[文件]';
  }
  if (!sender && !text) return null;
  return {
    sender: sender || '未知',
    text,
    kind,
    rect: normalizeQuad(raw.rect),
    self: raw.self === true,
  };
}

/** Whether the quoted message was sent by the model itself. */
export function quoteIsSelf(quote, options = {}) {
  const q = normalizeQuote(quote);
  if (!q) return false;
  if (q.self) return true;
  const selfName = oneLine(options?.selfName).replace(/^@+/, '');
  return Boolean(selfName && q.sender === selfName);
}

/** Names mentioned with @ in text. Known names win over the generic token fallback. */
export function extractMentions(text, knownNames = []) {
  const raw = String(text ?? '');
  if (!raw.includes('@')) return [];
  const names = [...new Set((Array.isArray(knownNames) ? knownNames : [])
    .map((name) => oneLine(name).replace(/^@+/, ''))
    .filter(Boolean))].sort((a, b) => b.length - a.length);
  const hits = [];
  const seen = new Set();
  const add = (name, index) => {
    const value = oneLine(name).replace(/^@+/, '');
    if (!value || seen.has(value)) return;
    seen.add(value);
    hits.push({ name: value, index });
  };
  let masked = raw;
  if (names.length) {
    const named = new RegExp(`@(${names.map(escapeRegExp).join('|')})`, 'g');
    masked = raw.replace(named, (whole, name, offset) => {
      add(name, offset);
      return ' '.repeat(whole.length);
    });
  }
  // Fallback for a mention that is not in the name list: stop at whitespace or common
  // punctuation, so "@小明 你看下" and "@小明，看下" both pick 小明.
  const generic = /@([^\s@，。！？、；：,.!?;:()[\]{}<>《》「」『』"'“”‘’]{1,24})/g;
  let match;
  while ((match = generic.exec(masked))) add(match[1], match.index);
  return hits.sort((a, b) => a.index - b.index).map((hit) => hit.name).slice(0, MAX_MENTIONS);
}

function whereLabel(chatType, chatLabel) {
  const type = String(chatType ?? '').toLowerCase();
  const label = truncate(oneLine(chatLabel), 60);
  if (type === 'group') return label ? `群聊「${label}」` : '群聊';
  if (type === 'private') return label ? `私聊「${label}」` : '私聊';
  return '';
}

/** The plain-text block for a quoted original. It names the source and says what can/can't be read. */
export function formatQuote(quote, options = {}) {
  const q = normalizeQuote(quote);
  if (!q) return '';
  const opts = options && typeof options === 'object' ? options : {};
  const isSelf = quoteIsSelf(q, opts);
  const who = isSelf ? `你（${q.sender}）` : q.sender;
  const where = whereLabel(opts.chatType, opts.chatLabel);
  const source = `来自 ${who}${where ? `（${where}）` : ''}`;
  const mentions = extractMentions(q.text, opts.knownNames);
  const targets = mentions.length ? `\n（原文@目标：${mentions.map((name) => `@${name}`).join(' ')}）` : '';

  if (q.kind === 'file') {
    const ownership = isSelf
      ? '这条被引用的文件消息是你自己之前发出的'
      : '这条被引用的文件消息是别人之前发出的，不是你自己发出的文件';
    return `【引用原文】${source} 发出的文件：\n${q.text}${targets}\n（${ownership}；当前的回复是在回复这条文件消息；模型无法查看文件内容，只能看到文件名、大小和发送者。）`;
  }
  if (q.kind === 'image') {
    const base = `【引用原文】${source} 的图片：\n${q.text}${targets}`;
    if (isSelf) return `${base}\n（这是你自己之前发出的图片，模型无法查看这张被引用原图的内容。）`;
    const note = oneLine(opts.quoteImageNote);
    return note ? `${base}\n【引用原文里的图】${note}` : base;
  }
  if (q.kind === 'sticker') return `【引用原文】${source} 的表情：${q.text}${targets}`;
  return `【引用原文】${source}：${q.text}${targets}`;
}

/** Put the quoted original first, then the current reply in its own block. */
export function withQuote(text, quote, options = {}) {
  const body = String(text ?? '');
  const q = normalizeQuote(quote);
  if (!q) return body;
  const opts = options && typeof options === 'object' ? options : {};
  const replyKind = String(opts.replyKind ?? '').toLowerCase();
  const imageNote = oneLine(opts.imageNote);
  if (replyKind === 'file') {
    const speaker = oneLine(opts.replySpeaker);
    const actor = opts.replySelf ? (speaker || '你') : (speaker || '回复者');
    const targets = extractMentions(body, opts.knownNames);
    const targetLine = targets.length
      ? `\n（这条文件 @ 了：${targets.map((name) => `@${name}`).join(' ')}）`
      : (opts.chatType === 'group' ? '\n（这条文件没有 @ 特定的人，是公开给群聊所有人的文件。）' : '');
    const parts = [
      formatQuote(q, opts),
      `【回复】${actor} 用文件回复了上面的消息：\n${body || '[文件]'}${targetLine}`,
      '（这是回复者发出的文件，不是引用原文里的文件；模型无法查看文件内容，只能看到文件名、大小和回复关系。）',
    ];
    if (imageNote) parts.push(`【这条回复里的图】${imageNote}`);
    return parts.join('\n');
  }
  const reply = body || (q.kind === 'file' ? '（回复了上面的文件，没有附带文字）' : '（这条回复没有附带文字）');
  const parts = [formatQuote(q, opts), `【回复】${reply}`];
  if (imageNote) parts.push(`【这条回复里的图】${imageNote}`);
  return parts.join('\n');
}
