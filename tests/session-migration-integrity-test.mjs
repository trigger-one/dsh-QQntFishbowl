/**
 * M09/A04 + A22：DSH Session 迁移完整性、失败保留源、崩溃恢复与旧 Workspace 门禁。
 *
 * 重点：
 *   1. 先写 staging、校验 header/id/cwd/seq/tool 配对/delivery marker，再提交；
 *   2. 坏 JSONL / 未配对 tool/result / torn zstd / seeded 会话 -> 不发布目标、源保留；
 *   3. 已存在空目标或目标与源不一致时的处理；
 *   4. 崩溃后 manifest 恢复，源可回到可重试位置；
 *   5. 旧 workspace 仅在没有遗留旧会话目录时才移除。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import {
  buildTreeManifest,
  encodeSegment,
  migrateLegacySessions,
  migrateLegacyState,
  migrateLegacyWorkspaces,
  projectKey,
  validateSessionText,
} from '../lib/migrate.js';

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
};
const checkAsync = async (name, fn) => {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
};

const makeWorld = (tag) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-fishbowl-session-integrity-${tag}-`));
  const oldRoot = path.join(tmp, 'plugin-data', 'fishbowl');
  const rootDir = path.join(tmp, 'plugin-data', 'dsh-QQntFishbowl');
  const oldCwd = path.join(oldRoot, 'workspace');
  const newCwd = path.join(rootDir, 'workspace');
  fs.mkdirSync(oldCwd, { recursive: true });
  fs.mkdirSync(newCwd, { recursive: true });
  return { tmp, oldRoot, rootDir, oldCwd, newCwd, sessions: path.join(tmp, 'sessions') };
};

const headerFor = (id, cwd, extra = {}) => ({
  type: 'session',
  version: 4,
  id,
  cwd,
  createdAt: 1000,
  isSeeded: false,
  delegationDepth: 0,
  ...extra,
});

const defaultEvents = (id) => [
  { type: 'session/title', seq: 0, time: 2, data: { title: 'QQ 群 · 测试' } },
  {
    type: 'user/message',
    seq: 1,
    time: 3,
    data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
  },
  {
    type: 'session-log-deepseek/delivery-accepted',
    seq: 2,
    time: 4,
    data: { sessionFormatVersion: 4, sessionId: id, throughSeq: 1 },
  },
];

const jsonl = (header, events) =>
  `${[header, ...events].map((item) => JSON.stringify(item)).join('\n')}\n`;

const sessionPath = (world, cwd, id) => path.join(world.sessions, projectKey(cwd), encodeSegment(id));

/** Write a multi-frame zstd session, or a single/torn variant for failure tests. */
const writeSession = (dir, { header, events, file = 'session.v4.jsonl.zstd', mode = 'frames' }) => {
  fs.mkdirSync(dir, { recursive: true });
  const text = jsonl(header, events);
  const newline = text.indexOf('\n');
  let buffer;
  if (mode === 'single') {
    buffer = zlib.zstdCompressSync(Buffer.from(text, 'utf8'));
  } else if (mode === 'torn') {
    const second = zlib.zstdCompressSync(Buffer.from(text.slice(newline + 1), 'utf8'));
    buffer = Buffer.concat([zlib.zstdCompressSync(Buffer.from(text.slice(0, newline + 1), 'utf8')), second.subarray(0, Math.max(1, second.length - 3))]);
  } else {
    buffer = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(text.slice(0, newline + 1), 'utf8')),
      zlib.zstdCompressSync(Buffer.from(text.slice(newline + 1), 'utf8')),
    ]);
  }
  fs.writeFileSync(path.join(dir, file), buffer);
};

const migrate = (world, log = () => {}) =>
  migrateLegacySessions({ rootDir: world.rootDir, oldRoots: [world.oldRoot], dshHome: world.tmp, log });

/* ----------------------- validateSessionText ----------------------- */
check('validateSessionText 接受完整工具配对与 delivery marker', () => {
  const events = [
    { type: 'tool/call', seq: 0, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'qq_say', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 1,
      time: 2,
      data: { turn: 1, step: 1, message: { toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [] } },
    },
    {
      type: 'session-log-deepseek/delivery-accepted',
      seq: 2,
      time: 3,
      data: { sessionFormatVersion: 4, sessionId: 'dsh-QQntFishbowl-g-ok', throughSeq: 1 },
    },
  ];
  const result = validateSessionText(jsonl(headerFor('dsh-QQntFishbowl-g-ok', 'C:/ws'), events), {
    expectedId: 'dsh-QQntFishbowl-g-ok',
    expectedCwd: 'C:/ws',
  });
  assert.equal(result.ok, true, result.errors.join('；'));
  assert.equal(result.toolCalls, 1);
  assert.equal(result.toolResults, 1);
});

check('validateSessionText 拒绝未配对 tool/result、坏 seq、错误 delivery marker、缺 v4 字段', () => {
  const baseEvents = [
    { type: 'tool/result', seq: 0, time: 1, data: { message: { toolCallId: 'missing' } } },
  ];
  const badTool = validateSessionText(jsonl(headerFor('dsh-QQntFishbowl-g-bad', 'C:/ws'), baseEvents), { expectedId: 'dsh-QQntFishbowl-g-bad' });
  assert.equal(badTool.ok, false);
  assert.match(badTool.errors.join('；'), /tool\/call/);

  const badSeq = validateSessionText(jsonl(headerFor('dsh-QQntFishbowl-g-seq', 'C:/ws'), [
    { type: 'session/title', seq: 5, time: 1, data: { title: 'x' } },
  ]), { expectedId: 'dsh-QQntFishbowl-g-seq' });
  assert.equal(badSeq.ok, false);
  assert.match(badSeq.errors.join('；'), /seq/);

  const badMarker = validateSessionText(jsonl(headerFor('dsh-QQntFishbowl-g-marker', 'C:/ws'), [
    { type: 'session-log-deepseek/delivery-accepted', seq: 0, time: 1, data: { sessionFormatVersion: 4, sessionId: 'qq-other', throughSeq: 0 } },
  ]), { expectedId: 'dsh-QQntFishbowl-g-marker' });
  assert.equal(badMarker.ok, false);
  assert.match(badMarker.errors.join('；'), /delivery/);

  const missingHeader = headerFor('dsh-QQntFishbowl-g-missing', 'C:/ws');
  delete missingHeader.isSeeded;
  delete missingHeader.delegationDepth;
  const badHeader = validateSessionText(jsonl(missingHeader, []), { expectedId: 'dsh-QQntFishbowl-g-missing' });
  assert.equal(badHeader.ok, false);
  assert.match(badHeader.errors.join('；'), /v4 header 缺少字段/);
});

/* ----------------------- A04 migration ----------------------- */
check('完整会话迁移：staging 校验后提交，delivery marker 改名，源目录留下可恢复备份', () => {
  const world = makeWorld('ok');
  const id = 'qq-g-old-g3';
  const newId = 'dsh-QQntFishbowl-g-old-g3';
  const events = [
    { type: 'tool/call', seq: 0, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'qq_say', arguments: '{}' } },
    { type: 'tool/result', seq: 1, time: 2, data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [] } } },
    { type: 'session/title', seq: 2, time: 3, data: { title: 'QQ 群 · 迁移' } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 3, time: 4, data: { sessionFormatVersion: 4, sessionId: id, throughSeq: 2 } },
  ];
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events });
  const result = migrate(world);
  assert.equal(result.moved.length, 1, result.skipped.join('；'));
  const target = sessionPath(world, world.newCwd, newId);
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.existsSync(source), false, '旧目录应离开 DSH 扫描树');
  assert.equal(result.backups.length, 1);
  assert.equal(fs.existsSync(result.backups[0].backupDir), true, '旧目录备份必须存在');
  const targetManifest = buildTreeManifest(target);
  assert.ok(targetManifest.fileCount >= 1);
  const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(target, 'session.v4.jsonl.zstd'))).toString('utf8');
  assert.ok(raw.includes(newId));
  assert.ok(!raw.includes('qq-g-old-g3'));
  const checkResult = validateSessionText(raw, { expectedId: newId, expectedCwd: world.newCwd });
  assert.equal(checkResult.ok, true, checkResult.errors.join('；'));
  assert.equal(checkResult.eventCount, 4);
  assert.equal(checkResult.deliveryMarkers.length, 1);
  assert.equal(checkResult.deliveryMarkers[0].sessionId, newId);
});

check('坏 JSONL 行：不发布目标、源目录保留', () => {
  const world = makeWorld('bad-json');
  const id = 'qq-g-bad-json';
  const source = sessionPath(world, world.oldCwd, id);
  fs.mkdirSync(source, { recursive: true });
  const text = `${JSON.stringify(headerFor(id, world.oldCwd))}\n${JSON.stringify({ type: 'session/title', seq: 0, time: 1, data: { title: 'x' } })}\n{not-json}\n`;
  const newline = text.indexOf('\n');
  fs.writeFileSync(
    path.join(source, 'session.v4.jsonl.zstd'),
    Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(text.slice(0, newline + 1), 'utf8')),
      zlib.zstdCompressSync(Buffer.from(text.slice(newline + 1), 'utf8')),
    ]),
  );
  const result = migrate(world);
  assert.equal(result.moved.length, 0);
  assert.ok(result.skipped.some((line) => /源会话校验未通过/.test(line)), result.skipped.join('；'));
  assert.equal(fs.existsSync(source), true, '源会话必须保留');
  assert.equal(fs.existsSync(sessionPath(world, world.newCwd, 'dsh-QQntFishbowl-g-bad-json')), false);
});

check('torn zstd / 未配对 tool-result / seeded 会话：均保留源不发布目标', () => {
  for (const variant of ['torn', 'tool', 'seeded']) {
    const world = makeWorld(variant);
    const id = `qq-g-${variant}`;
    const source = sessionPath(world, world.oldCwd, id);
    if (variant === 'torn') {
      writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id), mode: 'torn' });
    } else if (variant === 'tool') {
      writeSession(source, {
        header: headerFor(id, world.oldCwd),
        events: [
          { type: 'tool/result', seq: 0, time: 1, data: { message: { toolCallId: 'no-call' } } },
        ],
      });
    } else {
      writeSession(source, { header: headerFor(id, world.oldCwd, { isSeeded: true }), events: defaultEvents(id) });
    }
    const result = migrate(world);
    assert.equal(result.moved.length, 0, `${variant} 不应迁移`);
    assert.equal(fs.existsSync(source), true, `${variant} 源必须保留`);
    assert.equal(fs.existsSync(sessionPath(world, world.newCwd, `dsh-QQntFishbowl-g-${variant}`)), false);
  }
});

check('目标空目录视为半成品：隔离后继续迁移', () => {
  const world = makeWorld('empty-target');
  const id = 'qq-g-empty-target';
  const newId = 'dsh-QQntFishbowl-g-empty-target';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const target = sessionPath(world, world.newCwd, newId);
  fs.mkdirSync(target, { recursive: true });
  const result = migrate(world);
  assert.equal(result.moved.length, 1, result.skipped.join('；'));
  assert.equal(fs.existsSync(path.join(target, 'session.v4.jsonl.zstd')), true);
  assert.equal(fs.existsSync(source), false);
  const quarantined = fs.readdirSync(path.join(world.tmp, '.dsh-QQntFishbowl-migration', 'quarantine'));
  assert.ok(quarantined.length >= 1, '空的半成品目标应被隔离保留');
});

check('目标已存在且内容不同：保留双方，不覆盖目标', () => {
  const world = makeWorld('target-diff');
  const id = 'qq-g-target-diff';
  const newId = 'dsh-QQntFishbowl-g-target-diff';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const target = sessionPath(world, world.newCwd, newId);
  writeSession(target, {
    header: headerFor(newId, world.newCwd),
    events: [
      { type: 'session/title', seq: 0, time: 10, data: { title: 'dsh-QQntFishbowl · 目标已有内容' } },
      { type: 'user/message', seq: 1, time: 11, data: { id: 'u9', role: 'user', content: [{ type: 'text', text: 'target' }] } },
    ],
  });
  const before = fs.readFileSync(path.join(target, 'session.v4.jsonl.zstd'));
  const result = migrate(world);
  assert.equal(result.moved.length, 0);
  assert.ok(result.skipped.some((line) => /内容不同/.test(line)), result.skipped.join('；'));
  assert.equal(fs.existsSync(source), true);
  assert.deepEqual(fs.readFileSync(path.join(target, 'session.v4.jsonl.zstd')), before, '目标内容不得被覆盖');
});

check('同 id 目标已存在且内容不同：旧源移入备份，避免 DSH 重复 id 破坏列表', () => {
  const world = makeWorld('same-id-dup');
  const id = 'dsh-QQntFishbowl-g-same-id';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const target = sessionPath(world, world.newCwd, id);
  writeSession(target, {
    header: headerFor(id, world.newCwd),
    events: [
      { type: 'session/title', seq: 0, time: 10, data: { title: 'dsh-QQntFishbowl · 目标版本' } },
      { type: 'user/message', seq: 1, time: 11, data: { id: 'u9', role: 'user', content: [{ type: 'text', text: 'target' }] } },
    ],
  });
  const before = fs.readFileSync(path.join(target, 'session.v4.jsonl.zstd'));
  const result = migrate(world);
  assert.equal(result.moved.length, 0);
  assert.ok(result.skipped.some((line) => /同 id 旧源已移入备份/.test(line)), result.skipped.join('；'));
  assert.equal(fs.existsSync(source), false, '同 id 旧源应离开 DSH 扫描树');
  assert.equal(result.backups.length, 1);
  assert.equal(fs.existsSync(result.backups[0].backupDir), true);
  assert.deepEqual(fs.readFileSync(path.join(target, 'session.v4.jsonl.zstd')), before, '有效目标不得被覆盖');
});

check('DSH 正在使用的会话：跳过迁移，保留源', () => {
  const world = makeWorld('live');
  const id = 'qq-g-live';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const result = migrateLegacySessions({
    rootDir: world.rootDir,
    oldRoots: [world.oldRoot],
    dshHome: world.tmp,
    log: () => {},
    isLive: (sessionId) => sessionId === id,
  });
  assert.equal(result.moved.length, 0);
  assert.ok(result.skipped.some((line) => /正在使用/.test(line)), result.skipped.join('；'));
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.existsSync(sessionPath(world, world.newCwd, 'dsh-QQntFishbowl-g-live')), false);
});

check('崩溃恢复：source-moved 但目标未发布时恢复源并重试迁移', () => {
  const world = makeWorld('crash');
  const id = 'qq-g-crash';
  const newId = 'dsh-QQntFishbowl-g-crash';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const target = sessionPath(world, world.newCwd, newId);
  const runDir = path.join(world.tmp, '.dsh-QQntFishbowl-migration', 'sessions', 'run-crash');
  const backupDir = path.join(runDir, 'backup');
  fs.mkdirSync(runDir, { recursive: true });
  fs.renameSync(source, backupDir);
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
    version: 1,
    kind: 'dsh-session',
    runId: 'run-crash',
    phase: 'source-moved',
    sourceId: id,
    targetId: newId,
    sourceDir: source,
    targetDir: target,
    backupDir,
    stageDir: path.join(runDir, 'stage'),
    cwd: world.newCwd,
  }));
  const result = migrate(world);
  assert.equal(result.moved.length, 1, result.skipped.join('；'));
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.existsSync(source), false);
  assert.equal(result.backups.length, 1, '恢复后重新迁移仍应保留新备份');
  assert.equal(fs.existsSync(result.backups[0].backupDir), true, '新迁移备份必须存在');
});

/* ----------------------- A22 workspace gate ----------------------- */
await checkAsync('旧 workspace 在旧会话未迁走时保留，迁完才移除', async () => {
  const world = makeWorld('workspace');
  const oldId = 'qq-g-ws-blocked';
  const source = sessionPath(world, world.oldCwd, oldId);
  fs.mkdirSync(source, { recursive: true });
  const text = `${JSON.stringify(headerFor(oldId, world.oldCwd))}\n{not-json}\n`;
  fs.writeFileSync(path.join(source, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
  // Simulate the old data folder having been renamed before this session failed.
  fs.rmSync(world.oldCwd, { recursive: true, force: true });
  const deleted = [];
  const logs = [];
  const registry = {
    list: () => [{ id: 'old-ws', path: world.oldCwd, title: 'dsh-QQntFishbowl · QQ 聊天' }],
    delete: async (id) => deleted.push(id),
  };
  const blocked = await migrateLegacyWorkspaces({
    registry,
    oldRoots: [world.oldRoot],
    dshHome: world.tmp,
    log: (...args) => logs.push(args),
  });
  assert.equal(blocked.length, 0, '有遗留会话时不得删除旧 workspace');
  assert.equal(deleted.length, 0);
  assert.equal(fs.existsSync(world.oldCwd), true, '旧入口目录缺失时应重建空目录以保持可挂载');
  assert.ok(logs.some(([kind, text]) => kind === 'warn' && text.includes('仍有 1 个会话未迁走')));
  fs.rmSync(source, { recursive: true, force: true });
  const removed = await migrateLegacyWorkspaces({
    registry,
    oldRoots: [world.oldRoot],
    dshHome: world.tmp,
    log: () => {},
  });
  assert.deepEqual(removed, [world.oldCwd]);
  assert.deepEqual(deleted, ['old-ws']);
});

await checkAsync('旧标题但路径仍存在且非旧路径的 workspace 不被删除', async () => {
  const world = makeWorld('workspace-title');
  const custom = path.join(world.tmp, 'my-own-workspace');
  fs.mkdirSync(custom, { recursive: true });
  const deleted = [];
  const registry = {
    list: () => [{ id: 'custom', path: custom, title: '鱼缸 · QQ 聊天' }],
    delete: async (id) => deleted.push(id),
  };
  await migrateLegacyWorkspaces({ registry, oldRoots: [world.oldRoot], dshHome: world.tmp, log: () => {} });
  assert.equal(deleted.length, 0, '用户自建同名 workspace 不应只凭标题被删');
});

/* ----------------------- state mapping gate ----------------------- */
check('state.json 映射只改写已确认迁移的会话，并写前备份', () => {
  const world = makeWorld('state');
  const stateDir = path.join(world.rootDir, 'accounts', '100000001');
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    agentSessions: { 'g:迁了': 'qq-g-a', 'g:没迁': 'qq-g-b', 'p:keep': 'plain' },
    sessionGeneration: 2,
    untouched: { ok: true },
  }, null, 2));
  const result = migrateLegacyState({ rootDir: world.rootDir, mappings: { 'qq-g-a': 'dsh-QQntFishbowl-g-a' }, log: () => {} });
  assert.equal(result.mappings, 1);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.agentSessions['g:迁了'], 'dsh-QQntFishbowl-g-a');
  assert.equal(state.agentSessions['g:没迁'], 'qq-g-b', '未确认迁移的映射保持旧 id');
  assert.equal(state.agentSessions['p:keep'], 'plain');
  assert.equal(state.sessionGeneration, 2);
  assert.deepEqual(state.untouched, { ok: true });
  const backups = fs.readdirSync(stateDir).filter((name) => name.startsWith('state.json.migration-backup-'));
  assert.equal(backups.length, 1, '写入前必须保留备份');
});

/* ----------------------- R03 manifest write failures ----------------------- */
check('R03 初始迁移记录写失败时不得复制或移动源会话', () => {
  const world = makeWorld('manifest-initial-fail');
  const id = 'qq-g-manifest-initial';
  const newId = 'dsh-QQntFishbowl-g-manifest-initial';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const target = sessionPath(world, world.newCwd, newId);
  const originalRename = fs.renameSync;
  let manifestWrites = 0;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('manifest.json')) {
      manifestWrites += 1;
      throw new Error('mock: cannot persist migration manifest');
    }
    return originalRename.call(fs, from, to);
  };
  let result;
  try {
    result = migrate(world);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.ok(manifestWrites >= 1, '应确实尝试写迁移记录');
  assert.equal(result.moved.length, 0);
  assert.equal(result.backups.length, 0);
  assert.ok(result.skipped.some((line) => /无法写入迁移记录/.test(line)), result.skipped.join('；'));
  assert.equal(fs.existsSync(source), true, '首次记录不可落盘时源会话必须原地保留');
  assert.equal(fs.existsSync(target), false, '首次记录不可落盘时不得发布目标');
});

check('R03 source-moved 记录写失败时立即恢复源且不发布目标', () => {
  const world = makeWorld('manifest-moved-fail');
  const id = 'qq-g-manifest-moved';
  const newId = 'dsh-QQntFishbowl-g-manifest-moved';
  const source = sessionPath(world, world.oldCwd, id);
  writeSession(source, { header: headerFor(id, world.oldCwd), events: defaultEvents(id) });
  const target = sessionPath(world, world.newCwd, newId);
  const originalRename = fs.renameSync;
  let manifestWrites = 0;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('manifest.json')) {
      manifestWrites += 1;
      if (manifestWrites === 3) throw new Error('mock: cannot persist source-moved phase');
    }
    return originalRename.call(fs, from, to);
  };
  let result;
  try {
    result = migrate(world);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.ok(manifestWrites >= 3, `应尝试过初始/staged/source-moved 写入，实际 ${manifestWrites}`);
  assert.equal(result.moved.length, 0);
  assert.ok(result.skipped.some((line) => /无法保存迁移进度/.test(line)), result.skipped.join('；'));
  assert.equal(fs.existsSync(source), true, 'source-moved 阶段不可落盘时应立即把备份恢复为源');
  assert.equal(fs.existsSync(target), false, '迁移记录未推进时不得发布目标');
});

console.log(`session-migration-integrity-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
