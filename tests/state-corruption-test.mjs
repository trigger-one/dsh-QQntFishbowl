/**
 * M10 / A10：state.json 损坏保护回归。
 *
 * 盯住：
 *   1) 解析失败 / 根非对象 / 已知字段类型坏 / 空文件都进入保护状态；
 *   2) 保存前必须先把损坏原文件备份成 state.json.broken-<hash>（确定性、校验、不覆盖已有）；
 *   3) 备份成功才允许覆盖；备份失败只写 .fresh-<ts>；读取失败（EBUSY/EACCES）本 run 完全不覆盖；
 *   4) 不再用 2048 字节阈值决定是否保护；截断文件尽量抢救完整顶层字段；
 *   5) 写状态用唯一临时文件 + fsync + 读回校验 + 原子替换；保存中断时原文件可找回；
 *   6) report.json 持久诊断（不写 state 实际值）；构造期日志进 bootDiagnostics，注入 log 后补发；
 *   7) 正常合法 state 的字段加载保持兼容。
 *
 * Run: node tests/state-corruption-test.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotStore, freshState } from '../lib/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-state-corruption-'));
let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(`${name} — ${error?.message ?? error}`);
    console.log(`FAIL ${name} — ${error?.message ?? error}`);
  }
}

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
function makeDir(tag) {
  const dir = path.join(root, tag);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const stateOf = (dir) => path.join(dir, 'state.json');
const reportOf = (dir) => path.join(dir, 'report.json');
const names = (dir, prefix) => fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const makeStore = (dir, log = null) => new BotStore(log, { root: dir, dir });

function withFsPatch(overrides, fn) {
  const originals = {};
  for (const key of Object.keys(overrides)) {
    originals[key] = fs[key];
    fs[key] = overrides[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(originals)) fs[key] = originals[key];
  }
}

/* ------------------------------ 正常状态兼容 ------------------------------ */

check('合法 state 正常加载：字段完整兼容、不产生备份/旁路文件', () => {
  const dir = makeDir('clean');
  const seed = freshState();
  seed.stats.received = 12;
  seed.stats.replied = 3;
  seed.stats.startedAt = '2026-01-01T00:00:00.000Z';
  seed.usage.calls = 9;
  seed.usage.recent = [{ at: 1, key: 'x' }];
  seed.bot = { selfId: '10001', nickname: '鱼鱼' };
  seed.chats = { 'g:测试群': { lastAt: 1700000000000, name: '测试群' } };
  seed.people = { '10002': { nickname: '好友甲', uins: [] } };
  seed.names = { 'g:测试群': { 好友甲: '10002' } };
  seed.nameConflicts = { 'g:测试群': { 好友甲: ['10002', '10003'] } };
  seed.sessionGeneration = 4;
  seed.stickers = { syncedAt: '2026-01-01T00:00:00.000Z', total: 1, dir: 'stickers', items: [{ hash: 'h1', desc: '笑' }] };
  seed.tasks = { t1: { id: 't1', enabled: true } };
  seed.agentSessions = { 'g:测试群': 'sess-1' };
  seed.episodes = { 'g:测试群': 7 };
  seed.whoisMiss = { 'g:测试群': { 甲: 123 } };
  seed.holidays = { byYear: { 2026: { offDays: [] } }, lastSyncedAt: 123, lastSource: 'test', lastError: '' };
  fs.writeFileSync(stateOf(dir), JSON.stringify(seed, null, 2), 'utf8');

  const logs = [];
  const store = makeStore(dir, (kind, text) => logs.push({ kind, text }));
  assert.equal(store.stateLoadedFromDisk, true);
  assert.equal(store.stateStatus, 'ok');
  assert.equal(store.state.stats.received, 12);
  assert.equal(store.state.stats.replied, 3);
  assert.equal(store.state.stats.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(store.state.usage.calls, 9);
  assert.deepEqual(store.state.usage.recent, [{ at: 1, key: 'x' }]);
  assert.equal(store.state.bot.nickname, '鱼鱼');
  assert.equal(store.state.chats['g:测试群'].name, '测试群');
  assert.equal(store.state.people['10002'].nickname, '好友甲');
  assert.equal(store.state.names['g:测试群']['好友甲'], '10002');
  assert.deepEqual(store.state.nameConflicts['g:测试群']['好友甲'], ['10002', '10003']);
  assert.equal(store.state.sessionGeneration, 4);
  assert.equal(store.state.stickers.items[0].hash, 'h1');
  assert.equal(store.state.tasks.t1.id, 't1');
  assert.equal(store.state.agentSessions['g:测试群'], 'sess-1');
  assert.equal(store.state.episodes['g:测试群'], 7);
  assert.equal(store.state.whoisMiss['g:测试群']['甲'], 123);
  assert.deepEqual(store.state.holidays.byYear, { 2026: { offDays: [] } });
  assert.equal(store.state.holidays.lastSyncedAt, 123);
  assert.equal(names(dir, 'state.json.broken-').length, 0);
  assert.equal(names(dir, 'state.json.fresh-').length, 0);
  assert.equal(names(dir, 'state.json.tmp-').length, 0);
  const report = readJson(reportOf(dir));
  assert.equal(report.state.status, 'ok');
  assert.equal(report.state.backup, null);
  assert.equal(logs.filter((item) => /保护状态|备份/.test(item.text)).length, 0);
  // 保存后仍正常，且没有多出副本
  store.state.stats.received = 13;
  const saved = store.saveState();
  assert.equal(saved.ok, true);
  assert.equal(saved.written, 'state');
  assert.equal(readJson(stateOf(dir)).stats.received, 13);
  assert.equal(names(dir, 'state.json.broken-').length, 0);
  assert.equal(names(dir, 'state.json.fresh-').length, 0);
  // stickerChats 仍是原来的懒创建行为（没有在 load 时被额外加载/改写）
  const stickerEntry = store.noteStickerChat('g:测试群');
  assert.ok(stickerEntry && typeof stickerEntry.lastAt === 'number');
});

/* ------------------------------ 小文件损坏 ------------------------------ */

check('小于 2048 字节的损坏 state 也先备份再覆盖（不再用大小阈值）', () => {
  const dir = makeDir('small-corrupt');
  const raw = '{"stats":';
  assert.ok(raw.length < 2048);
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  assert.equal(store.stateStatus, 'corrupt');
  assert.equal(store.stateLoadedFromDisk, false);
  assert.equal(store.state.stats.received, 0);
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(backups[0], `state.json.broken-${sha(Buffer.from(raw)).slice(0, 16)}`);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
  assert.equal(names(dir, 'state.json.fresh-').length, 0);
  assert.ok(store.bootDiagnostics.length >= 2, '构造期诊断应进入 bootDiagnostics');
  assert.ok(store.bootDiagnostics.some((entry) => entry.kind === 'warn' && entry.text.includes('保护状态')));
  assert.ok(store.bootDiagnostics.some((entry) => entry.kind === 'info' && entry.text.includes('备份')));
  const report = readJson(reportOf(dir));
  assert.equal(report.state.status, 'corrupt');
  assert.equal(report.state.backup.verified, true);
  assert.equal(report.state.backup.file, backups[0]);
  assert.equal(report.state.readOnlyThisRun, false);
  store.state.stats.received = 3;
  const saved = store.saveState();
  assert.equal(saved.ok, true);
  assert.equal(saved.written, 'state');
  assert.equal(readJson(stateOf(dir)).stats.received, 3);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw, '备份必须保持原样');
  const report2 = readJson(reportOf(dir));
  assert.equal(report2.state.status, 'ok');
  assert.equal(report2.state.resolution, 'saved-after-backup');
  assert.equal(report2.state.recoveredFrom, 'corrupt');
  assert.ok(report2.state.resolvedAt);
  assert.equal(names(dir, 'state.json.fresh-').length, 0);
});

check('大于 2048 字节的损坏 state 同样先备份再覆盖', () => {
  const dir = makeDir('large-corrupt');
  const big = {
    stats: { received: 42 },
    chats: { 'g:群': { name: 'x'.repeat(3000), lastAt: 1 } },
    people: { '1': { nickname: '甲' } },
  };
  let raw = JSON.stringify(big, null, 2);
  raw = raw.slice(0, raw.length - 15);
  assert.ok(raw.length > 2048, `应大于 2048 字节，实际 ${raw.length}`);
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  assert.ok(['corrupt', 'recovered'].includes(store.stateStatus));
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
  store.state.stats.received = 43;
  const saved = store.saveState();
  assert.equal(saved.written, 'state');
  assert.equal(readJson(stateOf(dir)).stats.received, 43);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
});

/* ------------------------------ 根非对象 / 空文件 ------------------------------ */

check('根不是对象（数组 / 字符串 / null）都进入保护状态并先备份', () => {
  for (const [tag, raw, rootType] of [
    ['root-array', '[{"stats":{"received":1}}]', 'array'],
    ['root-string', '"hello"', 'string'],
    ['root-null', 'null', 'null'],
  ]) {
    const dir = makeDir(tag);
    fs.writeFileSync(stateOf(dir), raw, 'utf8');
    const store = new BotStore(null, { root: dir, dir });
    assert.equal(store.stateStatus, 'root-not-object', tag);
    assert.equal(store.stateDiagnosis.rootType, rootType, tag);
    assert.equal(store.stateLoadedFromDisk, false, tag);
    const backups = names(dir, 'state.json.broken-');
    assert.equal(backups.length, 1, tag);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw, tag);
    store.state.stats.received = 5;
    assert.equal(store.saveState().written, 'state', tag);
    assert.equal(readJson(stateOf(dir)).stats.received, 5, tag);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw, tag);
  }
});

check('空 state 文件：备份空文件后允许写入默认状态', () => {
  const dir = makeDir('empty');
  fs.writeFileSync(stateOf(dir), '', 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  assert.equal(store.stateStatus, 'corrupt');
  assert.equal(store.stateDiagnosis.reason, 'empty-file');
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(backups[0], `state.json.broken-${sha(Buffer.alloc(0)).slice(0, 16)}`);
  assert.equal(fs.statSync(path.join(dir, backups[0])).size, 0);
  assert.equal(store.saveState().written, 'state');
  assert.equal(readJson(stateOf(dir)).usage.calls, 0);
  assert.equal(fs.statSync(path.join(dir, backups[0])).size, 0, '空备份应保留');
});

/* ------------------------------ 已知字段类型坏 ------------------------------ */

check('已知字段类型坏：进入保护状态，有效字段照常读出，报告里不写字段值', () => {
  const dir = makeDir('bad-fields');
  const raw = JSON.stringify(
    {
      stats: 'SECRET_STATS_VALUE',
      chats: { 'g:测试群': { lastAt: 123, name: '测试群' } },
      people: { '10001': { nickname: 'SECRET_NICK_10001' } },
      bot: { selfId: '1', nickname: 'SECRET_BOT_NICK' },
      holidays: { byYear: [] },
      stickers: { total: 2, items: 'not-array' },
      sessionGeneration: '5',
    },
    null,
    2,
  );
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  assert.equal(store.stateStatus, 'bad-fields');
  assert.equal(store.stateDiagnosis.reason, 'bad-field-types');
  assert.ok(store.stateDiagnosis.badFields.includes('stats'));
  assert.ok(store.stateDiagnosis.badFields.includes('holidays.byYear'));
  assert.ok(store.stateDiagnosis.badFields.includes('stickers.items'));
  assert.equal(store.state.stats.received, 0);
  assert.equal(store.state.chats['g:测试群'].lastAt, 123);
  assert.equal(store.state.people['10001'].nickname, 'SECRET_NICK_10001');
  assert.equal(store.state.bot.nickname, 'SECRET_BOT_NICK');
  assert.equal(store.state.sessionGeneration, 5);
  assert.deepEqual(store.state.stickers.items, []);
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
  const reportText = fs.readFileSync(reportOf(dir), 'utf8');
  const report = JSON.parse(reportText);
  assert.equal(report.state.status, 'bad-fields');
  assert.ok(report.state.badFields.includes('stats'));
  for (const secret of ['SECRET_STATS_VALUE', 'SECRET_NICK_10001', 'SECRET_BOT_NICK']) {
    assert.equal(reportText.includes(secret), false, `report.json 不应包含 state 值：${secret}`);
  }
  assert.equal(store.saveState().written, 'state');
  const saved = readJson(stateOf(dir));
  assert.equal(saved.people['10001'].nickname, 'SECRET_NICK_10001');
  assert.equal(saved.chats['g:测试群'].lastAt, 123);
  assert.equal(saved.sessionGeneration, 5);
  assert.equal(saved.stats.received, 0);
});

/* ------------------------------ 截断抢救 ------------------------------ */

check('截断的 state：抢救出完整顶层字段，保留原文件备份，报告不写值', () => {
  const dir = makeDir('truncated');
  const raw = [
    '{',
    '  "stats": { "received": 11, "replied": 4, "sent": 2, "errors": 0, "startedAt": "2026-01-01T00:00:00.000Z" },',
    '  "chats": { "g:测试群": { "lastAt": 123, "name": "测试群" } },',
    '  "people": { "10001": { "nickname": "SECRET_NICK_10001" } },',
    '  "sessionGeneration": 7,',
    '  "tasks": { "t1": { "id": "t1" } },',
    '  "names": { "g:测试群": { "甲": "10001" } },',
    '  "usage": { "calls": 5, "rec',
  ].join('\n');
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  assert.equal(store.stateStatus, 'recovered');
  assert.equal(store.stateDiagnosis.reason, 'truncated');
  assert.equal(store.state.stats.received, 11);
  assert.equal(store.state.chats['g:测试群'].lastAt, 123);
  assert.equal(store.state.people['10001'].nickname, 'SECRET_NICK_10001');
  assert.equal(store.state.sessionGeneration, 7);
  assert.equal(store.state.tasks.t1.id, 't1');
  assert.equal(store.state.names['g:测试群']['甲'], '10001');
  assert.equal(store.state.usage.calls, 0, '不完整字段不猜值');
  assert.deepEqual(store.stateDiagnosis.salvagedFields, ['stats', 'chats', 'people', 'sessionGeneration', 'tasks', 'names']);
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
  const reportText = fs.readFileSync(reportOf(dir), 'utf8');
  assert.equal(reportText.includes('SECRET_NICK_10001'), false);
  assert.equal(JSON.parse(reportText).state.status, 'recovered');
  assert.equal(store.saveState().written, 'state');
  const saved = readJson(stateOf(dir));
  assert.equal(saved.stats.received, 11);
  assert.equal(saved.people['10001'].nickname, 'SECRET_NICK_10001');
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
});

check('只缺结尾大括号的截断也能救回全部已完整字段', () => {
  const dir = makeDir('truncated-brace');
  const raw = JSON.stringify({ stats: { received: 5 }, people: { '1': { nickname: '甲' } } }, null, 2);
  const truncated = raw.slice(0, -1);
  fs.writeFileSync(stateOf(dir), truncated, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  assert.equal(store.stateStatus, 'recovered');
  assert.equal(store.stateDiagnosis.reason, 'truncated');
  assert.equal(store.state.stats.received, 5);
  assert.equal(store.state.people['1'].nickname, '甲');
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), truncated);
});

/* ------------------------------ 备份不覆盖 / 确定性 ------------------------------ */

check('已有同名 .broken 文件绝不覆盖：内容不一致时换确定性更长 hash 名', () => {
  const dir = makeDir('backup-no-clobber');
  const raw = '{"stats":';
  const existing = `state.json.broken-${sha(Buffer.from(raw)).slice(0, 16)}`;
  fs.writeFileSync(path.join(dir, existing), 'SENTINEL', 'utf8');
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, existing), 'utf8'), 'SENTINEL');
  const other = backups.find((name) => name !== existing);
  assert.ok(other);
  assert.equal(fs.readFileSync(path.join(dir, other), 'utf8'), raw);
  const report = readJson(reportOf(dir));
  assert.equal(report.state.backup.file, other);
  assert.equal(report.state.backup.verified, true);
  store.state.stats.received = 1;
  assert.equal(store.saveState().written, 'state');
  assert.equal(fs.readFileSync(path.join(dir, existing), 'utf8'), 'SENTINEL');
});

check('已有同名 .broken 文件内容一致时复用；备份 hash 是确定性的', () => {
  const dir = makeDir('backup-reuse');
  const raw = '{"stats":';
  const h16 = sha(Buffer.from(raw)).slice(0, 16);
  const existing = `state.json.broken-${h16}`;
  fs.writeFileSync(path.join(dir, existing), raw, 'utf8');
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  assert.equal(backups[0], existing);
  assert.equal(readJson(reportOf(dir)).state.backup.file, existing);
  assert.equal(store.saveState().written, 'state');

  const dir2 = makeDir('backup-deterministic');
  fs.writeFileSync(stateOf(dir2), raw, 'utf8');
  new BotStore(null, { root: dir2, dir: dir2 });
  assert.deepEqual(names(dir2, 'state.json.broken-'), [existing]);
});

/* ------------------------------ 备份失败 / 读取失败 ------------------------------ */

check('备份失败时绝不覆盖 state.json，只写唯一 .fresh-<ts> 旁路文件', () => {
  const dir = makeDir('backup-fail');
  const raw = '{"stats":';
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const originalWrite = fs.writeFileSync;
  let store;
  let saved;
  let rawAfter;
  let freshNames;
  withFsPatch(
    {
      writeFileSync: function patchedWrite(target, ...rest) {
        if (String(target).includes('.broken-')) {
          const error = new Error('blocked backup write');
          error.code = 'EACCES';
          throw error;
        }
        return originalWrite.call(fs, target, ...rest);
      },
    },
    () => {
      store = new BotStore(null, { root: dir, dir });
      store.state.stats.received = 7;
      saved = store.saveState();
      rawAfter = fs.readFileSync(stateOf(dir), 'utf8');
      freshNames = names(dir, 'state.json.fresh-');
    },
  );
  assert.equal(store.stateStatus, 'corrupt');
  assert.equal(store.stateProtection.backup.ok, false);
  assert.equal(names(dir, 'state.json.broken-').length, 0);
  assert.equal(rawAfter, raw, '原文件必须保持不动');
  assert.equal(saved.written, 'aside');
  assert.equal(freshNames.length, 1);
  assert.equal(readJson(path.join(dir, freshNames[0])).stats.received, 7);
  const report = readJson(reportOf(dir));
  assert.equal(report.state.backup.ok, false);
  assert.equal(report.state.backup.verified, false);
  assert.equal(report.state.freshFile, freshNames[0]);
  assert.equal(report.state.status, 'corrupt');
  assert.ok(store.bootDiagnostics.some((entry) => entry.text.includes('备份') && entry.kind === 'error'));
  // 恢复写权限后：备份成功，才允许覆盖原文件
  const retry = store.saveState();
  assert.equal(retry.written, 'state');
  assert.equal(readJson(stateOf(dir)).stats.received, 7);
  assert.equal(names(dir, 'state.json.broken-').length, 1);
  assert.equal(fs.readFileSync(path.join(dir, names(dir, 'state.json.broken-')[0]), 'utf8'), raw);
});

function runUnreadableCase(tag, code) {
  const dir = makeDir(tag);
  const raw = JSON.stringify({ stats: { received: 1 }, people: { '1': { nickname: '甲' } } }, null, 2);
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const originalRead = fs.readFileSync;
  let store;
  let first;
  let second;
  let rawAfterFirst;
  let rawAfterSecond;
  let freshFirst;
  let freshSecond;
  withFsPatch(
    {
      readFileSync: function patchedRead(target, ...rest) {
        if (path.resolve(String(target)) === path.resolve(stateOf(dir))) {
          const error = new Error(`simulated ${code}`);
          error.code = code;
          throw error;
        }
        return originalRead.call(fs, target, ...rest);
      },
    },
    () => {
      store = new BotStore(null, { root: dir, dir });
      store.state.stats.received = 9;
      first = store.saveState();
      rawAfterFirst = originalRead.call(fs, stateOf(dir), 'utf8');
      freshFirst = names(dir, 'state.json.fresh-');
      store.state.stats.received = 10;
      second = store.saveState();
      rawAfterSecond = originalRead.call(fs, stateOf(dir), 'utf8');
      freshSecond = names(dir, 'state.json.fresh-');
    },
  );
  return { dir, raw, store, first, second, rawAfterFirst, rawAfterSecond, freshFirst, freshSecond };
}

check('读取失败 EBUSY：本 run 不覆盖原文件，只写唯一 .fresh-<ts>', () => {
  const result = runUnreadableCase('ebusy', 'EBUSY');
  const { dir, raw, store } = result;
  assert.equal(store.stateStatus, 'unreadable');
  assert.equal(store.stateReadOnly, true);
  assert.equal(store.stateDiagnosis.readOnlyThisRun, true);
  assert.ok(store.bootDiagnostics.some((entry) => entry.text.includes('EBUSY')));
  assert.equal(result.first.written, 'aside');
  assert.equal(result.second.written, 'aside');
  assert.equal(result.rawAfterFirst, raw);
  assert.equal(result.rawAfterSecond, raw);
  assert.equal(result.freshFirst.length, 1);
  assert.deepEqual(result.freshSecond, result.freshFirst, '同一 run 复用同一个 .fresh-<ts>');
  assert.equal(readJson(path.join(dir, result.freshFirst[0])).stats.received, 10);
  assert.equal(names(dir, 'state.json.broken-').length, 0);
  const report = readJson(reportOf(dir));
  assert.equal(report.state.status, 'unreadable');
  assert.equal(report.state.errorCode, 'EBUSY');
  assert.equal(report.state.readOnlyThisRun, true);
  assert.equal(report.state.freshFile, result.freshFirst[0]);
});

check('读取失败 EACCES：同样只写唯一 .fresh-<ts>，原文件保持不动', () => {
  const result = runUnreadableCase('eacces', 'EACCES');
  assert.equal(result.store.stateStatus, 'unreadable');
  assert.equal(result.rawAfterFirst, result.raw);
  assert.equal(result.rawAfterSecond, result.raw);
  assert.equal(result.freshFirst.length, 1);
  assert.deepEqual(result.freshSecond, result.freshFirst);
  assert.equal(readJson(path.join(result.dir, result.freshFirst[0])).stats.received, 10);
  assert.equal(names(result.dir, 'state.json.broken-').length, 0);
});

/* ------------------------------ 保存中断 ------------------------------ */

check('保存时 rename 失败：原状态文件不动、临时文件清理干净，重试可成功', () => {
  const dir = makeDir('save-rename-fail');
  fs.writeFileSync(stateOf(dir), JSON.stringify({ stats: { received: 1 } }, null, 2), 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  store.state.stats.received = 5;
  const originalRename = fs.renameSync;
  const result = withFsPatch(
    {
      renameSync: function patchedRename(from, to) {
        if (path.resolve(String(to)) === path.resolve(stateOf(dir))) {
          const error = new Error('simulated busy');
          error.code = 'EBUSY';
          throw error;
        }
        return originalRename.call(fs, from, to);
      },
    },
    () => store.saveState(),
  );
  assert.equal(result.ok, false);
  assert.equal(readJson(stateOf(dir)).stats.received, 1, '原文件不能被半截写入污染');
  assert.equal(names(dir, 'state.json.tmp-').length, 0, '临时文件必须清理');
  const retry = store.saveState();
  assert.equal(retry.ok, true);
  assert.equal(readJson(stateOf(dir)).stats.received, 5);
});

check('损坏状态保存时 rename 失败：备份仍在、原文件未被覆盖，重试后备份仍可找回', () => {
  const dir = makeDir('save-corrupt-rename-fail');
  const raw = '{"stats":';
  fs.writeFileSync(stateOf(dir), raw, 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  const backups = names(dir, 'state.json.broken-');
  assert.equal(backups.length, 1);
  store.state.stats.received = 77;
  const originalRename = fs.renameSync;
  const result = withFsPatch(
    {
      renameSync: function patchedRename(from, to) {
        if (path.resolve(String(to)) === path.resolve(stateOf(dir))) {
          const error = new Error('simulated busy');
          error.code = 'EBUSY';
          throw error;
        }
        return originalRename.call(fs, from, to);
      },
    },
    () => store.saveState(),
  );
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(stateOf(dir), 'utf8'), raw);
  assert.equal(names(dir, 'state.json.tmp-').length, 0);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
  const retry = store.saveState();
  assert.equal(retry.ok, true);
  assert.equal(readJson(stateOf(dir)).stats.received, 77);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), raw);
});

check('保存时 fsync 失败：原状态文件不动，临时文件清理干净', () => {
  const dir = makeDir('save-fsync-fail');
  fs.writeFileSync(stateOf(dir), JSON.stringify({ stats: { received: 1 } }, null, 2), 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  store.state.stats.received = 6;
  const result = withFsPatch(
    {
      fsyncSync: function patchedFsync() {
        const error = new Error('simulated io error');
        error.code = 'EIO';
        throw error;
      },
    },
    () => store.saveState(),
  );
  assert.equal(result.ok, false);
  assert.equal(readJson(stateOf(dir)).stats.received, 1);
  assert.equal(names(dir, 'state.json.tmp-').length, 0);
  const retry = store.saveState();
  assert.equal(retry.ok, true);
  assert.equal(readJson(stateOf(dir)).stats.received, 6);
});

/* ------------------------------ 启动日志空窗 / 报表 ------------------------------ */

check('构造期诊断留在 bootDiagnostics，注入 log 后自动补发且不丢', () => {
  const dir = makeDir('boot-diagnostics');
  fs.writeFileSync(stateOf(dir), '{"stats":', 'utf8');
  const store = new BotStore(null, { root: dir, dir });
  const pending = store.bootDiagnostics.map((entry) => `${entry.kind}:${entry.text}`);
  assert.ok(pending.length >= 2);
  assert.ok(pending.some((line) => line.startsWith('warn:') && line.includes('保护状态')));
  assert.ok(pending.some((line) => line.startsWith('info:') && line.includes('备份')));
  const sink = [];
  store.log = (kind, text) => sink.push(`${kind}:${text}`);
  assert.deepEqual(sink, pending);
  assert.equal(store.bootDiagnostics.length, 0);
  assert.equal(store.flushBootDiagnostics(), 0, '已补发的不应重复发送');

  const dir2 = makeDir('boot-diagnostics-explicit');
  fs.writeFileSync(stateOf(dir2), 'not-json', 'utf8');
  const store2 = new BotStore(null, { root: dir2, dir: dir2 });
  const sink2 = [];
  const flushed = store2.flushBootDiagnostics((kind, text) => sink2.push(`${kind}:${text}`));
  assert.ok(flushed >= 2);
  assert.equal(sink2.length, flushed);
  assert.equal(store2.bootDiagnostics.length, 0);
});

check('report.json 持久化：跨启动保留事件与损坏信息，且不写 state 值', () => {
  const dir = makeDir('report-persist');
  fs.writeFileSync(stateOf(dir), '{"stats":', 'utf8');
  const first = new BotStore(null, { root: dir, dir });
  first.state.stats.received = 2;
  first.saveState();
  const report1 = readJson(reportOf(dir));
  assert.equal(report1.createdAt.length > 0, true);
  assert.ok(report1.events.some((event) => event.kind === 'warn' && event.text.includes('保护状态')));
  assert.ok(report1.events.some((event) => event.kind === 'info' && event.text.includes('备份')));
  assert.equal(report1.state.resolution, 'saved-after-backup');

  const second = new BotStore(null, { root: dir, dir });
  const report2 = readJson(reportOf(dir));
  assert.equal(report2.createdAt, report1.createdAt, '报表历史应保留');
  assert.ok(report2.events.length >= report1.events.length);
  assert.ok(report2.events.some((event) => event.text.includes('保护状态')));
  assert.equal(second.stateStatus, 'ok');
  assert.equal(report2.state.status, 'ok');
  assert.equal(fs.readFileSync(reportOf(dir), 'utf8').includes('"received"'), false, '报表里不应出现 state 实际值');
});

check('全新目录（state 不存在）：正常创建，不产生备份/旁路文件', () => {
  const dir = makeDir('missing');
  const store = new BotStore(null, { root: dir, dir });
  assert.equal(store.stateStatus, 'missing');
  assert.equal(store.stateLoadedFromDisk, false);
  assert.equal(readJson(reportOf(dir)).state.status, 'missing');
  store.state.stats.received = 4;
  const saved = store.saveState();
  assert.equal(saved.written, 'state');
  assert.equal(readJson(stateOf(dir)).stats.received, 4);
  assert.equal(names(dir, 'state.json.broken-').length, 0);
  assert.equal(names(dir, 'state.json.fresh-').length, 0);
});

/* ------------------------------ 收尾 ------------------------------ */

try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录清理失败不影响结果 */
}

console.log(`\nstate-corruption: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log(failures.map((item) => `  - ${item}`).join('\n'));
  process.exitCode = 1;
}
