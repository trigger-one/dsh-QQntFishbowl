/**
 * R03：数据根账号目录迁移的“全新目标、复制并核对、失败不切换”回归。
 *
 * 重点：
 *   1. 只能发布到不存在的目标或空目录；已有内容一律拒绝且原样保留；
 *   2. 复制到 staging 后比对源/目标清单和配对 notes；源目录始终保留；
 *   3. 源在复制途中变化、staging 内容不一致、发布后才校验失败都不得切到坏数据；
 *   4. 发布后的目标若被外部改动，会隔离而不是删除，方便诊断。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  applyDataRootMigration,
  buildTreeManifest,
  diffTreeManifests,
  inspectNotesPair,
  verifyNotesPair,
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
const tmpBase = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dsh-fishbowl-data-root-${tag}-`));
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const makeSource = (root, { notes = true } = {}) => {
  write(path.join(root, 'config.json'), '{"persona":"源设置","v":1}');
  write(path.join(root, 'state.json'), '{"agentSessions":{"g:测试":"qq-g-1"}}');
  write(path.join(root, 'chats', 'g_测试.jsonl'), '{"text":"hi"}\n');
  write(path.join(root, 'panel-thumbs', 'a.png'), Buffer.from([1, 2, 3, 4, 5]));
  if (notes) {
    write(path.join(root, 'notes.key'), '{"version":1,"wrapped":"test-key"}');
    write(path.join(root, 'notes.bin'), 'test-ciphertext');
  }
};
const freshPaths = (tag) => {
  const root = tmpBase(tag);
  return {
    root,
    sourceDir: path.join(root, 'source'),
    targetRoot: path.join(root, 'target'),
    targetDir: path.join(root, 'target', 'accounts', '100000001'),
  };
};

check('全新目标：逐文件校验、写迁移记录、源与旧指针都不动', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('fresh');
  makeSource(sourceDir);
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'fresh' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.copied.files, 6);
  assert.equal(diffTreeManifests(buildTreeManifest(sourceDir), buildTreeManifest(targetDir)).ok, true);
  assert.equal(fs.existsSync(sourceDir), true, '源账号目录必须保留');
  assert.equal(verifyNotesPair(sourceDir, targetDir, { mode: 'overwrite' }).ok, true);
  const record = JSON.parse(fs.readFileSync(path.join(result.runDir, 'manifest.json'), 'utf8'));
  assert.equal(record.kind, 'data-root');
  assert.equal(record.phase, 'done');
  assert.equal(record.source, sourceDir);
  assert.equal(record.target, targetDir);
  assert.equal(record.mode, undefined);
});

check('已经建好的空目标目录可以迁移', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('empty-target');
  makeSource(sourceDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'empty-target' });
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(path.join(targetDir, 'config.json')), true);
  assert.equal(fs.existsSync(sourceDir), true);
});

check('目标账号目录已有内容：一律拒绝，旧目标与源原样保留', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('not-empty');
  makeSource(sourceDir);
  write(path.join(targetDir, 'old.txt'), 'old-target-data');
  write(path.join(targetDir, 'config.json'), '{"old":true}');
  const before = buildTreeManifest(targetDir);
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'not-empty' });
  assert.equal(result.ok, false);
  assert.equal(result.step, 'target-not-empty');
  assert.match(result.error, /全新的目录|已经有内容/);
  assert.equal(diffTreeManifests(before, buildTreeManifest(targetDir)).ok, true, '目标必须完全未被改动');
  assert.equal(fs.readFileSync(path.join(targetDir, 'old.txt'), 'utf8'), 'old-target-data');
  assert.equal(fs.existsSync(sourceDir), true);
  assert.equal(fs.existsSync(path.join(targetRoot, '.dsh-QQntFishbowl-migration')), false, '拒绝时不应开始写入迁移目录');
});

check('目标账号路径是文件时明确拒绝', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('target-file');
  makeSource(sourceDir);
  write(targetDir, 'not a directory');
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'target-file' });
  assert.equal(result.ok, false);
  assert.equal(result.step, 'validate');
  assert.match(result.error, /不是目录/);
  assert.equal(fs.existsSync(sourceDir), true);
});

check('源目录不存在时明确失败（不再 0 字节通过）', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('missing-source');
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'missing-source' });
  assert.equal(result.ok, false);
  assert.equal(result.step, 'validate');
  assert.match(result.error, /源账号目录不存在/);
});

check('源和目标是同一个账号目录时拒绝', () => {
  const { sourceDir, targetRoot } = freshPaths('same-path');
  makeSource(sourceDir);
  const result = applyDataRootMigration({ sourceDir, targetDir: sourceDir, targetRoot, runId: 'same-path' });
  assert.equal(result.ok, false);
  assert.equal(result.step, 'validate');
  assert.match(result.error, /就是源账号目录/);
  assert.equal(fs.existsSync(path.join(sourceDir, 'config.json')), true);
});

check('notes 不成对时拒绝迁移并保留源、不发布目标', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('notes-broken');
  makeSource(sourceDir, { notes: false });
  write(path.join(sourceDir, 'notes.bin'), 'only-bin');
  const before = inspectNotesPair(sourceDir);
  assert.equal(before.hasBin && !before.hasKey, true);
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'notes-broken' });
  assert.equal(result.ok, false);
  assert.equal(result.step, 'verify');
  assert.match(result.error, /notes/);
  assert.equal(fs.existsSync(targetDir), false, '校验失败不应发布目标');
  assert.equal(fs.existsSync(path.join(sourceDir, 'config.json')), true);
});

check('没有 notes 的账号目录也可以完整迁移', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('no-notes');
  makeSource(sourceDir, { notes: false });
  const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'no-notes' });
  assert.equal(result.ok, true, result.error);
  assert.equal(diffTreeManifests(buildTreeManifest(sourceDir), buildTreeManifest(targetDir)).ok, true);
  assert.equal(result.notes.bin, undefined);
});

check('复制途中源目录发生变化：取消复制，不发布目标', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('source-changed');
  makeSource(sourceDir);
  const originalCpSync = fs.cpSync;
  let tampered = false;
  fs.cpSync = (from, to, options) => {
    originalCpSync(from, to, options);
    if (!tampered && String(to).includes('data-root')) {
      tampered = true;
      fs.appendFileSync(path.join(sourceDir, 'state.json'), '\nchanged');
    }
  };
  try {
    const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'source-changed' });
    assert.equal(tampered, true);
    assert.equal(result.ok, false);
    assert.equal(result.step, 'copy');
    assert.equal(fs.existsSync(targetDir), false, '失败时不得发布目标');
    assert.equal(fs.existsSync(path.join(sourceDir, 'config.json')), true);
  } finally {
    fs.cpSync = originalCpSync;
  }
});

check('staging 复制后同大小但 SHA-256 不一致：拒绝发布，源与目标不变', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('sha-mismatch');
  makeSource(sourceDir);
  const configPath = path.join(sourceDir, 'config.json');
  const sourceText = fs.readFileSync(configPath, 'utf8');
  const originalCpSync = fs.cpSync;
  let tampered = false;
  fs.cpSync = (from, to, options) => {
    originalCpSync(from, to, options);
    if (!tampered && String(to).includes('data-root')) {
      tampered = true;
      // Same byte length, different content: a byte-count-only checker would pass.
      fs.writeFileSync(path.join(to, 'config.json'), 'X'.repeat(Buffer.byteLength(sourceText)));
    }
  };
  try {
    const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'sha-mismatch' });
    assert.equal(tampered, true);
    assert.equal(result.ok, false, 'SHA-256 不一致必须失败');
    assert.match(result.error, /不一致|SHA-256/);
    assert.equal(fs.existsSync(targetDir), false, '失败时不得发布目标');
    assert.equal(fs.existsSync(configPath), true, '源必须保留');
  } finally {
    fs.cpSync = originalCpSync;
  }
});

check('复制后目标被别的进程占用：拒绝发布，占用者的内容不被覆盖', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('target-race');
  makeSource(sourceDir);
  const originalCpSync = fs.cpSync;
  let intruded = false;
  fs.cpSync = (from, to, options) => {
    originalCpSync(from, to, options);
    if (!intruded && String(to).includes('data-root')) {
      intruded = true;
      write(path.join(targetDir, 'intruder.txt'), 'not ours');
    }
  };
  try {
    const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'target-race' });
    assert.equal(intruded, true);
    assert.equal(result.ok, false);
    assert.equal(result.step, 'publish');
    assert.match(result.error, /已经不是空目录/);
    assert.equal(fs.readFileSync(path.join(targetDir, 'intruder.txt'), 'utf8'), 'not ours');
    assert.equal(fs.existsSync(path.join(targetDir, 'config.json')), false, '不得覆盖占用者目录');
    assert.equal(fs.existsSync(path.join(sourceDir, 'config.json')), true);
  } finally {
    fs.cpSync = originalCpSync;
  }
});

check('发布后清单不一致：隔离已发布的坏目标，旧目录不受影响', () => {
  const { sourceDir, targetRoot, targetDir } = freshPaths('post-publish');
  makeSource(sourceDir);
  const originalRenameSync = fs.renameSync;
  let tampered = false;
  fs.renameSync = (from, to) => {
    originalRenameSync(from, to);
    if (!tampered && String(from).includes('data-root') && path.resolve(String(to)) === path.resolve(targetDir)) {
      tampered = true;
      write(path.join(targetDir, 'extra.txt'), 'appeared just after publish');
    }
  };
  try {
    const result = applyDataRootMigration({ sourceDir, targetDir, targetRoot, runId: 'post-publish' });
    assert.equal(tampered, true);
    assert.equal(result.ok, false);
    assert.equal(result.step, 'publish');
    assert.match(result.error, /不一致/);
    assert.equal(fs.existsSync(targetDir), false, '坏目标不能留在正式位置');
    const quarantined = fs
      .readdirSync(path.join(targetRoot, 'accounts'))
      .filter((name) => name.startsWith('100000001.failed-'));
    assert.equal(quarantined.length, 1, '坏目标应保留在 diagnostic 隔离目录');
    assert.equal(fs.existsSync(path.join(targetRoot, 'accounts', quarantined[0], 'extra.txt')), true);
    assert.equal(fs.existsSync(sourceDir), true, '源必须保留');
  } finally {
    fs.renameSync = originalRenameSync;
  }
});

console.log(`data-root-migration-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
