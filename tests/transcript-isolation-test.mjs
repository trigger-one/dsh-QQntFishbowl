/**
 * 账号切换后的转写隔离回归：
 *   - 在途 poll 的旧账号结果不得写入新账号 chats/*.jsonl；
 *   - 延迟轮次摘要 / 历史摘要回填在切号后一律丢弃，不得写新账号 chats/*.idx.json；
 *   - 定时任务/发送在切号后不得开新账号轮次、写新账号 state 或发到新账号同名会话；
 *   - /whois 的旧账号结果不得改写新账号的 people/names 或历史转写；
 *   - 过期的发送/表情/同名提示同样丢弃并记安全日志。
 *
 * 复现全部使用临时账号目录，不接触真实数据，也不修改仓库外的持久数据。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import { BotStore } from '../lib/store.js';
import { ChatEngine } from '../lib/engine.js';
import { QqntUiClient } from '../lib/qqnt.js';

let pass = 0;
let fail = 0;
const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-transcript-isolation-'));
let seq = 0;

async function check(label, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${label}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${label}: ${error?.message ?? error}`);
  }
}

function makeAccounts(name) {
  seq += 1;
  const root = path.join(tempBase, `${seq}-${name}`);
  const dirA = path.join(root, 'accounts', '100000001');
  const dirB = path.join(root, 'accounts', '100000002');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const store = new BotStore(() => {}, { root, dir: dirA });
  store.config.memory.enabled = true;
  store.config.memory.summaryMinReplies = 0;
  return { root, dirA, dirB, store };
}

function makeEngine(store, { log = () => {} } = {}) {
  return new ChatEngine({ store, getLlm: () => null, getDefaultSelection: () => null, log });
}

/** Finish the switch the way index.js does: block, swap the store dir, then reset the channel epoch. */
function finishSwitch(engine, store, dirB) {
  engine.beginAccountSwitch('测试账号切换');
  store.useDir(dirB);
  engine.resetRuntime();
}

function chatsFiles(dir) {
  const chats = path.join(dir, 'chats');
  return fs.existsSync(chats) ? fs.readdirSync(chats) : [];
}

function writeEpisode(store, chatKey, episode = 1) {
  store.appendChatLog(chatKey, { ts: 1, dir: 'in', name: '甲', uin: '1', text: `第 ${episode} 轮旧消息`, episode });
  store.appendChatLog(chatKey, { ts: 2, dir: 'out', name: '鱼鱼', uin: '', text: `第 ${episode} 轮旧回复`, episode });
  store.writeEpisodeIndex(chatKey, {
    [String(episode)]: { wakeAt: 1, replies: 1, speakers: ['甲', '鱼鱼'] },
  });
  store.saveState();
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  await check('在途 poll 在切号后返回：丢弃旧消息、重置 baseline、不写新账号 chats', async () => {
    seq += 1;
    const root = path.join(tempBase, `${seq}-poll`);
    const dirA = path.join(root, 'accounts', '100000001');
    const dirB = path.join(root, 'accounts', '100000002');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const store = new BotStore(() => {}, { root, dir: dirA });
    const events = [];
    const logs = [];
    const client = new QqntUiClient({
      store,
      log: (kind, text) => logs.push(`${kind}:${text}`),
      onEvent: (message) => events.push(message),
    });
    client.proc = { pid: 1, killed: false, stdin: { write() {} } };
    client.paused = false;
    client.busy = false;
    const state = { window: true, chat: { Title: '测试群', Kind: 'group' }, self: '鱼鱼' };
    const item = (text, y) => ({ sender: '甲', self: false, kind: 'text', text, time: '12:00', y, rect: null, quote: null });
    const gate = deferred();
    let first = true;
    client.request = async () => {
      if (first) {
        first = false;
        return { ok: true, stable: true, state, chat: state.chat, items: [item('旧账号基线', 100)] };
      }
      await gate.promise;
      return { ok: true, stable: true, state, chat: state.chat, items: [item('旧账号基线', 100), item('旧账号新消息', 140)] };
    };

    await client.poll(); // baseline on the old account
    const pending = client.poll(); // in-flight read issued before the switch
    await tick();
    store.useDir(dirB);
    gate.resolve();
    await pending;
    await tick();

    assert.equal(events.length, 0, '旧账号在途读取结果不得派发到新账号');
    assert.deepEqual(chatsFiles(dirB), [], '新账号不应出现旧消息转写');
    assert.equal(chatsFiles(dirA).length, 0, '旧账号也不应被写入这次过期结果');
    assert.equal(client.primed, false, '切号后 baseline 应被重置');
    assert.equal(client.currentChat, '', '切号后当前会话状态应清空');
    assert.ok(logs.some((line) => /账号目录已切换/.test(line) && /丢弃旧账号的读取结果/.test(line)), logs.join(' | '));
  });

  await check('在途轮次摘要：切号后丢弃，不写新账号 .idx.json / state.usage', async () => {
    const { dirA, dirB, store } = makeAccounts('summary-inflight');
    const key = 'g:测试群';
    writeEpisode(store, key, 1);
    const logs = [];
    const engine = makeEngine(store, { log: (kind, text) => logs.push(`${kind}:${text}`) });
    const gate = deferred();
    engine.complete = async () => {
      await gate.promise;
      return JSON.stringify({ summary: '旧账号这一轮摘要' });
    };

    const running = engine.summarizeEpisode(key, 1);
    await tick();
    finishSwitch(engine, store, dirB);
    gate.resolve();
    const result = await running;

    assert.equal(result, null, '过期摘要不应返回写入结果');
    assert.deepEqual(chatsFiles(dirB), [], '新账号目录不得出现旧账号摘要');
    assert.deepEqual(fs.readdirSync(dirA).filter((name) => name === 'chats'), ['chats']);
    assert.equal(fs.existsSync(path.join(dirA, 'chats', 'g_测试群.idx.json')), true, '旧账号原索引应保持不动');
    assert.ok(logs.some((line) => /账号已切换/.test(line) && /丢弃旧账号的轮次摘要/.test(line)), logs.join(' | '));
  });

  await check('待执行摘要定时器与 /history/summarize 回填：切号后丢弃', async () => {
    const { dirA, dirB, store } = makeAccounts('summary-backfill');
    const key = 'g:测试群';
    writeEpisode(store, key, 1);
    store.appendChatLog(key, { ts: 3, dir: 'in', name: '甲', uin: '1', text: '第 2 轮旧消息', episode: 2 });
    store.appendChatLog(key, { ts: 4, dir: 'out', name: '鱼鱼', uin: '', text: '第 2 轮旧回复', episode: 2 });
    store.writeEpisodeIndex(key, {
      '1': { wakeAt: 1, replies: 1, speakers: ['甲', '鱼鱼'], summary: '已有摘要' },
      '2': { wakeAt: 3, replies: 1, speakers: ['甲', '鱼鱼'] },
    });
    store.saveState();
    const logs = [];
    const engine = makeEngine(store, { log: (kind, text) => logs.push(`${kind}:${text}`) });
    // 1) timer scheduled while on the old account, then the switch clears it before it fires.
    engine.scheduleSummary(key, 2);
    finishSwitch(engine, store, dirB);
    assert.ok(logs.some((line) => /账号已切换/.test(line) && /待执行轮次摘要/.test(line)), logs.join(' | '));
    await tick(30);
    assert.deepEqual(chatsFiles(dirB), [], '被取消的定时摘要不得写入新账号');
    assert.equal(store.state.episodes[key], undefined, '新账号 state 不应被旧摘要任务写入');

    // 2) /history/summarize delegates to backfillBlankSummaries(chat, limit, account); simulate
    //    the account context captured at route entry and a switch during the model call.
    const store2 = new BotStore(() => {}, { root: path.dirname(path.dirname(dirA)), dir: dirA });
    store2.config.memory.enabled = true;
    store2.config.memory.summaryMinReplies = 0;
    writeEpisode(store2, key, 1);
    store2.appendChatLog(key, { ts: 3, dir: 'in', name: '甲', uin: '1', text: '第 2 轮旧消息', episode: 2 });
    store2.appendChatLog(key, { ts: 4, dir: 'out', name: '鱼鱼', uin: '', text: '第 2 轮旧回复', episode: 2 });
    store2.writeEpisodeIndex(key, {
      '1': { wakeAt: 1, replies: 1, speakers: ['甲', '鱼鱼'], summary: '已有摘要' },
      '2': { wakeAt: 3, replies: 1, speakers: ['甲', '鱼鱼'] },
    });
    store2.saveState();
    const engine2 = makeEngine(store2);
    const captured = engine2.accountContext();
    const gate = deferred();
    engine2.complete = async () => {
      await gate.promise;
      return JSON.stringify({ summary: '旧账号补的摘要' });
    };
    const running = engine2.backfillBlankSummaries(key, 2, captured);
    await tick();
    finishSwitch(engine2, store2, dirB);
    gate.resolve();
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'account_changed');
    assert.deepEqual(chatsFiles(dirB), [], '/history/summarize 不得把旧账号摘要写进新账号');
    const oldIndex = JSON.parse(fs.readFileSync(path.join(dirA, 'chats', 'g_测试群.idx.json'), 'utf8'));
    assert.equal(oldIndex['2'].summary, undefined, '切号后旧账号补摘要也应停止');
  });

  await check('定时任务 runTask/deliver：切号后丢弃，不写新账号 .idx/state、不再发送', async () => {
    const { dirB, store } = makeAccounts('task');
    store.config.enabled = true;
    store.config.quiet.peak.enabled = false;
    const logs = [];
    const engine = makeEngine(store, { log: (kind, text) => logs.push(`${kind}:${text}`) });
    const sent = [];
    engine.client = {
      status: () => ({ connected: true, running: true, chat: '测试群', chatKind: 'group', self: '鱼鱼' }),
      sendText: async (...args) => {
        sent.push(args);
        return { ok: true, delivery: 'sent', submitted: true, confirmed: true };
      },
    };
    engine.quietState = () => ({ quiet: false, reason: '' });
    engine.billingState = () => ({ peak: false, reason: '' });
    const oldEpoch = engine.channelEpoch;
    const oldAccount = engine.accountContext();
    const gate = deferred();
    engine.generate = async () => {
      await gate.promise;
      return { text: '旧账号的定时任务正文' };
    };
    const task = { id: 't1', label: '旧任务', time: '09:00', prompt: '说一句早安', enabled: true };

    const running = engine.runTask(task, { runKey: '2026-12-19|09:00' });
    await tick();
    finishSwitch(engine, store, dirB);
    gate.resolve();
    const result = await running;

    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    assert.equal(result.code, 'account_changed');
    assert.equal(sent.length, 0, '切号后旧任务不得发送');
    assert.deepEqual(chatsFiles(dirB), [], '旧任务不得在新账号写 .idx.json');
    assert.equal(store.state.episodes?.['g:测试群'], undefined, '新账号 state.episodes 不应被旧任务写入');
    assert.equal(store.state.tasks?.t1?.lastRunKey ?? '', '', '新账号任务状态不应被旧任务写入');
    assert.ok(logs.some((line) => /账号已切换/.test(line) && /丢弃旧账号的定时任务/.test(line)), logs.join(' | '));

    // deliver() itself also refuses when called after the switch with old-account context/epoch.
    const delivered = await engine.deliver({
      chatKey: 'g:测试群',
      chat: engine.chatState('g:测试群'),
      chatType: 'group',
      target: '测试群',
      parts: ['旧任务正文'],
      epoch: oldEpoch,
      account: oldAccount,
    });
    assert.equal(delivered.delivery, 'not_sent');
    assert.equal(delivered.code, 'account_changed');
    assert.deepEqual(chatsFiles(dirB), [], '过期 deliver 不得写新账号');
  });

  await check('/whois：旧账号资料卡结果在切号后丢弃，不改新账号 people/转写', async () => {
    const { dirA, dirB, store } = makeAccounts('whois');
    const key = 'g:测试群';
    store.appendChatLog(key, { ts: 1, dir: 'in', name: '甲', uin: '', text: '旧账号问题', episode: 1 });
    store.saveState();
    const logs = [];
    const engine = makeEngine(store, { log: (kind, text) => logs.push(`${kind}:${text}`) });
    const gate = deferred();
    engine.client = {
      connected: true,
      whois: async () => {
        await gate.promise;
        return { name: '甲', uin: '123456', nickname: '甲' };
      },
    };
    const origin = engine.accountContext();
    const running = engine.whoisForChat({ name: '甲', chatKey: key, account: origin });
    await tick();
    finishSwitch(engine, store, dirB);
    gate.resolve();
    const result = await running;

    assert.equal(result.ok, false);
    assert.equal(result.code, 'account_changed');
    assert.equal(result.stale, true);
    assert.equal(store.state.people?.['123456'], undefined, '新账号 people 不应收到旧账号 whois');
    assert.equal(store.state.names?.[key]?.['甲'], undefined, '新账号 names 不应收到旧账号 whois');
    assert.deepEqual(chatsFiles(dirB), [], '新账号转写不应被旧账号 whois 回填');
    const oldRow = JSON.parse(fs.readFileSync(path.join(dirA, 'chats', 'g_测试群.jsonl'), 'utf8').trim());
    assert.equal(oldRow.uin, '', '旧账号转写不应被迟到的 whois 改写');
    assert.ok(logs.some((line) => /账号已切换/.test(line) && /丢弃旧账号的发送人识别/.test(line)), logs.join(' | '));
  });

  await check('/whois 正常路径保持原行为：绑定并回填当前账号', async () => {
    const { store } = makeAccounts('whois-normal');
    const key = 'g:测试群';
    store.appendChatLog(key, { ts: 1, dir: 'in', name: '甲', uin: '', text: '旧账号问题', episode: 1 });
    store.saveState();
    const engine = makeEngine(store);
    engine.client = {
      connected: true,
      whois: async () => ({ name: '甲', uin: '123456', nickname: '甲' }),
    };
    const result = await engine.whoisForChat({ name: '甲', chatKey: key, account: engine.accountContext() });
    assert.equal(result.ok, true);
    assert.equal(store.state.people['123456']?.uin, '123456');
    assert.equal(store.state.names[key]['甲'], '123456');
    const row = JSON.parse(fs.readFileSync(path.join(store.dir, 'chats', 'g_测试群.jsonl'), 'utf8').trim());
    assert.equal(row.uin, '123456', '当前账号的历史行应正常回填');
  });

  await check('过期 /send、姓名提示、表情请求在切号后丢弃并记安全日志', async () => {
    const { dirB, store } = makeAccounts('send-guards');
    const logs = [];
    const engine = makeEngine(store, { log: (kind, text) => logs.push(`${kind}:${text}`) });
    const sent = [];
    let stickerClicks = 0;
    engine.client = {
      connected: true,
      status: () => ({ connected: true, running: true, chat: '测试群', chatKind: 'group', self: '鱼鱼' }),
      sendText: async (...args) => {
        sent.push(args);
        return { ok: true, delivery: 'sent', submitted: true, confirmed: true };
      },
      sendSticker: async () => {
        stickerClicks += 1;
        return { ok: true, clicked: true, submitted: true, delivery: 'sent' };
      },
    };
    engine.quietState = () => ({ quiet: false, reason: '' });
    engine.billingState = () => ({ peak: false, reason: '' });
    const oldEpoch = engine.channelEpoch;
    const oldAccount = engine.accountContext();

    // Name-conflict notice is scheduled while old account is current, then switch happens before its
    // microtask runs.
    engine.notifyNameConflict('g:测试群', '甲');
    finishSwitch(engine, store, dirB);
    await tick(30);

    await assert.rejects(
      () => engine.say({ chatType: 'group', target: '测试群', text: '旧手动请求', account: oldAccount }),
      /账号已切换/,
    );
    const staleSend = await engine.sendTextGuarded({ chatKey: 'g:测试群', target: '测试群', chatType: 'group', text: '旧请求', epoch: oldEpoch });
    assert.equal(staleSend.stale, true);
    assert.equal(staleSend.delivery, 'not_sent');
    const staleSticker = await engine.sendSticker('g:测试群', { hash: 'abc', title: '旧表情' }, { epoch: oldEpoch });
    assert.equal(staleSticker, false);
    assert.equal(sent.length, 0, '过期发送/同名提示不得访问 QQ');
    assert.equal(stickerClicks, 0, '过期表情请求不得点击');
    assert.deepEqual(chatsFiles(dirB), [], '过期发送不得写新账号转写');
    assert.ok(logs.some((line) => /账号已切换/.test(line) && /丢弃旧账号的/.test(line)), logs.join(' | '));
  });
} finally {
  fs.rmSync(tempBase, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
