/**
 * 前端 bundle 的结构体检：挡住「props 被当成子节点」这类只能在浏览器里才炸的错误。
 *
 * 背景（2026-11-27）：给「表情包」卡插一行时拼接成了
 *   h(Row, h(Row, { label: '…', hint: '…' }, …), { label: '每小时上限', … }, …)
 * 语法合法，但 props 对象变成了子节点，页面直接崩：
 *   Minified React error #31 … object with keys {label, hint}
 *
 * 这里做的是纯静态检查，不依赖 React，能稳定跑在 CI 里。
 *
 * Run: & $node client-structure-test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(here, 'client.js');
const source = fs.readFileSync(file, 'utf8');

/** 组件式调用：h(Xxx, {props}, …) —— 第二个参数必须是对象字面量。 */
const COMPONENTS = ['Row', 'Card', 'Section', 'Field', 'Switch', 'NumberInput', 'Select', 'TextArea', 'Button'];

/* 1. 绝不允许 `h(Row, h(...)` 这种「第二个参数是调用」的形状 */
const badShapes = [];
for (const name of COMPONENTS) {
  const re = new RegExp(`h\\(\\s*${name}\\s*,\\s*h\\(`, 'g');
  let match = re.exec(source);
  while (match) {
    const line = source.slice(0, match.index).split('\n').length;
    badShapes.push(`line ${line}: h(${name}, h(…)`);
    match = re.exec(source);
  }
}
check('没有「组件 + 调用」拼错的形状', badShapes.length === 0, badShapes.slice(0, 3).join(' | '));

/* 2. 每个 h(Row, …) 的第二个参数都得是 `{`（对象字面量）或省略 */
const rows = [];
for (const name of ['Row', 'Card']) {
  const re = new RegExp(`h\\(\\s*${name}\\s*,\\s*([^\\s])`, 'g');
  let match = re.exec(source);
  while (match) {
    rows.push({ name, next: match[1], index: match.index });
    match = re.exec(source);
  }
}
const badRows = rows.filter((item) => item.next !== '{' && item.next !== ')' && item.next !== '\n');
check(
  'h(Row/Card, …) 的第二个参数都是对象字面量',
  badRows.length === 0,
  badRows.map((item) => `h(${item.name}, ${item.next}…)`).slice(0, 3).join(' | '),
);

/* 3. 表情卡片的控件还在（防止手滑整段删掉）；节奏三项在 3.0.3 合成了「表情节奏」一行 */
for (const needle of ['表情节奏', '张/轮', '表情库']) {
  check(`设置页仍有「${needle}」`, source.includes(needle));
}

/* 4. 括号配平（语法层面 node --check 也有，但这里给个可读的失败原因） */
let depth = 0;
let inSingle = false;
let inDouble = false;
let inTemplate = false;
let inLineComment = false;
let inBlockComment = false;
let escaped = false;
let unbalancedAt = -1;
for (let i = 0; i < source.length; i += 1) {
  const ch = source[i];
  const next = source[i + 1];
  if (inLineComment) {
    if (ch === '\n') inLineComment = false;
    continue;
  }
  if (inBlockComment) {
    if (ch === '*' && next === '/') {
      inBlockComment = false;
      i += 1;
    }
    continue;
  }
  if (inSingle || inDouble || inTemplate) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inSingle && ch === "'") inSingle = false;
    else if (inDouble && ch === '"') inDouble = false;
    else if (inTemplate && ch === '`') inTemplate = false;
    continue;
  }
  if (ch === '/' && next === '/') {
    inLineComment = true;
    i += 1;
    continue;
  }
  if (ch === '/' && next === '*') {
    inBlockComment = true;
    i += 1;
    continue;
  }
  if (ch === "'") {
    inSingle = true;
    continue;
  }
  if (ch === '"') {
    inDouble = true;
    continue;
  }
  if (ch === '`') {
    inTemplate = true;
    continue;
  }
  if (ch === '(') depth += 1;
  else if (ch === ')') {
    depth -= 1;
    if (depth < 0 && unbalancedAt < 0) unbalancedAt = i;
  }
}
check('括号配平', depth === 0 && unbalancedAt < 0, `depth=${depth} firstUnbalanced=${unbalancedAt}`);

const tabPairs = [...source.matchAll(/\['(\w+)', 'tab\.(\w+)'\]/g)].map((item) => item[1]);
const tabConsts = [...source.matchAll(/const (\w+)Tab = h\(/g)].map((item) => item[1]);
check(
  '标签页与组件一一对应',
  tabPairs.length === tabConsts.length && tabPairs.every((id) => tabConsts.includes(id)),
  `tabs=${tabPairs.join(',')} consts=${tabConsts.join(',')}`,
);
const switcher = source.match(/const body = ([^;]+);/)?.[1] ?? '';
check(
  '每个标签页都接进了 body',
  tabConsts.every((id) => switcher.includes(`${id}Tab`)),
  switcher.slice(0, 160),
);
const titles = [...source.matchAll(/\{ title: '([^']+)'/g)].map((item) => item[1]);
const duplicates = [...new Set(titles.filter((title, index) => titles.indexOf(title) !== index))];
check('没有重复的卡片标题', duplicates.length === 0, duplicates.join(' / '));

// 8. fromConfig 必须收下「安静关键词 / 安静时长」，否则保存时会被服务端回落成默认值，
//    表现就是「设置页输入了却存不住」。
{
  const from = source.indexOf("function fromConfig(");
  const to = source.indexOf("sticker:", from === -1 ? 0 : from);
  const block = from === -1 ? "" : source.slice(from, to === -1 ? from + 4000 : to);
  check("fromConfig 收下了安静关键词", /muteKeywords\s*:/.test(block), "fromConfig 的 talk 块里没有 muteKeywords");
  check("fromConfig 收下了安静时长", /muteMs\s*:/.test(block), "fromConfig 的 talk 块里没有 muteMs");
}


// 9. 表情库字段说明（方案 A）：说明块与示例占位符必须存在，防止退回「五个空框」。
{
  const words = ['这些文字会被模型拿来挑表情', '摸头、贴贴、可爱', '被夸时、撒娇、安慰', '写成长句反而匹配不到'];
  const missing = words.filter((word) => !source.includes(word));
  check('表情库有字段说明块', missing.length === 0, `缺少：${missing.join(' / ')}`);

  const placeholders = [
    "editField('title', '标题（可改",
    "editField('mood', '情绪（如",
    "editField('desc', '画面/含义（如",
    "editField('tags', '标签（用、分隔，如",
    "editField('contexts', '适用场景（用、分隔，如",
  ];
  const bare = placeholders.filter((item) => !source.includes(item));
  check('五个占位符都是示例而不是裸字段名', bare.length === 0, `缺少：${bare.join(' / ')}`);

check('每个输入框都有可悬停的字段说明', /title: stickerHints\[key\]/.test(source), 'editField 没有接 stickerHints');
}

// 10. 系统注入面板：直接显示默认/固定规则/工具包，两个默认按钮已删除。
{
  check('系统注入不再有「载入默认注入」按钮', !source.includes('载入默认注入'), '仍存在载入默认注入');
  check('系统注入不再有「恢复默认人设」按钮', !source.includes('恢复默认人设'), '仍存在恢复默认人设');
  check('系统注入直接显示默认文本', source.includes('defaultSystemPrompt'), '未接默认文本');
  check(
    '系统注入只读展示固定规则与工具策略',
    source.includes('固定行为规则（只读）') && source.includes('固定工具包与限制（只读）') && source.includes('/prompt/system'),
    '缺少固定规则/工具策略展示或 /prompt/system 读取',
  );
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
