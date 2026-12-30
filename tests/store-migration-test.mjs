/**
 * 「隐藏关键词」迁移的落盘行为（3.0.3）。
 *
 * 背景：老配置里除了界面上的「唤醒关键词」，引擎还额外认 `auto.mustReplyKeywords`
 * （默认 ['小助手','在吗','机器人']），界面上看不见也改不掉。3.0.3 起把它并回 `talk.keywords`。
 *
 * 这个测试盯三件事：
 *   1) 迁移后内存里的关键词是合并结果；
 *   2) 迁移结果**落盘**——旧字段从 config.json 消失，否则每次启动都要再迁一遍、再喊一次；
 *   3) 只喊一次：第二次启动不再写这条日志。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BotStore } from '../lib/store.js';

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-migrate-'));
const configFile = path.join(dir, 'config.json');
const legacy = {
  auto: { mustReplyKeywords: ['小助手', '在吗', '鱼鱼'] },
  talk: { keywords: ['鱼鱼', '鲸鱼'] },
  persona: { name: '测试昵称', prompt: '你叫「测试昵称」。' },
};
fs.writeFileSync(configFile, JSON.stringify(legacy, null, 2), 'utf8');

const logs = [];
const store = new BotStore((kind, text) => logs.push({ kind, text }), { root: dir, dir });

check(
  '迁移后关键词合并去重',
  JSON.stringify(store.config.talk.keywords) === JSON.stringify(['鱼鱼', '鲸鱼', '小助手', '在吗']),
  JSON.stringify(store.config.talk.keywords),
);
check('内存里不再有 auto.mustReplyKeywords', !('mustReplyKeywords' in (store.config.auto || {})));

const onDisk = fs.readFileSync(configFile, 'utf8');
let parsed = {};
try {
  parsed = JSON.parse(onDisk);
} catch {
  parsed = {};
}
check('迁移结果已落盘（磁盘上没有旧字段）', !('mustReplyKeywords' in (parsed.auto || {})), Object.keys(parsed.auto || {}).join(','));
check('落盘的关键词也合并了', Array.isArray(parsed.talk?.keywords) && parsed.talk.keywords.includes('小助手'), JSON.stringify(parsed.talk?.keywords));

const migrationLogs = logs.filter((entry) => String(entry.text || '').includes('隐藏关键词'));
check('迁移时写了一条 info 日志', migrationLogs.length === 1 && migrationLogs[0].kind === 'info', JSON.stringify(migrationLogs));

// 第二次启动：磁盘上已经没有旧字段，不该再喊一次。
const logs2 = [];
const again = new BotStore((kind, text) => logs2.push({ kind, text }), { root: dir, dir });
check('第二次启动不再重复迁移', logs2.filter((entry) => String(entry.text || '').includes('隐藏关键词')).length === 0);
check('第二次启动关键词保持合并结果', JSON.stringify(again.config.talk.keywords) === JSON.stringify(['鱼鱼', '鲸鱼', '小助手', '在吗']), JSON.stringify(again.config.talk.keywords));

// 没有旧字段的干净配置：不该写日志，也不该改文件。
const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-migrate-clean-'));
const cleanFile = path.join(cleanDir, 'config.json');
fs.writeFileSync(cleanFile, JSON.stringify({ talk: { keywords: ['鱼鱼'] } }, null, 2), 'utf8');
const before = fs.statSync(cleanFile).mtimeMs;
const cleanLogs = [];
new BotStore((kind, text) => cleanLogs.push({ kind, text }), { root: cleanDir, dir: cleanDir });
check('干净配置不写迁移日志', cleanLogs.filter((entry) => String(entry.text || '').includes('隐藏关键词')).length === 0);
check('干净配置不被无故改写', fs.statSync(cleanFile).mtimeMs === before);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((item) => `  - ${item}`).join('\n'));
  process.exit(1);
}
