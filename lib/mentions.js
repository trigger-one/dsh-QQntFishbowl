/**
 * Parse the small, deliberately unambiguous @mention syntax accepted by the QQ sender.
 *
 * A mention starts with `@` and ends at whitespace, another `@`, or common sentence / bracket
 * punctuation. Names containing spaces can be written as `@{name with spaces}`. Prefixing `@`
 * with a backslash writes a literal @ without opening a mention (the backslash is removed).
 * ASCII "user@host" text is left alone so an e-mail address is not mistaken for a mention.
 */

const MENTION_STOP = /[\s@{}()<>[\]「」『』【】《》，。！？；：、,.!?;:"“”'‘’]/u;
const EMAIL_LOCAL = /[A-Za-z0-9._%+-]/;
const MAX_NAME_LENGTH = 64;

/**
 * @param {string} input message text
 * @returns {{source:string,text:string,parts:Array<{kind:'text',text:string}|{kind:'mention',name:string}>,mentions:string[]}}
 */
export function parseOutgoingText(input) {
  const source = String(input ?? '');
  const parts = [];
  const mentions = [];
  let buffer = '';
  const flush = () => {
    if (!buffer) return;
    parts.push({ kind: 'text', text: buffer });
    buffer = '';
  };
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    if (ch === '\\' && source[i + 1] === '@') {
      buffer += '@';
      i += 2;
      continue;
    }
    if (ch !== '@') {
      buffer += ch;
      i += 1;
      continue;
    }
    const previous = i > 0 ? source[i - 1] : '';
    if (EMAIL_LOCAL.test(previous)) {
      buffer += '@';
      i += 1;
      continue;
    }
    let name = '';
    let end = i + 1;
    if (source[i + 1] === '{') {
      const close = source.indexOf('}', i + 2);
      if (close >= 0) {
        name = source.slice(i + 2, close).trim();
        end = close + 1;
      }
    } else {
      let j = i + 1;
      while (j < source.length && !MENTION_STOP.test(source[j])) j += 1;
      name = source.slice(i + 1, j).trim();
      end = j;
    }
    if (!name || name.length > MAX_NAME_LENGTH) {
      buffer += '@';
      i += 1;
      continue;
    }
    flush();
    parts.push({ kind: 'mention', name });
    mentions.push(name);
    i = end;
  }
  flush();
  const text = parts.map((part) => (part.kind === 'mention' ? `@${part.name}` : part.text)).join('');
  return { source, text, parts, mentions };
}
