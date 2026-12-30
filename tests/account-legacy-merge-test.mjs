/**
 * 账号旧布局合并（A12）回归测试。
 *
 * 重点钉住：
 *   1. 不再按 mtime 覆盖：无论哪边更新，目标（活动数据）都不被旧文件替换；
 *   2. 内容不同时保留双方：目标不动，旧版本完整复制进 backup/conflicts-* 并记入
 *      backup/conflicts.json（原路径、两边 size/hash/mtime、保留方、备份路径）；
 *   3. 内容相同可以去重，不产生冲突、不改写目标；
 *   4. 备份/复制必须完整（>4 MiB 不截断），校验失败不移动、不删源、不覆盖目标；
 *   5. 跨设备 rawMove 走 copy → 校验 → 删源，校验失败保留源；
 *   6. 目录合并递归，失败项保留源，已成功的项照常落盘。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountDir, migrateLegacy } from '../lib/account.js';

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
  return fs.mkdtempSync(path.join(os.tmpdir(), `qqbot-merge-${name}-`));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** 临时替换 node:fs 上的函数（lib/account.js 与本文件共享同一个 fs 对象），退出时一定还原。 */
function withPatchedFs(patches, fn) {
  const originals = {};
  for (const [name, replacement] of Object.entries(patches)) {
    originals[name] = fs[name];
    fs[name] = replacement;
  }
  try {
    return fn();
  } finally {
    for (const [name] of Object.entries(patches)) fs[name] = originals[name];
  }
}

const UIN = '100000001';

check('目标更旧、源更新时也不按 mtime 覆盖（目标保留，冲突入备份与 conflicts.json）', () => {
  const root = tmpRoot('mtime-older');
  write(path.join(root, 'config.json'), '{"legacy":"source-newer"}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":"target-older"}');
  // 目标比源旧：旧实现会按 mtime 把目标删掉，这里必须不这样做。
  const older = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(target, 'config.json'), older, older);
  const sourceStat = fs.statSync(path.join(root, 'config.json'));
  const targetStat = fs.statSync(path.join(target, 'config.json'));
  assert.ok(sourceStat.mtimeMs > targetStat.mtimeMs, '夹具：源应比目标新');

  const result = migrateLegacy(root, UIN);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8')).target, 'target-older');
  assert.equal(fs.statSync(path.join(target, 'config.json')).mtimeMs, targetStat.mtimeMs);
  assert.equal(fs.existsSync(path.join(target, 'config.json.legacy')), false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].kept, 'target');
  assert.equal(result.conflicts[0].sourcePath, path.join(root, 'config.json'));
  assert.equal(result.conflicts[0].backupPath.endsWith(`${path.sep}config.json`), true);
  assert.equal(fs.readFileSync(result.conflicts[0].backupPath, 'utf8'), '{"legacy":"source-newer"}');
  assert.equal(result.conflicts[0].source.mtimeMs, sourceStat.mtimeMs);
  assert.equal(result.conflicts[0].target.mtimeMs, targetStat.mtimeMs);
  assert.deepEqual(result.conflicted, ['config.json']);
  assert.deepEqual(result.moved, ['config.json']);
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
  assert.equal(result.errors.length, 0);
});

check('内容相同可去重：不产生冲突、不改写目标', () => {
  const root = tmpRoot('dedupe');
  const content = '{"same":true,"note":"内容一致"}';
  write(path.join(root, 'config.json'), content);
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), content);
  // 两边 mtime 相差悬殊也不该影响判断。
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(target, 'config.json'), old, old);
  const targetStat = fs.statSync(path.join(target, 'config.json'));

  const result = migrateLegacy(root, UIN);
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(result.conflicted, []);
  assert.deepEqual(result.moved, ['config.json']);
  assert.deepEqual(result.skipped, []);
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), content);
  assert.equal(fs.statSync(path.join(target, 'config.json')).mtimeMs, targetStat.mtimeMs, '目标文件不应被重写');
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
  assert.equal(fs.existsSync(result.conflictsFile), false, '没有冲突就不该写 conflicts.json');
  // 迁移前的旧布局备份仍然是完整一份。
  assert.equal(fs.readFileSync(path.join(result.backupDir, 'config.json'), 'utf8'), content);
});

check('超过 4 MiB 的旧文件：旧布局备份与冲突备份都完整、不截断', () => {
  const root = tmpRoot('large');
  const largeLegacy = `LEGACY-${'L'.repeat(4 * 1024 * 1024 + 4096)}-END`;
  const largeTarget = `TARGET-${'T'.repeat(2048)}-END`;
  write(path.join(root, 'plugin.log'), largeLegacy);
  const target = accountDir(root, UIN);
  write(path.join(target, 'plugin.log'), largeTarget);
  const legacyHash = sha256(Buffer.from(largeLegacy, 'utf8'));
  const targetHash = sha256(Buffer.from(largeTarget, 'utf8'));

  const result = migrateLegacy(root, UIN);
  assert.equal(result.conflicts.length, 1);
  const conflict = result.conflicts[0];
  assert.equal(conflict.path, 'plugin.log');
  assert.equal(conflict.source.size, Buffer.byteLength(largeLegacy));
  assert.equal(conflict.source.hash, legacyHash);
  assert.equal(conflict.target.size, Buffer.byteLength(largeTarget));
  assert.equal(conflict.target.hash, targetHash);
  // 旧布局备份（backup/legacy-*）完整。
  const legacyBackup = path.join(result.backupDir, 'plugin.log');
  assert.equal(fs.statSync(legacyBackup).size, Buffer.byteLength(largeLegacy));
  assert.equal(sha256(fs.readFileSync(legacyBackup)), legacyHash);
  // 冲突备份（backup/conflicts-*）也完整，不能停在 4 MiB。
  assert.equal(fs.statSync(conflict.backupPath).size, Buffer.byteLength(largeLegacy));
  assert.equal(sha256(fs.readFileSync(conflict.backupPath)), legacyHash);
  assert.equal(conflict.backup?.hash, legacyHash);
  // 目标保持原样。
  assert.equal(fs.readFileSync(path.join(target, 'plugin.log'), 'utf8'), largeTarget);
  assert.deepEqual(result.copied, ['plugin.log']);
  assert.deepEqual(result.moved, ['plugin.log']);
  assert.equal(fs.existsSync(path.join(root, 'plugin.log')), false);
});

check('初始备份校验失败：不移动、不删源、不覆盖目标', () => {
  const root = tmpRoot('backup-verify-fail');
  write(path.join(root, 'config.json'), '{"legacy":true}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":true}');
  const realCpSync = fs.cpSync;
  const backupRoot = path.join(root, 'backup');
  const patchedCpSync = (from, to, options) => {
    const destination = String(to);
    const parentName = path.basename(path.dirname(destination));
    if (destination.startsWith(`${backupRoot}${path.sep}`) && parentName.startsWith('legacy-')) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, Buffer.from('truncated'));
      return;
    }
    return realCpSync(from, to, options);
  };
  const result = withPatchedFs({ cpSync: patchedCpSync }, () => migrateLegacy(root, UIN));

  assert.equal(result.errors.some((entry) => entry.stage === 'backup' && entry.path === 'config.json'), true);
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.moved, []);
  assert.deepEqual(result.skipped, ['config.json']);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"legacy":true}', '源必须保留');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}', '目标不能被覆盖');
  assert.equal(fs.existsSync(path.join(result.backupDir, 'config.json')), false, '半截备份应被清掉');
});

check('连备份目录都建不出来时不迁移、不删源、不覆盖目标', () => {
  const root = tmpRoot('backup-dir-blocked');
  write(path.join(root, 'config.json'), '{"legacy":true}');
  // 让 root/backup 变成一个普通文件，备份目录无法创建。
  write(path.join(root, 'backup'), 'not-a-directory');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":true}');
  const result = migrateLegacy(root, UIN);

  assert.equal(result.errors.some((entry) => entry.stage === 'create-backup-dir'), true);
  assert.deepEqual(result.moved, []);
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped, ['config.json']);
  assert.equal(result.backupDir, '', '备份目录没建出来就不该声称有备份');
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"legacy":true}', '源必须保留');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}', '目标不能被覆盖');
  assert.equal(fs.existsSync(path.join(root, 'config.json.legacy')), false);
});

check('冲突备份校验失败：目标不动、源保留、不写冲突记录', () => {
  const root = tmpRoot('conflict-verify-fail');
  write(path.join(root, 'config.json'), '{"legacy":true}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":true}');
  const realCpSync = fs.cpSync;
  const backupRoot = path.join(root, 'backup');
  const patchedCpSync = (from, to, options) => {
    const destination = String(to);
    if (destination.startsWith(`${backupRoot}${path.sep}conflicts-`)) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, Buffer.from('truncated'));
      return;
    }
    return realCpSync(from, to, options);
  };
  const result = withPatchedFs({ cpSync: patchedCpSync }, () => migrateLegacy(root, UIN));

  assert.equal(result.errors.some((entry) => entry.stage === 'conflict-backup' && entry.path === 'config.json'), true);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.conflicted, []);
  assert.deepEqual(result.moved, []);
  assert.deepEqual(result.skipped, ['config.json']);
  assert.equal(result.partial.length, 0);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"legacy":true}', '源必须保留');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}', '目标不能被覆盖');
  assert.equal(fs.existsSync(result.conflictsFile), false, '备份没验证通过就不能记录冲突');
  const expectedBackup = path.join(result.conflictDir, 'config.json');
  assert.equal(fs.existsSync(expectedBackup), false, '半截冲突备份应被清掉');
});

check('目录递归合并：成功项进目标，失败项保留源、源目录不删', () => {
  const root = tmpRoot('dir-partial');
  const chats = path.join(root, 'chats');
  write(path.join(chats, 'g_ok.jsonl'), '{"ok":1}\n');
  write(path.join(chats, 'g_fail.jsonl'), '{"legacy":1}\n');
  const target = accountDir(root, UIN);
  write(path.join(target, 'chats', 'g_fail.jsonl'), '{"target":1}\n');
  const realCpSync = fs.cpSync;
  const backupRoot = path.join(root, 'backup');
  const patchedCpSync = (from, to, options) => {
    const destination = String(to);
    if (destination.startsWith(`${backupRoot}${path.sep}conflicts-`)) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, Buffer.from('truncated'));
      return;
    }
    return realCpSync(from, to, options);
  };
  const result = withPatchedFs({ cpSync: patchedCpSync }, () => migrateLegacy(root, UIN));

  assert.equal(fs.existsSync(path.join(target, 'chats', 'g_ok.jsonl')), true, '能合并的文件应落到目标');
  assert.equal(fs.existsSync(path.join(root, 'chats', 'g_ok.jsonl')), false);
  assert.equal(fs.readFileSync(path.join(target, 'chats', 'g_fail.jsonl'), 'utf8'), '{"target":1}\n');
  assert.equal(fs.readFileSync(path.join(root, 'chats', 'g_fail.jsonl'), 'utf8'), '{"legacy":1}\n', '失败项必须保留在源');
  assert.equal(fs.existsSync(path.join(root, 'chats')), true, '源目录仍有残留时不能删');
  assert.deepEqual(result.moved, []);
  assert.deepEqual(result.skipped, ['chats']);
  assert.deepEqual(result.partial, ['chats']);
  assert.equal(result.errors.some((entry) => entry.stage === 'conflict-backup' && entry.path === 'chats/g_fail.jsonl'), true);
  assert.equal(fs.existsSync(path.join(result.conflictsFile)), false);
});

check('跨设备 rawMove：复制 → 校验 → 删源（成功路径）', () => {
  const root = tmpRoot('cross-device-ok');
  write(path.join(root, 'config.json'), '{"cross":true}');
  write(path.join(root, 'chats', 'g_x.jsonl'), '{"t":1}\n');
  const target = accountDir(root, UIN);
  const realRenameSync = fs.renameSync;
  const patchedRenameSync = (from, to) => {
    if (String(from).startsWith(`${root}${path.sep}`)) {
      const error = new Error('simulated EXDEV');
      error.code = 'EXDEV';
      throw error;
    }
    return realRenameSync(from, to);
  };
  const result = withPatchedFs({ renameSync: patchedRenameSync }, () =>
    migrateLegacy(root, UIN, { keepBackup: false }),
  );

  assert.deepEqual(result.moved.sort(), ['chats', 'config.json']);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.backupDir, '');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"cross":true}');
  assert.equal(fs.readFileSync(path.join(target, 'chats', 'g_x.jsonl'), 'utf8'), '{"t":1}\n');
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'chats')), false);
});

check('跨设备 rawMove：复制校验失败时保留源、不留下半截目标', () => {
  const root = tmpRoot('cross-device-fail');
  write(path.join(root, 'config.json'), '{"cross":true}');
  const target = accountDir(root, UIN);
  const realRenameSync = fs.renameSync;
  const realCpSync = fs.cpSync;
  const patchedRenameSync = (from, to) => {
    if (String(from).startsWith(`${root}${path.sep}`)) {
      const error = new Error('simulated EXDEV');
      error.code = 'EXDEV';
      throw error;
    }
    return realRenameSync(from, to);
  };
  const patchedCpSync = (from, to, options) => {
    const destination = String(to);
    if (destination.startsWith(`${target}${path.sep}`)) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, Buffer.from('truncated'));
      return;
    }
    return realCpSync(from, to, options);
  };
  const result = withPatchedFs({ renameSync: patchedRenameSync, cpSync: patchedCpSync }, () =>
    migrateLegacy(root, UIN, { keepBackup: false }),
  );

  assert.equal(result.errors.some((entry) => entry.path === 'config.json' && entry.stage === 'move'), true);
  assert.deepEqual(result.moved, []);
  assert.deepEqual(result.skipped, ['config.json']);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"cross":true}', '源必须保留');
  assert.equal(fs.existsSync(path.join(target, 'config.json')), false, '校验失败的目标副本应被清掉');
});

check('keepBackup=false 时冲突仍完整备份并记录', () => {
  const root = tmpRoot('no-legacy-backup');
  write(path.join(root, 'config.json'), '{"legacy":true}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":true}');
  const result = migrateLegacy(root, UIN, { keepBackup: false });

  assert.equal(result.backupDir, '');
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.moved, ['config.json']);
  assert.equal(result.conflicts.length, 1);
  assert.equal(fs.readFileSync(result.conflicts[0].backupPath, 'utf8'), '{"legacy":true}');
  const persisted = JSON.parse(fs.readFileSync(result.conflictsFile, 'utf8'));
  assert.equal(persisted.conflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}');
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
});

check('冲突已备份并记录但删源失败：保留源与错误，下一次启动可继续恢复', () => {
  const root = tmpRoot('remove-source-fail');
  write(path.join(root, 'config.json'), '{"legacy":true}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":true}');
  const source = path.join(root, 'config.json');
  const realRmSync = fs.rmSync;
  let blocked = 0;
  const patchedRmSync = (targetPath, options) => {
    if (String(targetPath) === source) {
      blocked += 1;
      const error = new Error('simulated file in use');
      error.code = 'EBUSY';
      throw error;
    }
    return realRmSync(targetPath, options);
  };
  const first = withPatchedFs({ rmSync: patchedRmSync }, () => migrateLegacy(root, UIN));

  assert.equal(blocked, 1, '只应拦截一次删源');
  assert.equal(first.conflicts.length, 1, '备份与记录都成功后才尝试删源');
  assert.deepEqual(first.moved, []);
  assert.deepEqual(first.skipped, ['config.json']);
  assert.deepEqual(first.partial, ['config.json']);
  assert.equal(first.errors.some((entry) => entry.stage === 'remove-conflict-source'), true);
  assert.equal(fs.existsSync(source), true, '删源失败时源必须保留');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}');
  assert.equal(JSON.parse(fs.readFileSync(first.conflictsFile, 'utf8')).conflicts.length, 1);

  // 下一次启动（文件不再被占用）：重新备份/记录并删源，目标始终不被旧文件覆盖。
  const second = migrateLegacy(root, UIN);
  assert.deepEqual(second.moved, ['config.json']);
  assert.deepEqual(second.skipped, []);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}');
  assert.equal(JSON.parse(fs.readFileSync(second.conflictsFile, 'utf8')).conflicts.length, 2);
});

check('冲突记录跨次运行追加、冲突备份目录不互相覆盖', () => {
  const root = tmpRoot('append');
  write(path.join(root, 'config.json'), '{"legacy":"v1"}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'config.json'), '{"target":true}');
  const first = migrateLegacy(root, UIN);

  write(path.join(root, 'config.json'), '{"legacy":"v2"}');
  write(path.join(root, 'state.json'), '{"legacyState":true}');
  write(path.join(target, 'state.json'), '{"targetState":true}');
  const second = migrateLegacy(root, UIN);

  assert.equal(first.conflicts.length, 1);
  assert.equal(second.conflicts.length, 2);
  assert.equal(first.conflictDir.startsWith(`${path.join(root, 'backup')}${path.sep}`), true);
  assert.equal(first.conflictDir.includes(`${path.sep}conflicts-`), true);
  assert.notEqual(first.backupDir, second.backupDir, '旧布局备份目录不能同名覆盖');
  assert.notEqual(first.conflictDir, second.conflictDir, '冲突备份目录不能同名覆盖');
  assert.deepEqual(second.conflicts.map((entry) => entry.path).sort(), ['config.json', 'state.json']);
  const persisted = JSON.parse(fs.readFileSync(second.conflictsFile, 'utf8'));
  assert.equal(persisted.conflicts.length, 3);
  assert.deepEqual(persisted.conflicts.map((entry) => entry.path), ['config.json', 'config.json', 'state.json']);
  assert.equal(fs.readFileSync(persisted.conflicts[0].backupPath, 'utf8'), '{"legacy":"v1"}');
  assert.equal(fs.readFileSync(persisted.conflicts[1].backupPath, 'utf8'), '{"legacy":"v2"}');
  assert.equal(fs.readFileSync(persisted.conflicts[2].backupPath, 'utf8'), '{"legacyState":true}');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), '{"target":true}');
  assert.equal(fs.readFileSync(path.join(target, 'state.json'), 'utf8'), '{"targetState":true}');
});

check('类型不同（旧文件 vs 目标目录）：保留目标目录，旧文件完整入冲突备份', () => {
  const root = tmpRoot('type-mismatch');
  write(path.join(root, 'chats'), '{"i-am":"a-legacy-file"}');
  const target = accountDir(root, UIN);
  write(path.join(target, 'chats', 'existing.jsonl'), '{"existing":true}\n');
  const result = migrateLegacy(root, UIN);

  assert.deepEqual(result.moved, ['chats']);
  assert.deepEqual(result.conflicted, ['chats']);
  assert.equal(result.conflicts.length, 1);
  const conflict = result.conflicts[0];
  assert.equal(conflict.path, 'chats');
  assert.equal(conflict.kept, 'target');
  assert.equal(conflict.source.type, 'file');
  assert.equal(conflict.target.type, 'dir');
  assert.equal(fs.readFileSync(conflict.backupPath, 'utf8'), '{"i-am":"a-legacy-file"}');
  assert.equal(fs.readFileSync(path.join(target, 'chats', 'existing.jsonl'), 'utf8'), '{"existing":true}\n');
  assert.equal(fs.existsSync(path.join(root, 'chats')), false);
  assert.equal(result.errors.length, 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
