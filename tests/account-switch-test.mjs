/**
 * M06 账号切换的基本闸门：
 * 1. resetRuntime 必须把上一账号的回合锚点、等待者、在途入站都清掉，并递增 channelEpoch；
 * 2. switching 期间不接受新消息、排队或自动任务，但仍允许旧回合收到退出提示后收尾；
 * 3. 排空失败 abortAccountSwitch 后可继续；成功 reset 后旧回合 finally 不得清掉新账号的同名状态。
 */
import assert from 'node:assert/strict';
import { ChatEngine } from '../lib/engine.js';

let pass = 0;
let fail = 0;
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

function engineFor() {
  const logs = [];
  const store = { config: { talk: { preSleepWaitMs: 180000, observeMs: 8000, onMentionObserveMs: 1500 } } };
  return { engine: new ChatEngine({ store, getLlm: () => null, getDefaultSelection: () => null, log: (...args) => logs.push(args) }), logs };
}

await check('resetRuntime 清掉 activeTurn、当前聊天、等待者与在途入站并换 epoch', async () => {
  const { engine } = engineFor();
  engine.activeTurn = { chatKey: 'g:old' };
  engine.currentChatKey = 'g:old';
  engine.liveState('g:old').open = false;
  engine.busy.clear();
  engine.waiters.set('g:old', new Set([() => {}]));
  engine._inflightInbound = 1;
  const before = engine.channelEpoch;
  assert.equal(engine.hasOpenTurns(), true, 'activeTurn/在途入站也算未排空');
  engine.resetRuntime();
  const after = engine.channelEpoch;
  assert.ok(after > before, 'epoch 应递增');
  assert.equal(engine.activeTurn, null);
  assert.equal(engine.currentChatKey, '');
  assert.equal(engine.waiters.size, 0);
  assert.equal(engine._inflightInbound, 0);
  assert.equal(engine.hasOpenTurns(), false, 'reset 后不应再认为有旧回合');
});

await check('beginAccountSwitch 发出 exitRequest 并挡住新入站/排队/定时任务', async () => {
  const { engine } = engineFor();
  engine.liveState('g:x').open = true;
  engine.busy.add('g:x');
  engine.currentChatKey = 'g:x';
  assert.equal(engine.beginAccountSwitch('手动切换'), true);
  assert.equal(engine.switching, true);
  assert.equal(engine.live.get('g:x').exitRequest?.reason, '手动切换');
  assert.equal(engine.beginAccountSwitch('again'), false, '重复开始应拒绝');
  const decided = await engine.handleMessage({ chatKey: 'g:x', text: 'hi', nickname: '甲', chatType: 'group' });
  assert.equal(decided.skipped, true, 'switching 时旧连接不应再投递消息');
  await engine.queueWave({ chatKey: 'g:x', text: 'hi' }, { reason: 'test' });
  assert.equal(engine.burstTimers.size, 0, 'switching 时不应安排新的观望定时器');
  assert.deepEqual(await engine.runDueTasks(), [], 'switching 时不跑定时任务');
  assert.deepEqual(await engine.startTurn('g:x', { text: 'hi' }), { skipped: true, switching: true, reason: '账号切换中' });
});

await check('排空失败 abortAccountSwitch 恢复旧通道，不丢原 live 回合', () => {
  const { engine } = engineFor();
  engine.liveState('g:x').open = true;
  engine.beginAccountSwitch('切换');
  assert.equal(engine.abortAccountSwitch(), true);
  assert.equal(engine.switching, false);
  assert.equal(engine.hasOpenTurns(), true, '旧回合仍在时不能假装已空闲');
});

await check('成功 reset 后旧回合的 epoch 不再等于新账号', () => {
  const { engine } = engineFor();
  const oldEpoch = engine.channelEpoch;
  engine.beginAccountSwitch('切换');
  engine.liveState('g:x').open = true;
  engine.resetRuntime();
  assert.equal(engine.switching, false);
  assert.notEqual(engine.channelEpoch, oldEpoch, '新账号的 epoch 必须变化');
  // reset 后旧 epoch 的队列/任务回调会用 (this.switching || epoch !== this.channelEpoch) 自行退出。
  assert.equal(engine.liveState('g:x').open, false, 'reset 后新聊天状态是全新的，而不是继承旧 open');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
