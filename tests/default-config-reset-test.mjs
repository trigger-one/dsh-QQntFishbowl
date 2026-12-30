/**
 * 3.5.17：把当前配置的通用参数固化为默认配置，并提供「恢复默认配置」。
 *
 * 锁定三件事：
 *   1) defaultConfig() 与当前 dsh-QQntFishbowl 的通用调参对齐（定时任务、表情库、具体账号除外）；
 *   2) 默认值已去隐私化：不包含个人测试窗名称、账号号码等；
 *   3) resetConfig() 会恢复默认值，但保留定时任务、表情库、统计和其他运行状态。
 *
 * Run: node tests/default-config-reset-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotStore, defaultConfig, sanitizeConfig } from '../lib/store.js';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('默认配置对齐当前通用参数', () => {
  const d = defaultConfig();
  assert.equal(d.qqnt.pollMs, 2500);
  assert.equal(d.model.maxRequestBytes, 1048576);
  assert.equal(d.persona.name, '蓝色大肥鱼');
  assert.match(d.persona.prompt, /你叫「蓝色大肥鱼」/);
  assert.deepEqual(d.talk.keywords, ['小鲸鱼', 'DeepSeek', 'deepseek', '大肥鱼', '鲸鱼', '鱼鱼', '蓝色大肥鱼']);
  assert.equal(d.talk.wakeWindowMinutes, 1);
  assert.equal(d.talk.maxWakePerWindow, 1);
  assert.equal('maxWakePerMinute' in d.talk, false);
  assert.equal('maxWakePerHour' in d.talk, false);
  assert.equal(d.talk.engageWindowMs, 120000);
  assert.equal(d.talk.preSleepWaitMs, 180000);
  assert.equal(d.proactive.idleThresholdMs, 21600000);
  assert.equal(d.proactive.checkMinMs, 1200000);
  assert.equal(d.proactive.probability, 0.25);
  assert.equal(d.sticker.maxCandidates, 8);
  assert.equal(d.sticker.maxPerTurn, 5);
  assert.equal(d.quiet.peak.enabled, true);
  assert.equal(d.quiet.peak.pausePolling, true);
  assert.equal(d.debug.verbose, true);
  assert.deepEqual(d.tasks, []);
  assert.equal(d.contextTtl.retentionHours, 72);
  assert.equal(d.contextTtl.keepMinVisible, 6);
  assert.equal(d.contextTtl.scheduleTime, '04:00');
});

test('默认配置已去隐私化（测试窗/路径/账号列表为空）', () => {
  const d = defaultConfig();
  assert.equal(d.qqnt.testChat, '', '测试窗口名称属于个人设置，默认必须为空');
  assert.equal(d.qqnt.driverPath, '');
  assert.equal(d.model.provider, '');
  assert.equal(d.model.model, '');
  assert.deepEqual(d.access.allowChats, []);
  assert.deepEqual(d.access.denySenders, []);
  assert.deepEqual(d.tasks, []);
});

test('sanitizeConfig 空输入得到同一份默认配置', () => {
  assert.deepEqual(sanitizeConfig({}), defaultConfig());
});

test('resetConfig 恢复默认值但保留定时任务、表情库和运行状态', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-reset-'));
  try {
    const dir = path.join(root, 'accounts', '100001');
    fs.mkdirSync(dir, { recursive: true });
    const store = new BotStore(null, { root, dir });
    store.patchConfig({
      qqnt: { testChat: '私人测试窗', pollMs: 4000 },
      persona: { name: '临时人设', prompt: '临时卡文' },
      debug: { verbose: false },
      sticker: { maxPerTurn: 2 },
      tasks: [{ id: 'task-1', label: '早安', time: '08:00', prompt: '说早安', days: [], enabled: true }],
    });
    store.state.stickers.items = [{ hash: 'h1', desc: '笑', enabled: true }];
    store.state.stickers.total = 1;
    store.state.stats.received = 7;
    store.saveState();

    const tasksBefore = JSON.stringify(store.config.tasks);
    const stateBefore = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');

    store.resetConfig();

    assert.equal(store.config.qqnt.testChat, '');
    assert.equal(store.config.qqnt.pollMs, 2500);
    assert.equal(store.config.persona.name, '蓝色大肥鱼');
    assert.match(store.config.persona.prompt, /蓝色大肥鱼/);
    assert.equal(store.config.debug.verbose, true);
    assert.equal(store.config.sticker.maxPerTurn, 5);
    assert.equal(JSON.stringify(store.config.tasks), tasksBefore, '定时任务必须原样保留');
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), stateBefore, 'state.json 不应被重置触碰');

    // 重新实例化，确认重置结果和保留的任务都已落盘
    const reloaded = new BotStore(null, { root, dir });
    assert.equal(reloaded.config.qqnt.testChat, '');
    assert.equal(reloaded.config.persona.name, '蓝色大肥鱼');
    assert.equal(JSON.stringify(reloaded.config.tasks), tasksBefore);
    assert.equal(reloaded.state.stickers.total, 1);
    assert.equal(reloaded.state.stats.received, 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('接口与设置页入口存在', () => {
  const index = fs.readFileSync(path.join(here, 'index.js'), 'utf8');
  const client = fs.readFileSync(path.join(here, 'client.js'), 'utf8');
  assert.ok(index.includes("`${API_PREFIX}/config/reset`"));
  assert.ok(index.includes('store.resetConfig()'));
  assert.ok(client.includes('/config/reset'));
  assert.ok(client.includes('恢复默认配置'));
  assert.match(client, /定时任务、表情库、账号绑定和统计数据都会保留/);
});

for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS ${name}`);
    pass += 1;
  } catch (error) {
    console.log(`FAIL ${name} -> ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
console.log(`default-config-reset-test: ${pass} passed`);
