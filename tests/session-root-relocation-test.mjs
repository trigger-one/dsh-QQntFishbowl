/**
 * 数据根迁移时，只迁当前账号绑定的 DSH 会话：
 *   1. 会话文件从一个 workspace 的 DSH 项目目录迁到新根的 workspace；
 *   2. 会话 header 的 id / cwd 和正文、delivery marker 保持有效；
 *   3. 未被传入的其它会话（即使在同一 workspace）原地不动；
 *   4. 旧 workspace 的成员关系被摘除，新 workspace 获得绑定会话；
 *   5. 使用中的会话不会在未释放时被迁移。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { encodeSegment, projectKey, relocateBoundQQSessions, validateSessionText } from '../lib/migrate.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-root-relocation-'));
const dshHome = path.join(tmp, '.dsh');
const oldRoot = path.join(tmp, 'old-root');
const newRoot = path.join(tmp, 'new-root');
const oldCwd = path.join(oldRoot, 'workspace');
const newCwd = path.join(newRoot, 'workspace');
const oldId = 'dsh-QQntFishbowl-g-bound-g21';
const secondId = 'dsh-QQntFishbowl-p-bound-g21';
const otherId = 'dsh-QQntFishbowl-g-not-bound-g21';
const unrelatedId = 'another-app-p-unrelated-g21';
const sessionDir = (cwd, id) => path.join(dshHome, 'sessions', projectKey(cwd), encodeSegment(id));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

function writeSession(id, cwd, title) {
  const dir = sessionDir(cwd, id);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'session', version: 4, id, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    { type: 'session/title', seq: 0, time: 2, data: { title } },
    {
      type: 'user/message',
      seq: 1,
      time: 3,
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] },
    },
    {
      type: 'session-log-deepseek/delivery-accepted',
      seq: 2,
      time: 4,
      data: { sessionFormatVersion: 4, sessionId: id, throughSeq: 1 },
    },
  ].map((event) => JSON.stringify(event)).join('\n');
  const newline = lines.indexOf('\n');
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(`${lines.slice(0, newline)}\n`, 'utf8')),
      zlib.zstdCompressSync(Buffer.from(lines.slice(newline + 1), 'utf8')),
    ]),
  );
  return dir;
}

function readEvents(dir) {
  const text = zlib.zstdDecompressSync(fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'))).toString('utf8');
  return { text, events: text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
}

function makeWorkspace(cwd, initialIds = []) {
  const members = new Set(initialIds);
  const record = { path: cwd, title: 'QQ 聊天', sessionIds: [], calls: { attach: [], detach: [] } };
  Object.defineProperty(record, 'sessionIds', {
    get: () => [...members].filter((id) => fs.existsSync(sessionDir(cwd, id))),
  });
  record.attachSession = async (id) => {
    const { events } = readEvents(sessionDir(cwd, id));
    assert.equal(events[0].cwd, cwd);
    members.add(id);
    record.calls.attach.push(id);
  };
  record.detachSession = async (id) => {
    members.delete(id);
    record.calls.detach.push(id);
  };
  return { record, members };
}

let oldDir = '';
let secondDir = '';
let otherDir = '';
let unrelatedDir = '';
try {
  oldDir = writeSession(oldId, oldCwd, 'dsh-QQntFishbowl · QQ 群 · 绑定群');
  secondDir = writeSession(secondId, oldCwd, 'dsh-QQntFishbowl · QQ 私聊 · 绑定私聊');
  otherDir = writeSession(otherId, oldCwd, 'dsh-QQntFishbowl · QQ 群 · 其它账号');
  unrelatedDir = writeSession(unrelatedId, oldCwd, '其它应用会话');
  const oldSpace = makeWorkspace(oldCwd, [oldId, secondId, otherId, unrelatedId]);
  const newSpace = makeWorkspace(newCwd);
  const otherSpace = makeWorkspace(path.join(tmp, 'other-workspace'), [oldId, secondId]);
  let refreshed = 0;
  const registry = {
    list: () => [oldSpace.record, newSpace.record, otherSpace.record],
    listStoredHeaders: () => [],
    replaceHeaderIndex: async () => { refreshed += 1; },
  };
  const logs = [];
  const report = await relocateBoundQQSessions({
    ids: [oldId, secondId],
    rootDir: newRoot,
    registry,
    dshHome,
    log: (...args) => logs.push(args),
  });

  await check('绑定会话迁移到新数据根的 workspace', () => {
    assert.equal(report.ok, true, report.error);
    assert.equal(report.moved.length, 2);
    for (const id of [oldId, secondId]) {
      const targetDir = sessionDir(newCwd, id);
      assert.equal(fs.existsSync(targetDir), true, targetDir);
      const { text, events } = readEvents(targetDir);
      const checked = validateSessionText(text, { expectedId: id, expectedCwd: newCwd });
      assert.equal(checked.ok, true, checked.error);
      assert.equal(events[0].id, id);
      assert.equal(events[0].cwd, newCwd);
      assert.equal(events.find((event) => event.type === 'user/message').data.content[0].text.includes('绑定'), true);
      assert.equal(
        events.find((event) => event.type === 'session-log-deepseek/delivery-accepted').data.sessionId,
        id,
      );
      assert.equal(fs.existsSync(sessionDir(oldCwd, id)), false);
    }
  });

  await check('未传入的会话和同目录的其它账号会话保持原处', () => {
    assert.equal(fs.existsSync(otherDir), true);
    assert.equal(fs.existsSync(unrelatedDir), true);
    assert.equal(readEvents(otherDir).events[0].cwd, oldCwd);
    assert.equal(readEvents(unrelatedDir).events[0].id, unrelatedId);
    assert.equal(oldSpace.members.has(otherId), true);
    assert.equal(oldSpace.members.has(unrelatedId), true);
    assert.equal(newSpace.members.has(otherId), false);
  });

  await check('旧 workspace 摘除会话，新 workspace 挂上绑定会话', () => {
    for (const id of [oldId, secondId]) {
      assert.equal(oldSpace.members.has(id), false);
      assert.equal(newSpace.members.has(id), true);
      assert.ok(oldSpace.record.calls.detach.includes(id));
      assert.ok(newSpace.record.calls.attach.includes(id));
      assert.ok(report.memberships.detached.some((line) => line.includes(id)));
      assert.ok(report.memberships.attached.includes(id));
    }
    assert.equal(otherSpace.members.has(oldId), false, '别的 workspace 中同一会话的旧成员关系也要摘除');
    assert.equal(refreshed, 1);
    assert.deepEqual(report.memberships.warnings, []);
  });

  await check('仍在使用的会话会拒绝迁移并保留源目录', async () => {
    const liveId = 'dsh-QQntFishbowl-g-live-g21';
    const liveDir = writeSession(liveId, oldCwd, 'dsh-QQntFishbowl · QQ 群 · 使用中');
    const result = await relocateBoundQQSessions({
      ids: [liveId],
      rootDir: newRoot,
      registry,
      dshHome,
      isLive: (id) => id === liveId,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /当前仍在使用中/);
    assert.equal(fs.existsSync(liveDir), true);
    assert.equal(fs.existsSync(sessionDir(newCwd, liveId)), false);
  });

  await check('目标中已经有同 id 的不同会话时停止迁移', async () => {
    const conflictId = 'dsh-QQntFishbowl-g-conflict-g21';
    const source = writeSession(conflictId, oldCwd, 'dsh-QQntFishbowl · QQ 群 · 源');
    writeSession(conflictId, newCwd, 'dsh-QQntFishbowl · QQ 群 · 已有目标');
    const result = await relocateBoundQQSessions({ ids: [conflictId], rootDir: newRoot, registry, dshHome });
    assert.equal(result.ok, false);
    assert.match(result.error, /同时存在于多个 DSH 项目目录/);
    assert.equal(fs.existsSync(source), true);
    assert.equal(readEvents(sessionDir(newCwd, conflictId)).events[1].data.title.includes('已有目标'), true);
  });

  await check('没有 DSH_HOME 时回落到用户主目录定位会话', async () => {
    const fallbackId = 'dsh-QQntFishbowl-p-fallback-g21';
    const source = writeSession(fallbackId, oldCwd, 'dsh-QQntFishbowl · QQ 私聊 · 默认目录');
    const previousHome = process.env.DSH_HOME;
    const previousUserProfile = process.env.USERPROFILE;
    try {
      delete process.env.DSH_HOME;
      process.env.USERPROFILE = tmp;
      const result = await relocateBoundQQSessions({ ids: [fallbackId], rootDir: newRoot, registry });
      assert.equal(result.ok, true, result.error);
      assert.equal(fs.existsSync(source), false);
      assert.equal(fs.existsSync(sessionDir(newCwd, fallbackId)), true);
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  });

  await check('index 的迁移入口只调用账号绑定会话并处理失败', () => {
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(index, /import \{[\s\S]{0,400}relocateBoundQQSessions/);
    assert.match(index, /const boundSessionIds = \(\) => \{[\s\S]{0,700}store\.state\?\.agentSessions/);
    assert.match(index, /const relocateBoundSessionsToRoot = async \(targetRoot\) => \{[\s\S]{0,900}sessionChat\.attached\.delete\(id\)/);
    assert.match(index, /const relocated = await relocateBoundSessionsToRoot\(rootDir\)/);
    assert.match(index, /const sessionMove = await relocateBoundSessionsToRoot\(targetRoot\)/);
    assert.match(index, /if \(!sessionMove\.ok\) throw new Error\(sessionMove\.error \|\| '当前账号的绑定会话迁移失败'\)/);
    assert.match(index, /await sessionChat\.disposeAll\(\)/);
  });

  await check('活跃会话释放后会再次尝试补迁', () => {
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(index, /if \(!ids\.length \|\| ids\.some\(isSessionLive\)\)/);
    assert.match(index, /ctx\.on\('agent\/disposed',[\s\S]{0,500}tryRelocateBoundSessions\('会话释放后补迁'\)/);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`session-root-relocation-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
