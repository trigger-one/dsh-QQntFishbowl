/**
 * 项目更名迁移（lib/migrate.js）回归：
 *   1. 旧 qq-* DSH 会话搬到新分区目录、id 前缀改为 dsh-QQntFishbowl-、cwd 指向新 workspace；
 *   2. session/title 补项目名前缀；
 *   3. zstd 会话可往返，旧目录在目标发布校验通过后移入备份（可恢复）；重复运行不重复搬；
 *   4. state.json 的 agentSessions 映射迁移且幂等；
 *   5. 旧 workspace 记录（旧路径/旧标题）被移除，新分区保留；
 *   6. projectKey 与 DSH 的目录键规则一致（含 UTF-16 ~XXXX 转义）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  encodeSegment,
  hasValidZstdHeaderFrame,
  migrateLegacySessions,
  migrateLegacyState,
  migrateLegacyWorkspaces,
  projectKey,
} from '../lib/migrate.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-migrate-'));
const oldRoot = path.join(tmp, 'plugin-data', 'fishbowl');
const rootDir = path.join(tmp, 'plugin-data', 'dsh-QQntFishbowl');
const oldCwd = path.join(oldRoot, 'workspace');
const newCwd = path.join(rootDir, 'workspace');
const oldId = 'qq-g-old-g3';
const newId = 'dsh-QQntFishbowl-g-old-g3';

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
};
const checkAsync = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
};

check('projectKey 与 DSH 目录键一致', () => {
  assert.equal(projectKey('C:\\Users\\Alice\\.dsh\\plugin-data\\fishbowl\\workspace'), '--C-Users-Alice-.dsh-plugin-data-fishbowl-workspace--');
  assert.equal(projectKey('/home/alice/项目'), '--home-alice-~9879~76EE--');
  assert.equal(encodeSegment('a b'), 'a~0020b');
});

/* ----------------------- 1. 旧会话迁移 ----------------------- */
const oldProject = path.join(tmp, 'sessions', projectKey(oldCwd), oldId);
fs.mkdirSync(oldProject, { recursive: true });
const sessionLines = [
  { type: 'session', version: 4, id: oldId, cwd: oldCwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
  { type: 'session/title', seq: 0, time: 2, data: { title: 'QQ 群 · 测试' } },
  { type: 'user/message', seq: 1, time: 3, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
  { type: 'session-log-deepseek/delivery-accepted', seq: 2, time: 4, data: { sessionFormatVersion: 4, sessionId: oldId, throughSeq: 1 } },
].map((event) => JSON.stringify(event)).join('\n');
const oldFile = path.join(oldProject, 'session.v4.jsonl.zstd');
const sourceLines = `${sessionLines}\n`;
const sourceNewline = sourceLines.indexOf('\n');
fs.writeFileSync(oldFile, Buffer.concat([
  zlib.zstdCompressSync(Buffer.from(sourceLines.slice(0, sourceNewline + 1), 'utf8')),
  zlib.zstdCompressSync(Buffer.from(sourceLines.slice(sourceNewline + 1), 'utf8')),
]));

const logs = [];
const migrated = migrateLegacySessions({ rootDir, oldRoots: [oldRoot], dshHome: tmp, log: (...args) => logs.push(args) });

check('旧会话迁入新分区并换新 id', () => {
  const targetDir = path.join(tmp, 'sessions', projectKey(newCwd), newId);
  assert.ok(fs.existsSync(path.join(targetDir, 'session.v4.jsonl.zstd')), targetDir);
  assert.equal(fs.existsSync(oldProject), false, '旧会话目录应在成功发布后离开 DSH 扫描目录');
  assert.equal(migrated.backups.length, 1, '旧会话目录应保留为可恢复备份');
  assert.ok(fs.existsSync(migrated.backups[0].backupDir), '旧会话备份必须实际存在');
  assert.ok(migrated.moved.some((line) => line.includes(oldId)));
  assert.ok(logs.some(([level, text]) => level === 'info' && text.includes('已迁移 DSH 会话')));
});

check('会话 header、标题与事件正文保持正确', () => {
  const target = path.join(tmp, 'sessions', projectKey(newCwd), newId, 'session.v4.jsonl.zstd');
  const raw = fs.readFileSync(target);
  assert.equal(hasValidZstdHeaderFrame(raw), true, '第一帧必须恰好是一行 session header');
  const text = zlib.zstdDecompressSync(raw).toString('utf8');
  const events = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(events[0].id, newId);
  assert.equal(events[0].cwd, newCwd);
  assert.equal(events.find((event) => event.type === 'session/title').data.title, 'dsh-QQntFishbowl · QQ 群 · 测试');
  assert.equal(events.find((event) => event.type === 'user/message').data.content[0].text, 'hi');
  const delivery = events.find((event) => event.type === 'session-log-deepseek/delivery-accepted');
  assert.equal(delivery.data.sessionId, newId, 'v4 delivery marker 必须跟随 header 改成新会话 id');
  assert.equal(delivery.data.sessionFormatVersion, 4);
  assert.equal(delivery.data.throughSeq, 1);
});

check('重复运行不再迁移、不改写文件', () => {
  const target = path.join(tmp, 'sessions', projectKey(newCwd), newId, 'session.v4.jsonl.zstd');
  const before = fs.statSync(target).mtimeMs;
  const again = migrateLegacySessions({ rootDir, oldRoots: [oldRoot], dshHome: tmp, log: () => {} });
  assert.equal(again.moved.length, 0);
  assert.equal(fs.statSync(target).mtimeMs, before);
});

check('旧单帧迁移文件下次启动会自动修复为 DSH 合法的分帧格式', () => {
  const target = path.join(tmp, 'sessions', projectKey(newCwd), newId, 'session.v4.jsonl.zstd');
  const text = zlib.zstdDecompressSync(fs.readFileSync(target));
  fs.writeFileSync(target, zlib.zstdCompressSync(text));
  assert.equal(hasValidZstdHeaderFrame(fs.readFileSync(target)), false);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(target, past, past);
  const repaired = migrateLegacySessions({ rootDir, oldRoots: [oldRoot], dshHome: tmp, log: () => {} });
  assert.equal(repaired.moved.length, 0);
  const fixed = fs.readFileSync(target);
  assert.equal(hasValidZstdHeaderFrame(fixed), true);
  assert.equal(zlib.zstdDecompressSync(fixed).toString('utf8'), text.toString('utf8'));
});

check('已迁移到新 id 的旧 delivery marker 下次启动会修复', () => {
  const repairId = 'dsh-QQntFishbowl-g-repair-g21';
  const repairOldId = 'qq-g-repair-g21';
  const repairDir = path.join(tmp, 'sessions', projectKey(newCwd), repairId);
  fs.mkdirSync(repairDir, { recursive: true });
  const repairFile = path.join(repairDir, 'session.v4.jsonl.zstd');
  const lines = [
    { type: 'session', version: 4, id: repairId, cwd: newCwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    { type: 'session/title', seq: 0, time: 2, data: { title: 'dsh-QQntFishbowl · QQ 群 · 旧日志' } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 3, data: { sessionFormatVersion: 4, sessionId: repairOldId, throughSeq: 0 } },
  ].map((event) => JSON.stringify(event)).join('\n');
  const newline = lines.indexOf('\n')
  fs.writeFileSync(repairFile, Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${lines.slice(0, newline)}\n`, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(lines.slice(newline + 1), 'utf8')),
  ]))
  migrateLegacySessions({ rootDir, oldRoots: [oldRoot], dshHome: tmp, log: () => {} })
  const events = zlib.zstdDecompressSync(fs.readFileSync(repairFile)).toString('utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const delivery = events.find((event) => event.type === 'session-log-deepseek/delivery-accepted')
  assert.equal(delivery.data.sessionId, repairId, '旧 marker 应改成实际 header id')
  assert.equal(events.find((event) => event.type === 'session/title').data.title, 'dsh-QQntFishbowl · QQ 群 · 旧日志', '标题不重复加前缀')
});

/* ----------------------- 2. state.json 映射 ----------------------- */
  const accountDir = path.join(rootDir, 'accounts', '1000000001');
fs.mkdirSync(accountDir, { recursive: true });
const stateFile = path.join(accountDir, 'state.json');
fs.writeFileSync(stateFile, JSON.stringify({
  agentSessions: { 'g:测试': oldId, 'p:other': 'plain-session' },
  sessionGeneration: 3,
  untouched: { ok: true },
}, null, 2));

check('state.json 只迁移 qq-* 会话映射且保留其他字段', () => {
  const result = migrateLegacyState({ rootDir, log: () => {} });
  assert.equal(result.mappings, 1);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.agentSessions['g:测试'], newId);
  assert.equal(state.agentSessions['p:other'], 'plain-session');
  assert.equal(state.sessionGeneration, 3);
  assert.deepEqual(state.untouched, { ok: true });
});

check('state.json 迁移幂等', () => {
  const result = migrateLegacyState({ rootDir, log: () => {} });
  assert.equal(result.mappings, 0);
});

/* ----------------------- 3. workspace 记录 ----------------------- */
await checkAsync('旧 workspace 记录被删除，新记录保留', async () => {
  const deleted = [];
  const registry = {
    list: () => [
      { id: 'old-path', path: oldCwd, title: 'dsh-QQntFishbowl · QQ 聊天' },
      { id: 'old-title', path: '/somewhere/else', title: '鱼缸 · QQ 聊天' },
      { id: 'new', path: newCwd, title: 'dsh-QQntFishbowl · QQ 聊天' },
    ],
    delete: async (id) => deleted.push(id),
  };
  const removed = await migrateLegacyWorkspaces({ registry, oldRoots: [oldRoot], log: () => {} });
  assert.equal(removed.length, 2);
  assert.deepEqual(deleted.sort(), ['old-path', 'old-title']);
  assert.equal(deleted.includes('new'), false);
});

console.log(`migrate-rename-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
