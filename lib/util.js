/** Small shared helpers for the QQ bot bundle. */

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function randomBetween(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.random() * (hi - lo);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function nowIso() {
  return new Date().toISOString();
}

export function formatClock(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Recursive merge; arrays and scalars replace wholesale. */
export function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

export function toStringArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') {
    return value
      .split(/[,，\s]+/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

export function truncate(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Human-readable byte size, e.g. `1228 B`, `1.8 KB`, `2.5 MB`. */
export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: undefined };
  }
}

/** Collect the human-readable strings out of a decoded JSON value. */
function flattenJsonStrings(value, out = []) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text) out.push(text);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) flattenJsonStrings(item, out);
    return out;
  }
  if (isPlainObject(value)) {
    for (const key of ['text', 'content', 'message', 'reply', 'answer', 'messages', 'parts', 'lines', 'replies']) {
      if (value[key] !== undefined) {
        flattenJsonStrings(value[key], out);
        return out;
      }
    }
    for (const item of Object.values(value)) {
      if (typeof item === 'string') flattenJsonStrings(item, out);
    }
  }
  return out;
}

/** `["a", "b"]` / `['a', 'b']` written with single quotes is not valid JSON; salvage it. */
function splitQuotedList(text) {
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  const inner = text.slice(1, -1).trim();
  if (!inner) return null;
  const pattern = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;
  const parts = [];
  let match;
  while ((match = pattern.exec(inner)) !== null) {
    const raw = match[1] ?? match[2] ?? '';
    const text2 = raw.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    const trimmed = text2.trim();
    if (trimmed) parts.push(trimmed);
  }
  if (parts.length === 0) return null;
  const leftover = inner.replace(pattern, '').replace(/[\s,，、]/g, '');
  if (leftover) return null;
  return parts;
}

/**
 * Models occasionally answer with a JSON array (`["第一句", "第二句"]`) instead of plain text.
 * Turn that back into lines so the brackets and quotes never reach the chat.
 * Returns `null` when the text is not JSON-ish (the caller keeps it verbatim), and `''`
 * when it *is* JSON but holds nothing speakable (`[]`, `[""]`, `{"n": 1}`) — there is
 * nothing to say, so the shell must not be sent either.
 */
export function unwrapJsonReply(text) {
  const trimmed = text.trim();
  if (trimmed.length < 2) return null;
  const [first] = trimmed;
  if (first !== '[' && first !== '{') return null;
  const last = trimmed[trimmed.length - 1];
  const parsed = safeJsonParse(trimmed);
  if (parsed.ok) {
    const closed = (first === '[' && last === ']') || (first === '{' && last === '}');
    if (!closed) return null;
    const strings = flattenJsonStrings(parsed.value);
    if (strings.length === 0) return '';
    return strings.join('\n');
  }
  if (first === '[' && last === ']') {
    const list = splitQuotedList(trimmed);
    if (list) return list.join('\n');
  }
  return null;
}

function looksLikeJsonShell(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 2) return false;
  return trimmed[0] === '[' || trimmed[0] === '{';
}

function extractQuotedStrings(inner) {
  const out = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;
  let match;
  while ((match = pattern.exec(inner)) !== null) {
    // 形如 `{"messages": …}` 的对象壳里，"messages" 是键名不是要发的话。
    const rest = inner.slice(pattern.lastIndex);
    if (/^\s*:/.test(rest)) continue;
    const raw = match[1] ?? match[2] ?? '';
    const text = raw
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\\\/g, '\\')
      .trim();
    if (text) out.push(text);
  }
  return out;
}

/**
 * 把 `qq_say` 的 `messages` 参数解析成「一条条要发出去的文本」。
 *
 * 模型经常把数组写成 JSON 字符串，甚至写出一个多出来的 `]`（2026-12-12 02:53
 * 那次就是这样把 `["…"]]` 原样发进群的）。这里比 `normalizeReply()` 更严格：
 * 只要看起来像 JSON 外壳（以 `[` / `{` 开头）就必须解析出文字，修补不了就返回
 * `{ ok: false }`，让工具报错、模型重发，**绝不**把方括号和引号发进聊天。
 *
 * @returns {{ok: boolean, texts: string[], error?: string}}
 */
export function parseMessageList(value) {
  if (value === undefined || value === null) return { ok: true, texts: [] };
  if (Array.isArray(value)) {
    const texts = [];
    for (const item of value) {
      const one = parseMessageList(item);
      if (!one.ok) return one;
      texts.push(...one.texts);
    }
    return { ok: true, texts };
  }
  if (typeof value === 'object') {
    for (const key of ['text', 'content', 'message', 'messages', 'reply', 'lines']) {
      if (value[key] !== undefined) return parseMessageList(value[key]);
    }
    return { ok: false, texts: [], error: 'messages 里出现了无法识别的内容（既不是文字也不是数组）' };
  }
  const text = String(value).trim();
  if (!text) return { ok: true, texts: [] };
  if (!looksLikeJsonShell(text)) return { ok: true, texts: [text] };
  const parsed = safeJsonParse(text);
  if (parsed.ok) {
    const texts = flattenJsonStrings(parsed.value)
      .map((item) => item.trim())
      .filter(Boolean);
    return { ok: true, texts };
  }
  // 修补：去掉外壳与多余字符，按引号把文字捞回来。
  const inner = text
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/^\{\s*"?text"?\s*:\s*/, '')
    .replace(/\}$/, '');
  const salvaged = extractQuotedStrings(inner);
  if (salvaged.length) return { ok: true, texts: salvaged };
  const bare = inner.replace(/^["'\s]+|["'\s]+$/g, '').trim();
  if (bare && !/[\[\]{}]/.test(bare)) return { ok: true, texts: [bare] };
  return {
    ok: false,
    texts: [],
    error: 'messages 必须是字符串数组，例如 ["第一句","第二句"]；这段内容不是合法 JSON，也没有可读的文字',
  };
}

/** Strip a single surrounding code fence and unwrap JSON-shaped answers. */
export function normalizeReply(text) {
  let value = String(text ?? '').trim();
  if (!value) return '';
  const fence = value.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/);
  if (fence) value = fence[1].trim();
  return unwrapJsonReply(value) ?? value;
}

/** Strip common markdown noise so replies read like chat messages. */
export function plainChatText(text) {
  return String(text ?? '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .trim();
}
