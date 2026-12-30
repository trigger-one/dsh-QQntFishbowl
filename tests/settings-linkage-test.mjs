/**
 * 3.5.29：设置页到实际行为的连通性回归。
 *
 * 这些检查防止设置页「看起来改了 / 提示保存了」，后端却仍走旧语义：
 *   - 普通参数保存不能误判为提示词变更（否则会打断回合、重建会话）；
 *   - 只改名仍要同步人设卡文；清空关键词要真的清空；
 *   - 日志与测试页也有同一个底部保存入口；列表保存后回填输入框；
 *   - 数据目录冲突、手动任务失败时把原因交到界面；
 *   - 可选功能加载失败不影响主插件，异步 extras 就绪后再注册工具。
 *
 * 跑法：node tests/settings-linkage-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BotStore, sanitizeConfig } from '../lib/store.js';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(here, name), 'utf8');
const client = read('client.js');
const index = read('index.js');
const engine = read('lib/engine.js');
const features = read('lib/features.js');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(`${name} — ${error?.message ?? error}`);
    console.log(`FAIL ${name} — ${error?.message ?? error}`);
  }
}

function withStore(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-linkage-'));
  try {
    const dir = path.join(root, 'accounts', '100001');
    fs.mkdirSync(dir, { recursive: true });
    return fn(new BotStore(null, { root, dir }), dir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await test('只改名字的 patch 仍会同步人设卡文', () => {
  withStore((store) => {
    const before = store.config.persona.prompt;
    assert.match(before, /蓝色大肥鱼/);
    store.patchConfig({ persona: { name: '新鱼' } });
    assert.equal(store.config.persona.name, '新鱼');
    assert.match(store.config.persona.prompt, /新鱼/);
    assert.ok(!store.config.persona.prompt.includes('蓝色大肥鱼'));
  });
});

await test('显式空关键词不回落默认词并已落盘', () => {
  withStore((store, dir) => {
    store.patchConfig({ talk: { keywords: [] } });
    assert.deepEqual(store.config.talk.keywords, []);
    const reloaded = new BotStore(null, { root: path.dirname(path.dirname(dir)), dir });
    assert.deepEqual(reloaded.config.talk.keywords, []);
  });
});

await test('会话名拆分只认逗号/换行，保留名字里的空格', () => {
  const found = client.match(/function splitNameList\(value\) \{[\s\S]*?\n    \}/);
  assert.ok(found, '找不到 splitNameList');
  const splitNameList = new Function(`return (${found[0]});`)();
  assert.deepEqual(splitNameList('Test Group, Tom Lee\n 群 一，另一群 '), ['Test Group', 'Tom Lee', '群 一', '另一群']);
});

await test('保存只带真正改变的人设字段；改提示词仍会重建', () => {
  assert.match(client, /if \(draft\.persona\.name !== \(current\.name \?\? ''\)\) changed\.name = draft\.persona\.name;/);
  assert.match(client, /if \(draft\.persona\.prompt !== \(current\.prompt \?\? ''\)\) changed\.prompt = draft\.persona\.prompt;/);
  assert.match(client, /if \(systemPrompt !== String\(current\.systemPrompt \?\? ''\)\) changed\.systemPrompt = systemPrompt;/);
  assert.ok(client.includes('persona: await personaPatch()'));
  assert.ok(index.includes("personaPatch.prompt !== oldPersona.prompt"));
  assert.ok(index.includes("personaPatch.name !== oldPersona.name"));
  assert.ok(engine.includes("quotedSelf"));
});

await test('列表保存后把服务端结果回填到输入框', () => {
  assert.ok(client.includes('setLists(listsFromConfig(fromConfig(result.config)))'));
  assert.ok(client.includes('value: lists.mute'));
  assert.ok(client.includes('muteKeywords: splitNameList(lists.mute)'));
  assert.ok(client.includes('allowChats: splitNameList(lists.chats)'));
});

await test('修改提示词或改名重建所有活会话，不只当前一个', () => {
  assert.ok(index.includes('const keys = new Set([...sessionChat.sessions.keys(), engine.currentChatKey].filter(Boolean));'));
  assert.ok(index.includes('提示词已更新，已重建会话 ${key}（历史保留）'));
});

await test('日志与测试页有同一个底部保存入口', () => {
  const start = client.indexOf('const logsTab = h(');
  const end = client.indexOf('const body = tab ===', start);
  assert.ok(start > 0 && end > start);
  const block = client.slice(start, end);
  assert.ok(block.includes("className: 'qqb-footer'"));
  assert.ok(block.includes('onClick: save'));
  assert.ok(block.includes("busy === 'save'"));
});

await test('接口错误带 data，网络盘确认分支可达，旧的数据根合并/覆盖分支已移除', () => {
  assert.ok(client.includes('error.data = data || {}'));
  assert.ok(client.includes('const data = error?.data || {};'));
  assert.ok(client.includes('if (data.needRisk)'));
  assert.ok(client.includes('riskAccepted: true'));
  assert.ok(client.includes("api('/data/root', { path: target })"));
  assert.ok(!client.includes('data.needChoice'));
  assert.ok(!client.includes("migrateRoot('merge')"));
  assert.ok(!client.includes("migrateRoot('overwrite')"));
});

await test('手动运行定时任务时顶层透传失败原因', () => {
  assert.ok(index.includes("let error = result.error;"));
  assert.ok(index.includes("if (!ok && !error) error = result.skipped ? '任务被跳过' : '发送失败';"));
  assert.ok(index.includes("return json({ ok, ...(error ? { error } : {}), result, status });"));
  assert.ok(client.includes("result.result?.error || result.error || '发送失败'"));
});

await test('extras 必须是有效模块，异步就绪后才注册工具', () => {
  assert.ok(features.includes("if (typeof feature.registerTools !== 'function' && typeof feature.taskData !== 'function')"));
  assert.ok(features.includes('const version = encodeURIComponent(String(fs.statSync(entry).mtimeMs))'));
  assert.ok(index.includes('const featuresReady = loadFeatures({ rootDir, log })'));
  assert.ok(index.includes('void featuresReady.then(() => sessionChat.registerGlobalTools(hostCtx));'));
});

await test('未用关键词不再被设置页的空数组误放回默认', () => {
  assert.deepEqual(sanitizeConfig({ talk: { keywords: [], muteKeywords: [] } }).talk.keywords, []);
  assert.deepEqual(sanitizeConfig({ talk: { muteKeywords: [] } }).talk.muteKeywords, []);
});

await test('修改主动检查间隔会重排运行中的循环', () => {
  assert.ok(index.includes('next.proactive.checkMinMs !== before.proactive.checkMinMs'));
  assert.ok(index.includes('next.proactive.checkMaxMs !== before.proactive.checkMaxMs'));
  assert.ok(index.includes('next.enabled && next.proactive.enabled ? engine.startProactiveLoop() : engine.stopProactiveLoop()'));
});

await test('切换记忆系统会先停回合，再同步并重建全部会话', () => {
  assert.ok(index.includes("Object.prototype.hasOwnProperty.call(memoryPatch, 'enabled')"));
  assert.ok(index.includes('if (touchesPrompt || touchesMemory) {'));
  assert.ok(index.includes('sessionChat.syncMemoryTools();'));
  assert.ok(index.includes('const disposed = await sessionChat.invalidateAll().catch(() => []);'));
  assert.ok(index.includes('const settled = await settleTurns(touchesPrompt ? \'保存提示词\' : \'切换记忆系统\');'));
});

console.log(`\nsettings-linkage-test: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((item) => `  - ${item}`).join('\n'));
  process.exitCode = 1;
}
