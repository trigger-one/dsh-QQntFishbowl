/**
 * 3.5.39：数据根迁移携带当前数据根中已验证可用的 extras 功能。
 *
 * 关注点：
 *   1. 只有真正注册出工具或提供 taskData 的已加载功能才在计划里；
 *   2. 功能目录随账号一起到全新目标，源目录保留，清单和结果可追踪；
 *   3. 目标已有功能目录、功能发布失败或发布途中被占用时，账号根不切换，
 *      不覆盖对方内容，源数据保持原样；
 *   4. index.js 在迁移后按新根重载功能并刷新工具注册。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { applyDataRootMigration, buildTreeManifest, diffTreeManifests } from '../lib/migrate.js';
import { migratableFeatureDirs, recordFeatureRegistration } from '../lib/features.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    fail += 1;
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
  }
};

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const tmpBase = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dsh-fishbowl-extras-root-${tag}-`));

function fixture(tag, names = ['weather', 'tasks']) {
  const base = tmpBase(tag);
  const sourceRoot = path.join(base, 'source-root');
  const sourceDir = path.join(sourceRoot, 'accounts', '100000001');
  const targetRoot = path.join(base, 'target-root');
  const targetDir = path.join(targetRoot, 'accounts', '100000001');
  write(path.join(sourceDir, 'config.json'), '{"persona":"源设置"}');
  write(path.join(sourceDir, 'state.json'), '{"ok":true}');
  const host = {
    dir: path.join(sourceRoot, 'extras'),
    list: [],
    errors: [],
    byId: new Map(),
    registrations: new Map(),
  };
  for (const name of names) {
    const dir = path.join(sourceRoot, 'extras', name);
    write(path.join(dir, 'index.mjs'), `export default { id: '${name}' }\n`);
    write(path.join(dir, 'data', 'settings.json'), `{"feature":"${name}"}`);
    const feature = {
      id: name,
      title: name,
      __name: name,
      __dir: dir,
      registerTools() {},
    };
    host.list.push(feature);
    host.byId.set(name, feature);
  }
  return { base, sourceRoot, sourceDir, targetRoot, targetDir, host };
}

function featureInputs(sourceRoot, targetRoot, plan) {
  return plan.items.map((item) => ({
    id: item.id,
    sourceDir: item.sourceDir,
    targetDir: path.join(targetRoot, item.relativeDir),
  }));
}

check('迁移计划只带走已加载且注册成功或提供 taskData 的功能', () => {
  const { sourceRoot, host } = fixture('plan', ['weather', 'tasks', 'dormant', 'failed']);
  write(path.join(sourceRoot, 'extras', 'unused', 'data.txt'), 'not loaded');
  const weather = host.byId.get('weather');
  const tasks = host.byId.get('tasks');
  const failed = host.byId.get('failed');
  recordFeatureRegistration(host, weather, { ok: true, tools: ['weather_query'] });
  tasks.taskData = async () => ({ ok: true });
  recordFeatureRegistration(host, failed, { ok: false, error: 'boom' });
  const plan = migratableFeatureDirs({ rootDir: sourceRoot, host });
  assert.deepEqual(plan.items.map((item) => item.id), ['weather', 'tasks']);
  assert.deepEqual(plan.skipped.map((item) => item.id).sort(), ['dormant', 'failed']);
  assert.ok(!plan.items.some((item) => item.id === 'unused'), '没加载的 extras 目录不能带走');
  assert.equal(plan.items.find((item) => item.id === 'weather').relativeDir, 'extras/weather');
});

check('功能目录随账号复制到全新根，源目录保留，manifest 记录实际文件数', () => {
  const { sourceRoot, sourceDir, targetRoot, targetDir, host } = fixture('copy');
  recordFeatureRegistration(host, 'weather', { ok: true, tools: ['weather_query'] });
  recordFeatureRegistration(host, 'tasks', { ok: true, tools: ['tasks_run'] });
  const plan = migratableFeatureDirs({ rootDir: sourceRoot, host });
  const before = buildTreeManifest(sourceRoot);
  const result = applyDataRootMigration({
    sourceDir,
    targetDir,
    targetRoot,
    featureDirs: featureInputs(sourceRoot, targetRoot, plan),
    runId: 'extras-copy',
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.features.map((item) => item.id), ['weather', 'tasks']);
  assert.equal(result.features.every((item) => item.copied.files === 2), true);
  for (const name of ['weather', 'tasks']) {
    const src = path.join(sourceRoot, 'extras', name);
    const dst = path.join(targetRoot, 'extras', name);
    assert.equal(diffTreeManifests(buildTreeManifest(src), buildTreeManifest(dst)).ok, true, `${name} 必须与源一致`);
    assert.equal(fs.readFileSync(path.join(src, 'data', 'settings.json'), 'utf8'), `{"feature":"${name}"}`, '源必须保留');
  }
  assert.equal(diffTreeManifests(before, buildTreeManifest(sourceRoot)).ok, true, '整个源根都不应被改动');
  const record = JSON.parse(fs.readFileSync(path.join(result.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(record.features.map((item) => item.id), ['weather', 'tasks']);
  assert.equal(record.features[0].source, path.join(sourceRoot, 'extras', 'weather'));
  assert.equal(record.features[0].target, path.join(targetRoot, 'extras', 'weather'));
});

check('目标已有同名功能目录：拒绝且不发布账号，不创建迁移暂存', () => {
  const { sourceRoot, sourceDir, targetRoot, targetDir, host } = fixture('occupied');
  recordFeatureRegistration(host, 'weather', { ok: true, tools: ['weather_query'] });
  recordFeatureRegistration(host, 'tasks', { ok: true, tools: ['tasks_run'] });
  const plan = migratableFeatureDirs({ rootDir: sourceRoot, host });
  write(path.join(targetRoot, 'extras', 'weather', 'keep.txt'), 'other instance');
  const result = applyDataRootMigration({
    sourceDir,
    targetDir,
    targetRoot,
    featureDirs: featureInputs(sourceRoot, targetRoot, plan),
  });
  assert.equal(result.ok, false);
  assert.equal(result.step, 'target-not-empty');
  assert.equal(fs.readFileSync(path.join(targetRoot, 'extras', 'weather', 'keep.txt'), 'utf8'), 'other instance');
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(path.join(targetRoot, '.dsh-QQntFishbowl-migration')), false);
  assert.equal(fs.existsSync(path.join(sourceDir, 'config.json')), true);
});

check('功能目标路径不在 extras 内或出现重复：拒绝，不写目标', () => {
  const { sourceDir, targetRoot, targetDir, sourceRoot, host } = fixture('bad-target', ['weather']);
  recordFeatureRegistration(host, 'weather', { ok: true, tools: ['weather_query'] });
  const plan = migratableFeatureDirs({ rootDir: sourceRoot, host });
  const outside = applyDataRootMigration({
    sourceDir,
    targetDir,
    targetRoot,
    featureDirs: [{ id: 'weather', sourceDir: plan.items[0].sourceDir, targetDir: path.join(targetRoot, 'config') }],
  });
  assert.equal(outside.ok, false);
  assert.match(outside.error, /extras/);
  const duplicated = applyDataRootMigration({
    sourceDir,
    targetDir,
    targetRoot,
    featureDirs: [
      { id: 'a', sourceDir: plan.items[0].sourceDir, targetDir: path.join(targetRoot, 'extras', 'same') },
      { id: 'b', sourceDir: plan.items[0].sourceDir, targetDir: path.join(targetRoot, 'extras', 'same') },
    ],
  });
  assert.equal(duplicated.ok, false);
  assert.match(duplicated.error, /重复/);
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(path.join(targetRoot, 'extras')), false);
});

check('第二个功能发布失败：已发布账号与第一个功能都隔离，源数据保留', () => {
  const { sourceRoot, sourceDir, targetRoot, targetDir, host } = fixture('publish-rollback');
  recordFeatureRegistration(host, 'weather', { ok: true, tools: ['weather_query'] });
  recordFeatureRegistration(host, 'tasks', { ok: true, tools: ['tasks_run'] });
  const plan = migratableFeatureDirs({ rootDir: sourceRoot, host });
  const secondTarget = path.join(targetRoot, 'extras', 'tasks');
  const originalRenameSync = fs.renameSync;
  const originalCpSync = fs.cpSync;
  let injected = false;
  fs.renameSync = (from, to) => {
    if (!injected && path.resolve(String(to)) === path.resolve(secondTarget)) {
      throw new Error('injected feature publish failure');
    }
    return originalRenameSync(from, to);
  };
  fs.cpSync = (from, to, options) => {
    if (path.resolve(String(to)) === path.resolve(secondTarget)) {
      injected = true;
      throw new Error('injected feature publish fallback failure');
    }
    return originalCpSync(from, to, options);
  };
  try {
    const before = buildTreeManifest(sourceRoot);
    const result = applyDataRootMigration({
      sourceDir,
      targetDir,
      targetRoot,
      featureDirs: featureInputs(sourceRoot, targetRoot, plan),
      runId: 'extras-publish-rollback',
    });
    assert.equal(injected, true);
    assert.equal(result.ok, false);
    assert.equal(result.step, 'publish');
    assert.match(result.error, /tasks|可选功能/);
    assert.equal(fs.existsSync(targetDir), false, '账号目标不能留在正式位置');
    assert.equal(fs.existsSync(path.join(targetRoot, 'extras', 'weather')), false, '先发布的功能也要隔离');
    assert.equal(fs.existsSync(secondTarget), false, `失败的功能不能占正式位置：${fs.existsSync(secondTarget)}`);
    const accountNames = fs.readdirSync(path.join(targetRoot, 'accounts'));
    assert.equal(accountNames.filter((name) => name.startsWith('100000001.failed-')).length, 1);
    const extrasNames = fs.readdirSync(path.join(targetRoot, 'extras'));
    assert.equal(extrasNames.filter((name) => name.startsWith('weather.failed-')).length, 1);
    assert.equal(fs.existsSync(path.join(sourceRoot, 'extras', 'weather', 'index.mjs')), true);
    assert.equal(fs.existsSync(path.join(sourceRoot, 'extras', 'tasks', 'index.mjs')), true);
    assert.equal(diffTreeManifests(before, buildTreeManifest(sourceRoot)).ok, true);
  } finally {
    fs.renameSync = originalRenameSync;
    fs.cpSync = originalCpSync;
  }
});

check('复制后被别的程序占住功能目标：不覆盖占用者，只隔离自己的账号副本', () => {
  const { sourceRoot, sourceDir, targetRoot, targetDir, host } = fixture('feature-race', ['weather']);
  recordFeatureRegistration(host, 'weather', { ok: true, tools: ['weather_query'] });
  const plan = migratableFeatureDirs({ rootDir: sourceRoot, host });
  const originalRenameSync = fs.renameSync;
  let injected = false;
  fs.renameSync = (from, to) => {
    const result = originalRenameSync(from, to);
    if (!injected && path.resolve(String(to)) === path.resolve(targetDir)) {
      injected = true;
      write(path.join(targetRoot, 'extras', 'weather', 'intruder.txt'), 'not ours');
    }
    return result;
  };
  try {
    const result = applyDataRootMigration({
      sourceDir,
      targetDir,
      targetRoot,
      featureDirs: featureInputs(sourceRoot, targetRoot, plan),
      runId: 'extras-feature-race',
    });
    assert.equal(injected, true);
    assert.equal(result.ok, false);
    assert.equal(result.step, 'publish');
    assert.equal(fs.readFileSync(path.join(targetRoot, 'extras', 'weather', 'intruder.txt'), 'utf8'), 'not ours');
    assert.equal(fs.existsSync(path.join(targetRoot, 'extras', 'weather', 'index.mjs')), false);
    assert.equal(fs.existsSync(targetDir), false);
    assert.equal(fs.readdirSync(path.join(targetRoot, 'accounts')).filter((name) => name.startsWith('100000001.failed-')).length, 1);
    assert.equal(fs.existsSync(path.join(sourceDir, 'config.json')), true);
  } finally {
    fs.renameSync = originalRenameSync;
  }
});

check('index.js 迁移时按当前根生成功能计划，成功后按新根加载并刷新工具', () => {
  const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(source, /migratableFeatureDirs\(\{ rootDir: currentRoot, host: features \}\)/);
  assert.match(source, /featureDirs:\s*featurePlan\.items\.map/);
  assert.match(source, /await loadFeatures\(\{ rootDir: targetRoot, log \}\)/);
  assert.match(source, /Object\.assign\(features, reloadedFeatures\)/);
  assert.match(source, /sessionChat\.reloadFeatureTools\(\)/);
});

console.log(`extras-root-migration-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
