/**
 * 回合守卫（lib/session.js `isAgentRunning` / `waitForIdle`）回归测试。
 *
 * 背景：插件侧「长回合超时」只是放弃等待，宿主里的回合还在跑；下一条消息的新
 * 唤醒包会被排到旧回合结束之后才投递，投递时内容过期（2026-12-12 11:16:44
 * 的接话错位）。守卫要求：投递前必须先确认 Agent 空闲，超时后要尽力中止。
 */

import assert from 'node:assert/strict';

import { SessionChat } from '../lib/session.js';

const prototype = SessionChat.prototype;
const helper = {
  log() {},
  isAgentRunning: prototype.isAgentRunning,
  waitForIdle: prototype.waitForIdle,
};

function agentWith(events, status = 'idle') {
  return { status, session: { snapshotEvents: () => events } };
}

const turnStart = { type: 'turn/start' };
const turnEnd = { type: 'turn/end' };
const message = { type: 'assistant/message' };

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

check('turn/start 之后没有 turn/end → 在跑', () => {
  assert.equal(prototype.isAgentRunning.call(helper, agentWith([message, turnStart])), true);
});

check('turn/start 后面有 turn/end → 空闲', () => {
  assert.equal(prototype.isAgentRunning.call(helper, agentWith([turnStart, message, turnEnd])), false);
});

check('agent.status=running 直接算在跑', () => {
  assert.equal(prototype.isAgentRunning.call(helper, agentWith([], 'running')), true);
});

check('没有事件 → 空闲', () => {
  assert.equal(prototype.isAgentRunning.call(helper, agentWith([])), false);
});

check('复活回合：turn/end 之后又有 turn/start → 在跑', () => {
  assert.equal(prototype.isAgentRunning.call(helper, agentWith([turnStart, turnEnd, turnStart])), true);
});

await checkAsync('waitForIdle 空闲时立即返回', async () => {
  const agent = agentWith([turnStart, turnEnd]);
  assert.equal(await prototype.waitForIdle.call(helper, agent, 1000), true);
});

await checkAsync('waitForIdle 等到回合收尾', async () => {
  const events = [turnStart];
  const agent = { status: 'idle', session: { snapshotEvents: () => events } };
  setTimeout(() => events.push(turnEnd), 120);
  const started = Date.now();
  assert.equal(await prototype.waitForIdle.call(helper, agent, 3000), true);
  assert.ok(Date.now() - started >= 100, '应当真的等了一会儿');
});

await checkAsync('waitForIdle 超时返回仍在跑', async () => {
  const agent = agentWith([turnStart, message]);
  assert.equal(await prototype.waitForIdle.call(helper, agent, 300), false);
});

console.log(`turn-guard-test: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
