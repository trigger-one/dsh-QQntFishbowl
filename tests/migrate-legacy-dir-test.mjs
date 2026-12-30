/**
 * M09/A11：旧数据目录（fishbowl / qq-bot → dsh-QQntFishbowl）staged 迁移回归。
 *
 * 重点：
 *   1. 先复制到 staging 并校验，再发布新目录；旧目录只改名留备份，不删除；
 *   2. 旧版本留下的半成品新目录会被隔离，随后用完整旧目录重建；
 *   3. 新目录有独立数据时不覆盖，缺失文件补齐、冲突保留双方；
 *   4. 崩溃留下的 manifest 可恢复（已发布收尾 / 源缺失恢复）；
 *   5. settings.dataRoot 指向旧目录内部时随迁移修正。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { buildTreeManifest, migrateRenamedDataDir } from '../lib/migrate.js';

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
const tmpBase = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dsh-fishbowl-legacy-dir-${tag}-`));
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const listMatching = (dir, prefix) => {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
};

/* 1. 正常迁移：staging 校验、旧目录留备份、dataRoot 指针修正。 */
check('旧数据目录完整迁移并保留备份（含 dataRoot 指针修正）', () => {
  const base = tmpBase('fresh');
  const open = path.join(base, 'fishbowl');
  const newer = path.join(base, 'dsh-QQntFishbowl');
  write(path.join(open, 'config.json'), '{"persona":"legacy"}');
  write(path.join(open, 'accounts', '100000001', 'state.json'), '{"agentSessions":{"g:旧":"qq-g-1"}}');
  write(path.join(open, 'chats', 'g_x.jsonl'), '{"text":"hi"}\n');
  write(path.join(open, 'custom', 'data.txt'), 'custom-data');
  write(path.join(open, 'settings.json'), JSON.stringify({ dataRoot: path.join(open, 'custom') }, null, 2));
  const logs = [];
  const result = migrateRenamedDataDir({ bases: [base], log: (...args) => logs.push(args) });
  assert.equal(result.migrated.length, 1);
  assert.equal(fs.existsSync(path.join(newer, 'config.json')), true);
  assert.equal(fs.existsSync(path.join(newer, 'accounts', '100000001', 'state.json')), true);
  assert.equal(fs.existsSync(path.join(newer, 'chats', 'g_x.jsonl')), true);
  assert.equal(fs.existsSync(open), false, '旧目录应改名离开原路径');
  const backups = listMatching(base, 'fishbowl.migrated-');
  assert.equal(backups.length, 1, '旧目录必须保留为 .migrated-* 备份');
  assert.equal(fs.existsSync(path.join(base, backups[0], 'config.json')), true);
  const settings = JSON.parse(fs.readFileSync(path.join(newer, 'settings.json'), 'utf8'));
  assert.equal(settings.dataRoot, path.join(newer, 'custom'), 'dataRoot 指向旧目录内部时应改到新目录');
  assert.ok(logs.some(([kind, text]) => kind === 'info' && text.includes('旧数据目录迁移完成')));
  assert.ok(buildTreeManifest(newer).fileCount >= 5, '新目录应包含全部旧文件（另含 settings 迁移前备份）');
});

/* 2. 旧版本半成品新目录：隔离后从完整旧目录重建。 */
check('半成品新目录被隔离并用完整旧目录重建', () => {
  const base = tmpBase('partial');
  const open = path.join(base, 'fishbowl');
  const newer = path.join(base, 'dsh-QQntFishbowl');
  write(path.join(open, 'config.json'), '{"persona":"legacy"}');
  write(path.join(open, 'state.json'), '{"state":1}');
  write(path.join(open, 'chats', 'g_x.jsonl'), 'line1\nline2\n');
  // 旧版本 cp 中断留下的 newDir：只有 config，缺 state/chats。
  write(path.join(newer, 'config.json'), '{"persona":"legacy"}');
  const logs = [];
  const result = migrateRenamedDataDir({ bases: [base], log: (...args) => logs.push(args) });
  assert.equal(result.migrated.length, 1);
  assert.equal(fs.existsSync(path.join(newer, 'state.json')), true, '重建后应有完整旧数据');
  assert.equal(fs.existsSync(path.join(newer, 'chats', 'g_x.jsonl')), true);
  assert.equal(fs.existsSync(open), false);
  const quarantined = listMatching(base, 'dsh-QQntFishbowl.incomplete-');
  assert.equal(quarantined.length, 1, '半成品新目录应被隔离保留而非删除');
  assert.equal(fs.existsSync(path.join(base, quarantined[0], 'config.json')), true, '隔离目录内容保留');
  assert.ok(result.migrated[0].quarantined);
  assert.ok(logs.some(([kind, text]) => kind === 'warn' && text.includes('半成品')));
});

check('半成品新目录中的截断文件（旧内容的字节前缀）也按中断复制重建', () => {
  const base = tmpBase('truncated');
  const open = path.join(base, 'fishbowl');
  const newer = path.join(base, 'dsh-QQntFishbowl');
  const full = '{"persona":"legacy","full":true}';
  write(path.join(open, 'config.json'), full);
  write(path.join(open, 'state.json'), '{"state":1}');
  write(path.join(newer, 'config.json'), full.slice(0, 12));
  const result = migrateRenamedDataDir({ bases: [base], log: () => {} });
  assert.equal(result.migrated.length, 1);
  assert.equal(fs.readFileSync(path.join(newer, 'config.json'), 'utf8'), full, '截断文件必须用完整旧数据重建');
  assert.equal(fs.existsSync(path.join(newer, 'state.json')), true);
  assert.equal(fs.existsSync(open), false);
});

/* 3. 新目录有独立新数据：不覆盖，补缺失、冲突留双方。 */
check('新目录独立数据不被覆盖，冲突保留双方', () => {
  const base = tmpBase('merge');
  const open = path.join(base, 'fishbowl');
  const newer = path.join(base, 'dsh-QQntFishbowl');
  write(path.join(open, 'config.json'), '{"legacy":true}');
  write(path.join(open, 'old-only.txt'), 'old only');
  write(path.join(newer, 'config.json'), '{"target":true}');
  write(path.join(newer, 'new-only.txt'), 'new only');
  const result = migrateRenamedDataDir({ bases: [base], log: () => {} });
  assert.equal(result.migrated.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(newer, 'config.json'), 'utf8')).target, true, '目标配置不应被覆盖');
  assert.equal(fs.readFileSync(path.join(newer, 'new-only.txt'), 'utf8'), 'new only');
  assert.equal(fs.readFileSync(path.join(newer, 'old-only.txt'), 'utf8'), 'old only', '旧目录独有文件应补齐');
  assert.equal(result.conflicts.length, 1, 'config.json 应记录为冲突');
  assert.equal(result.conflicts[0].path, 'config.json');
  const conflictDir = result.migrated[0].conflictDir;
  assert.ok(conflictDir && fs.existsSync(path.join(conflictDir, 'config.json')), '源版本必须留冲突备份');
  assert.equal(fs.readFileSync(path.join(conflictDir, 'config.json'), 'utf8'), '{"legacy":true}');
  assert.equal(fs.existsSync(open), false);
  assert.equal(listMatching(base, 'fishbowl.migrated-').length, 1);
});

/* 4. 崩溃恢复：已发布但未收尾时，恢复只补备份不改数据。 */
check('崩溃恢复：已发布目录保留，旧目录补做备份', () => {
  const base = tmpBase('recover-published');
  const open = path.join(base, 'fishbowl');
  const newer = path.join(base, 'dsh-QQntFishbowl');
  write(path.join(open, 'config.json'), '{"same":true}');
  write(path.join(newer, 'config.json'), '{"same":true}');
  const runDir = path.join(base, '.dsh-QQntFishbowl-migration', 'data-dir', 'run-published');
  write(path.join(runDir, 'manifest.json'), JSON.stringify({
    version: 1,
    kind: 'legacy-data-dir',
    phase: 'published',
    source: open,
    target: newer,
    stage: path.join(runDir, 'stage'),
    backup: path.join(open, '.migrated-test'),
  }));
  migrateRenamedDataDir({ bases: [base], log: () => {} });
  assert.equal(fs.existsSync(open), false, '已发布后旧目录应被归档');
  assert.equal(fs.existsSync(path.join(newer, 'config.json')), true);
  assert.equal(listMatching(base, 'fishbowl.migrated-').length, 1);
});

/* 5. 崩溃恢复：源已移动而目标未发布时，恢复源目录后重试迁移。 */
check('崩溃恢复：目标未发布时从备份恢复源并重试迁移', () => {
  const base = tmpBase('recover-source');
  const open = path.join(base, 'fishbowl');
  const newer = path.join(base, 'dsh-QQntFishbowl');
  const backup = path.join(base, 'fishbowl.migrated-test');
  write(path.join(backup, 'config.json'), '{"recovered":true}');
  const runDir = path.join(base, '.dsh-QQntFishbowl-migration', 'data-dir', 'run-source-moved');
  write(path.join(runDir, 'manifest.json'), JSON.stringify({
    version: 1,
    kind: 'legacy-data-dir',
    phase: 'source-moved',
    source: open,
    target: newer,
    stage: path.join(runDir, 'stage'),
    backup,
  }));
  const result = migrateRenamedDataDir({ bases: [base], log: () => {} });
  assert.equal(result.migrated.length, 1, '恢复源后应重新迁移成功');
  assert.equal(fs.existsSync(path.join(newer, 'config.json')), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(newer, 'config.json'), 'utf8')).recovered, true);
  assert.equal(fs.existsSync(open), false);
});

console.log(`migrate-legacy-dir-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
