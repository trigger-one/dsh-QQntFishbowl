/**
 * 设置页「自主聊天」重排后的守卫测试（3.0.3）。
 *
 * 这一轮修的是「界面写了一件事、代码做的是另一件」的几处裂缝，所以断言分两类：
 *   1) 代码里只能有一套关键词、主动找话必须过白名单与唤醒限额；
 *   2) 设置页的卡片与文案跟实现对齐（标题集合、合并后的表情节奏、任务不再有播报格式卡）。
 *
 * 跑法：node tests/settings-audit-test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultConfig, sanitizeConfig, migrateReplyKeywords } from '../lib/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const engine = read('lib/engine.js');
const index = read('index.js');
const client = read('client.js');

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ---------------------------------------------------------------- 关键词只有一套 */

const defaults = defaultConfig();
check('默认配置里没有 auto.mustReplyKeywords', !('mustReplyKeywords' in (defaults.auto || {})));
check('默认唤醒关键词在 talk.keywords', Array.isArray(defaults.talk.keywords) && defaults.talk.keywords.length > 0);

const legacy = { auto: { mustReplyKeywords: ['小助手', '在吗'] }, talk: { keywords: ['在吗', '鱼鱼'] } };
const migrated = migrateReplyKeywords(legacy);
check('迁移把隐藏关键词并入 talk.keywords', migrated === true && legacy.talk.keywords.includes('小助手'));
check('迁移会去重', legacy.talk.keywords.filter((word) => word === '在吗').length === 1, legacy.talk.keywords.join(','));
check('迁移后删掉旧字段', !('mustReplyKeywords' in legacy.auto));
check('没有旧字段时返回 false', migrateReplyKeywords({ auto: {}, talk: { keywords: [] } }) === false);

const clean = sanitizeConfig({ auto: { mustReplyKeywords: ['在吗'] }, talk: { keywords: ['鱼鱼'] } });
check('sanitizeConfig 不再保留旧字段', !('mustReplyKeywords' in (clean.auto || {})));
check('sanitizeConfig 也不把它塞进 keywords', !(clean.talk.keywords || []).includes('在吗'), (clean.talk.keywords || []).join(','));

check('engine 不再读 auto.mustReplyKeywords', !engine.includes('mustReplyKeywords'));
const keywordLine = engine.match(/const keyword = \(cfg\.keywords \?\? \[\]\)\.find\([^\n]*\);/);
check('decide() 只从 talk.keywords 取关键词', Boolean(keywordLine));

/* ------------------------------------------------- 主动找话受白名单与唤醒限额约束 */

const proactiveStart = engine.indexOf('async maybeProactive()');
const proactiveEnd = engine.indexOf('\n  async ', proactiveStart + 10);
const proactiveBody = engine.slice(proactiveStart, proactiveEnd > 0 ? proactiveEnd : proactiveStart + 4000);
check('主动找话先看会话静音', proactiveBody.includes('chat.mutedUntil'));
check('主动找话走 accessAllowed()', proactiveBody.includes('this.accessAllowed('));
check('主动找话检查统一的每 X 分钟唤醒上限', proactiveBody.includes('wakeLimitState(chat, now, talk)'));
check('主动找话给 accessAllowed 传了 target', /target:\s*chat\.title/.test(proactiveBody));
check('主动找话通过后记一次唤醒', proactiveBody.includes('noteWake(chat, now, talk)'));

const configTool = index.slice(index.indexOf('${TOOL_PREFIX}configure'));
check('宿主工具只写 talk.keywords', configTool.includes('talk.keywords = typed.keywords'));
check('宿主工具不再映射旧关键词字段', !configTool.slice(0, 4000).includes('mustReplyKeywords'));

/* ------------------------------------------------------------------ 设置页文案对齐 */

const titles = [
  '什么时候会被叫醒',
  '一轮怎么聊、什么时候睡',
  '主动找话',
  '说话与表情',
  '静默时段',
  '高峰时段（省钱）',
  '会话白名单',
];
for (const title of titles) {
  check(`聊天页有卡片「${title}」`, client.includes(`title: '${title}'`));
}
check('表情三项合成一行「表情节奏」', client.includes("label: '表情节奏'"));
check('表情节奏带「张/轮」', client.includes('张/轮'));
check('表情节奏不再带「张/小时」', !client.includes('张/小时'));
check('旧的「同会话冷却」标签已消失', !client.includes('同会话冷却'));
check('旧的「每小时上限」标签已消失', !client.includes('每小时上限'));

const broadcast = client.split('播报格式').length - 1;
check('「播报格式」整卡已删除', broadcast === 0, `出现 ${broadcast} 次`);
check('聊天页不再有「说话方式」旧标题', !client.includes("title: '说话方式'"));
check('「演练/直连上下文条数」已搬到日志与测试', client.includes('演练/直连上下文条数'));

/* 卡片标题不重复（重排时最容易手滑复制出两张同名卡） */
const cardTitles = [...client.matchAll(/title: '([^']+)', desc:/g)].map((m) => m[1]);
check('卡片标题没有重复', new Set(cardTitles).size === cardTitles.length, cardTitles.join(' | '));

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((item) => `  - ${item}`).join('\n'));
  process.exit(1);
}
