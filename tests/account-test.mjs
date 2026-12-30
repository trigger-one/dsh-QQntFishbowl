/**
 * Unit tests for the account binding helpers (`lib/account.js`).
 *
 * Everything here runs against a temporary directory tree that mimics
 * `<Documents>\Tencent Files\<uin>\nt_qq\nt_data`, so no QQ and no real user data is touched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {
  PENDING_ACCOUNT,
  accountDir,
  accountPaths,
  defaultSettings,
  ensureAccountDir,
  markVerified,
  migrateLegacy,
  normalizeUin,
  pickActiveAccount,
  readSettings,
  resolveActiveAccount,
  scanAccounts,
  tencentFilesRoots,
  writeSettings,
} from '../lib/account.js';

let pass = 0;
let fail = 0;

function check(label, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${label}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${label}: ${error?.message ?? error}`);
  }
}

function tmpRoot(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qqbot-${name}-`));
  return dir;
}

/** Build a fake `Tencent Files` tree with the given accounts and mtimes. */
function fakeTencentFiles(base, accounts) {
  for (const [uin, ageMs] of Object.entries(accounts)) {
    const dataDir = path.join(base, uin, 'nt_qq', 'nt_data');
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'qq-log.json');
    fs.writeFileSync(file, '{}', 'utf8');
    const stamp = new Date(Date.now() - ageMs);
    fs.utimesSync(file, stamp, stamp);
    fs.utimesSync(dataDir, stamp, stamp);
  }
  return base;
}

check('normalizeUin 只接受 5–12 位数字', () => {
  assert.equal(normalizeUin('100000001'), '100000001');
  assert.equal(normalizeUin(' #100000002 '), '100000002');
  assert.equal(normalizeUin('abc'), '');
  assert.equal(normalizeUin('1234'), '');
  assert.equal(normalizeUin('1234567890123'), '');
});

check('scanAccounts 只认 nt_qq\\nt_data，并且按最新写入排序', () => {
  const tf = fakeTencentFiles(tmpRoot('tf'), { '100000001': 0, '100000002': 5 * 60_000 });
  fs.mkdirSync(path.join(tf, '999999999', 'Documents'), { recursive: true });
  const list = scanAccounts({ override: tf });
  assert.equal(list.length, 2);
  assert.equal(list[0].uin, '100000001');
  assert.ok(list[0].latestMs >= list[1].latestMs);
});

check('pickActiveAccount 选最新写入的那个', () => {
  const now = Date.now();
  const picked = pickActiveAccount(
    [
      { uin: '111111111', latestMs: now - 5 * 60_000 },
      { uin: '222222222', latestMs: now - 1000 },
    ],
    { now },
  );
  assert.equal(picked.account.uin, '222222222');
  assert.equal(picked.others.length, 1);
});

check('pickActiveAccount 没有近期活动时退回最近一次登录', () => {
  const now = Date.now();
  const picked = pickActiveAccount([{ uin: '111111111', latestMs: now - 3 * 60 * 60_000 }], { now });
  assert.equal(picked.account.uin, '111111111');
  assert.match(picked.reason, /没有近期活动/u);
});

check('pickActiveAccount 空列表返回 null', () => {
  assert.equal(pickActiveAccount([]).account, null);
});

check('settings 读写与默认值合并', () => {
  const root = tmpRoot('settings');
  assert.deepEqual(readSettings(root), defaultSettings());
  writeSettings(root, { ...defaultSettings(), activeUin: '100000001' });
  const again = readSettings(root);
  assert.equal(again.activeUin, '100000001');
  assert.equal(typeof again.ntqq.tencentFiles, 'string');
});

check('resolveActiveAccount 自动认定并落盘 activeUin', () => {
  const root = tmpRoot('resolve');
  const tf = fakeTencentFiles(tmpRoot('tf2'), { '100000001': 0 });
  writeSettings(root, { ...defaultSettings(), ntqq: { ...defaultSettings().ntqq, tencentFiles: tf } });
  const resolved = resolveActiveAccount(root);
  assert.equal(resolved.uin, '100000001');
  assert.equal(readSettings(root).activeUin, '100000001');
  assert.equal(resolved.adopted, true);
});

check('resolveActiveAccount 没有账号时返回空并保留 pending 目录常量', () => {
  const root = tmpRoot('resolve-empty');
  const empty = tmpRoot('tf-empty'); // an empty folder: no account data anywhere
  writeSettings(root, { ...defaultSettings(), ntqq: { ...defaultSettings().ntqq, tencentFiles: empty } });
  const resolved = resolveActiveAccount(root);
  assert.equal(resolved.uin, '');
  assert.equal(accountDir(root, '').endsWith(PENDING_ACCOUNT), true);
});

check('ensureAccountDir 幂等且保留 firstSeen', () => {
  const root = tmpRoot('ensure');
  const first = ensureAccountDir(root, '100000001', { nickname: '测试昵称', detectedBy: 'dir' });
  const firstSeen = first.info.firstSeen;
  const second = ensureAccountDir(root, '100000001', { nickname: '测试昵称二代' });
  assert.equal(second.info.firstSeen, firstSeen);
  assert.equal(second.info.nickname, '测试昵称二代');
  // Only the folder itself is created here; transcript folders are made lazily by the store, so a
  // fresh account folder never blocks the legacy data from being merged in.
  assert.equal(fs.existsSync(accountPaths(root, '100000001').dir), true);
  assert.equal(fs.existsSync(accountPaths(root, '100000001').chats), false);
});

check('migrateLegacy 复制备份后搬走，重复调用不再搬', () => {
  const root = tmpRoot('migrate');
  fs.writeFileSync(path.join(root, 'config.json'), '{"a":1}', 'utf8');
  fs.writeFileSync(path.join(root, 'state.json'), '{"b":2}', 'utf8');
  fs.mkdirSync(path.join(root, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(root, 'chats', 'g_x.jsonl'), '{"t":1}\n', 'utf8');
  const result = migrateLegacy(root, '100000001');
  assert.deepEqual(result.moved.sort(), ['chats', 'config.json', 'state.json']);
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
  assert.ok(fs.existsSync(path.join(accountDir(root, '100000001'), 'config.json')));
  assert.ok(fs.existsSync(path.join(result.backupDir, 'config.json')));
  assert.equal(fs.existsSync(path.join(result.backupDir, 'chats')), true);
  const again = migrateLegacy(root, '100000001');
  assert.equal(again.empty, true);
});

check('migrateLegacy 目标已存在时合并且冲突保留双方（不按 mtime 覆盖）', () => {
  const root = tmpRoot('migrate-skip');
  fs.writeFileSync(path.join(root, 'config.json'), '{"legacy":true}', 'utf8');
  fs.mkdirSync(path.join(root, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(root, 'chats', 'g_x.jsonl'), '{"t":1}\n', 'utf8');
  const target = accountDir(root, '100000001');
  fs.mkdirSync(path.join(target, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(target, 'config.json'), '{"defaults":true}', 'utf8');
  // 目标文件比旧文件新：旧实现会删掉目标并把旧文件搬进来；新语义是目标（活动数据）不动，
  // 旧版本完整进入冲突备份，并记录到 backup/conflicts.json。
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(path.join(target, 'config.json'), later, later);
  const legacyStat = fs.statSync(path.join(root, 'config.json'));
  const targetStat = fs.statSync(path.join(target, 'config.json'));
  const result = migrateLegacy(root, '100000001');
  // 兼容旧返回形状：moved 仍表示源已从旧布局消费（并入目标 / 去重 / 冲突备份）。
  assert.deepEqual(result.moved.sort(), ['chats', 'config.json']);
  // 目标（活动数据）绝不能被旧文件覆盖，且文件本身没有被改写。
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8')).defaults, true);
  assert.equal(fs.existsSync(path.join(target, 'config.json.legacy')), false);
  assert.equal(fs.statSync(path.join(target, 'config.json')).mtimeMs, targetStat.mtimeMs);
  // 双方都保留：旧版本在冲突备份里逐字节完整，并有一条字段齐全的冲突记录。
  assert.deepEqual(result.conflicted, ['config.json']);
  assert.equal(result.conflicts.length, 1);
  const conflict = result.conflicts[0];
  assert.equal(conflict.uin, '100000001');
  assert.equal(conflict.path, 'config.json');
  assert.equal(conflict.sourcePath, path.join(root, 'config.json'));
  assert.equal(conflict.targetPath, path.join(target, 'config.json'));
  assert.equal(conflict.kept, 'target');
  assert.equal(conflict.backupVerified, true);
  assert.equal(conflict.backupPath.startsWith(`${result.conflictDir}${path.sep}`), true);
  assert.equal(fs.readFileSync(conflict.backupPath, 'utf8'), '{"legacy":true}');
  assert.equal(conflict.source.size, legacyStat.size);
  assert.equal(conflict.source.hash, crypto.createHash('sha256').update('{"legacy":true}').digest('hex'));
  assert.equal(conflict.source.mtimeMs, legacyStat.mtimeMs);
  assert.equal(conflict.target.size, targetStat.size);
  assert.equal(conflict.target.hash, crypto.createHash('sha256').update('{"defaults":true}').digest('hex'));
  assert.equal(conflict.target.mtimeMs, targetStat.mtimeMs);
  // conflicts.json 落盘可读，且内容与返回值一致（重复运行时继续追加而不是覆盖）。
  const persisted = JSON.parse(fs.readFileSync(result.conflictsFile, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.conflicts, [conflict]);
  assert.equal(result.conflictsFile, path.join(root, 'backup', 'conflicts.json'));
  // 旧布局的备份仍然完整；源文件在备份校验并记录之后才被消费。
  assert.equal(fs.readFileSync(path.join(result.backupDir, 'config.json'), 'utf8'), '{"legacy":true}');
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
  assert.equal(result.errors.length, 0);
  // Directory merge: the transcript lands next to whatever was already there.
  assert.equal(fs.existsSync(path.join(target, 'chats', 'g_x.jsonl')), true);
  assert.equal(fs.existsSync(path.join(root, 'chats')), false);
});

check('markVerified 记录昵称与核对结果', () => {
  const root = tmpRoot('verify');
  ensureAccountDir(root, '100000001', { nickname: '测试昵称' });
  markVerified(root, '100000001', { nickname: '测试昵称', verified: true });
  const settings = readSettings(root);
  assert.equal(settings.accounts['100000001'].verified, true);
  assert.equal(settings.accounts['100000001'].nickname, '测试昵称');
});

check('tencentFilesRoots 接受「Tencent Files」或账号目录两种写法', () => {
  const tf = fakeTencentFiles(tmpRoot('tf3'), { '100000001': 0 });
  assert.ok(tencentFilesRoots({ override: tf }).includes(tf));
  assert.ok(tencentFilesRoots({ override: path.join(tf, '100000001') }).includes(tf));
  assert.ok(tencentFilesRoots({ override: path.join(tf, 'nope') }).length >= 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
