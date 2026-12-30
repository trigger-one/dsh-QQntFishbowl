/**
 * 上下文保留（lib/context-ttl.js）的回归测试。
 *
 * 覆盖：
 * - 只淘汰「早于保留时长」的可见面前缀，system 头永不遮蔽；
 * - 截断点不拆 tool-call / tool-result；
 * - 至少保留 keepMinVisible 条「可见消息」；空标记不算可见；
 * - DSH v4 真实事件结构：user/message 的 data 直接是消息，其余 /message 在 data.message；
 * - 自己写的空标记是透明节点：下一次清理可以把它一起吃掉，不会堵住后续清理；
 * - DSH 刷新历史 system 提示留下的空 system/message 同样透明，不阻断扫描；非空新 system 仍阻断；
 * - 只有空 system/developer/assistant/message 透明；空 user/message 仍按时间阻断扫描；
 * - tool/result 计入 keepMinVisible 的可见消息数量；
 * - 头部 system/message 无论内容/时间都受保护；
 * - startContextTtl 的生效范围：只对「当前正在使用的 dsh-QQntFishbowl- 会话」动手，其余情况一律不动。
 */

import assert from 'node:assert/strict';

import { applyTtlCleanup, createMarker, lastScheduleOccurrence, planTtlCleanup, startContextTtl } from '../lib/context-ttl.js';

const HOUR = 60 * 60 * 1000;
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

class FakeSession {
  constructor(id = 'dsh-QQntFishbowl-g-test-g1') {
    this.id = id;
    this.events = [];
    this.nodes = [];
    this.surface = { nodes: this.nodes };
    this.appended = [];
  }

  add(type, time, message = { content: [{ type: 'text', text: `${type}@${time}` }] }) {
    const seq = this.events.length;
    this.events.push({ seq, type, time, data: { message } });
    this.nodes.push(seq);
    return seq;
  }

  addSystem(time) {
    return this.add('system/message', time, { content: [{ type: 'text', text: 'system' }] });
  }

  addUser(time, text = 'hi') {
    // 按 DSH 会话格式 v4：user/message 的 data 直接是 UserMessage，不包 data.message。
    const seq = this.events.length;
    this.events.push({
      seq,
      type: 'user/message',
      time,
      data: {
        id: `user-${seq}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      },
    });
    this.nodes.push(seq);
    return seq;
  }

  addEmptyUser(time) {
    const seq = this.events.length;
    this.events.push({
      seq,
      type: 'user/message',
      time,
      data: { id: `user-${seq}`, role: 'user', source: { kind: 'user' }, content: [] },
    });
    this.nodes.push(seq);
    return seq;
  }

  addAssistant(time, blocks) {
    return this.add('assistant/message', time, { content: blocks });
  }

  addToolResult(time) {
    return this.add('tool/result', time, { content: [{ type: 'text', text: 'ok' }] });
  }

  eventAt(seq) {
    return this.events[seq];
  }

  append(type, data, options) {
    this.appended.push({ type, data, options });
    const startIdx = this.nodes.indexOf(options.surfaceOp.startSeq);
    const endIdx = this.nodes.indexOf(options.surfaceOp.endSeq);
    assert.ok(startIdx >= 0 && endIdx >= startIdx, 'replace range must exist in the surface');
    const seq = this.events.length;
    this.events.push({ seq, type, time: Date.now(), data });
    this.nodes.splice(startIdx, endIdx - startIdx + 1, seq);
    return seq;
  }
}

// 用本地时间构造，测试不依赖运行机器的时区（原来写死 UTC 12:00，只在 UTC+8 成立）。
const NOW = new Date(2026, 11, 12, 20, 0, 0).getTime();

function baseSession() {
  const session = new FakeSession();
  session.addSystem(NOW - 10 * 24 * HOUR);
  session.addUser(NOW - 9 * 24 * HOUR);
  session.addAssistant(NOW - 9 * 24 * HOUR, [{ type: 'text', text: 'old reply' }]);
  session.addUser(NOW - 8 * 24 * HOUR);
  session.addUser(NOW - 2 * HOUR);
  session.addAssistant(NOW - 2 * HOUR, [{ type: 'text', text: 'recent' }]);
  return session;
}

check('前缀里超时的消息会被规划掉，头部 system 保留', () => {
  const session = baseSession();
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 2 });
  assert.ok(plan, 'expected a plan');
  // 可见面：[system, old×3, recent×2] -> 合并旧的 [user, assistant, user]，保留最近两条
  assert.equal(plan.startSeq, session.nodes[1]);
  assert.equal(plan.endSeq, session.nodes[3]);
  assert.equal(plan.removedCount, 3);
  assert.equal(plan.keptCount, 2);
});

check('没有过期内容时返回 null（不写垃圾事件）', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 1000);
  session.addUser(NOW - 1000);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.equal(plan, null);
});

check('keepMinVisible 生效：即使全都过期，也留下足够多的可见消息', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 500 * HOUR);
  for (let i = 0; i < 10; i += 1) session.addUser(NOW - (400 - i) * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 4 });
  assert.ok(plan);
  // 10 条可见消息，至少留 4 条；被清掉的最多 6 条
  assert.equal(plan.removedCount, 6);
  assert.equal(plan.keptCount, 4);
});

check('真实 DSH user/message 结构（data 直接是消息）计入 keepMinVisible', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 100 * HOUR);
  for (let i = 0; i < 4; i += 1) session.addUser(NOW - (90 - i) * HOUR);
  session.addAssistant(NOW - 2 * HOUR, [{ type: 'text', text: 'recent' }]);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 3 });
  assert.ok(plan, 'expected a plan');
  // 可见消息共 5 条（4 user + 1 assistant），至少留 3 条 -> 最多清 2 条旧 user
  assert.equal(plan.removedCount, 2);
  assert.equal(plan.keptCount, 3);
});

check('截断点不拆 tool-call / tool-result 对', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 100 * HOUR);
  session.addUser(NOW - 90 * HOUR);
  session.addAssistant(NOW - 90 * HOUR, [{ type: 'tool-call', id: 'c1', name: 'x', arguments: '{}' }]);
  session.addToolResult(NOW - 90 * HOUR);
  session.addUser(NOW - 1 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(plan);
  // 被移除的前缀必须配平：user + tool-call + tool/result 一起走，截在 tool/result 上
  assert.equal(plan.endSeq, session.nodes[3]);
  assert.equal(plan.removedCount, 3);
});

check('自己写的空标记是透明的：下一次清理可以继续往前清，并把标记一起吃掉', () => {
  const session = baseSession();
  const first = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(first);
  session.append('developer/message', createMarker(session, first), {
    surfaceOp: { op: 'replace', startSeq: first.startSeq, endSeq: first.endSeq },
    sourceEventSeqs: first.sourceEventSeqs,
  });
  const markerSeq = session.nodes[1];
  assert.equal(session.events[markerSeq].data.message.content.length, 0);

  // 时间推进 80 小时：原来保留的那条也过期了，标记不应阻止继续清理
  const later = NOW + 80 * HOUR;
  const second = planTtlCleanup(session, { now: later, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(second, 'marker must not block further cleanup');
  assert.ok(second.sourceEventSeqs.includes(markerSeq), 'the stale marker itself should be shadowed');
  assert.ok(second.endSeq !== undefined);
});

check('空 system/message 不阻断扫描，并随过期前缀一起被清掉', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 500 * HOUR);
  const firstOld = session.addUser(NOW - 200 * HOUR);
  const emptySystem = session.add('system/message', NOW - 1 * HOUR, { content: [] });
  const secondOld = session.addUser(NOW - 150 * HOUR);
  const recent = session.addUser(NOW - 2 * HOUR);
  const recentAssistant = session.addAssistant(NOW - 2 * HOUR, [{ type: 'text', text: 'recent' }]);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 2 });
  assert.ok(plan, 'expected a plan');
  assert.equal(plan.startSeq, firstOld);
  assert.equal(plan.endSeq, secondOld);
  assert.equal(plan.removedCount, 3);
  assert.ok(plan.sourceEventSeqs.includes(emptySystem), 'empty system node must be shadowed');
  assert.ok(!plan.sourceEventSeqs.includes(recent));
  assert.ok(!plan.sourceEventSeqs.includes(recentAssistant));
});

check('非空的新 system/message 仍按时间阻断扫描', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 500 * HOUR);
  const oldBefore = session.addUser(NOW - 200 * HOUR);
  const freshSystem = session.add('system/message', NOW - 1 * HOUR, { content: [{ type: 'text', text: 'fresh system' }] });
  const oldAfter = session.addUser(NOW - 150 * HOUR);
  session.addUser(NOW - 2 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(plan, 'expected a plan');
  assert.equal(plan.startSeq, oldBefore);
  assert.equal(plan.endSeq, oldBefore);
  assert.equal(plan.removedCount, 1);
  assert.ok(!plan.sourceEventSeqs.includes(freshSystem));
  assert.ok(!plan.sourceEventSeqs.includes(oldAfter));
});

check('空 user/message 不得跨过时间边界（不是透明节点）', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 500 * HOUR);
  const firstOld = session.addUser(NOW - 200 * HOUR);
  const emptyRecentUser = session.addEmptyUser(NOW - 1 * HOUR);
  const secondOld = session.addUser(NOW - 150 * HOUR);
  const recent = session.addUser(NOW - 2 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(plan, 'expected a plan');
  assert.equal(plan.startSeq, firstOld);
  assert.equal(plan.endSeq, firstOld);
  assert.equal(plan.removedCount, 1);
  assert.ok(!plan.sourceEventSeqs.includes(emptyRecentUser), 'empty user/message must block scan');
  assert.ok(!plan.sourceEventSeqs.includes(secondOld), 'must not skip past empty user/message');
  assert.ok(!plan.sourceEventSeqs.includes(recent));
});

check('tool/result 计入 keepMinVisible 的可见消息数量', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 500 * HOUR);
  const oldA = session.addUser(NOW - 200 * HOUR);
  const oldB = session.addUser(NOW - 150 * HOUR);
  session.addUser(NOW - 50 * HOUR);
  session.addAssistant(NOW - 50 * HOUR, [{ type: 'tool-call', id: 'c1', name: 'x', arguments: '{}' }]);
  session.addToolResult(NOW - 49 * HOUR);
  session.addUser(NOW - 1 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 4 });
  assert.ok(plan, 'expected a plan');
  // 尾部 4 条可见消息 = user + assistant(tool-call) + tool/result + user；tool/result 必须计数。
  assert.equal(plan.removedCount, 2);
  assert.equal(plan.keptCount, 4);
  assert.ok(plan.sourceEventSeqs.includes(oldA));
  assert.ok(plan.sourceEventSeqs.includes(oldB));
});

check('空 system/developer/assistant 消息仍透明，可随过期前缀一起被清掉', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 500 * HOUR);
  const oldA = session.addUser(NOW - 200 * HOUR);
  const emptySystem = session.add('system/message', NOW - 1 * HOUR, { content: [] });
  const emptyDeveloper = session.add('developer/message', NOW - 1 * HOUR, { content: [] });
  const emptyAssistant = session.add('assistant/message', NOW - 1 * HOUR, { content: [] });
  const oldB = session.addUser(NOW - 150 * HOUR);
  session.addUser(NOW - 2 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(plan, 'expected a plan');
  assert.equal(plan.startSeq, oldA);
  assert.equal(plan.endSeq, oldB);
  assert.equal(plan.removedCount, 5);
  for (const seq of [emptySystem, emptyDeveloper, emptyAssistant]) {
    assert.ok(plan.sourceEventSeqs.includes(seq), 'empty system/developer/assistant must be transparent');
  }
});

check('头部空 system/message 也受保护，不会被清掉', () => {
  const session = new FakeSession();
  const head = session.add('system/message', NOW - 500 * HOUR, { content: [] });
  const old = session.addUser(NOW - 200 * HOUR);
  session.addUser(NOW - 2 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.ok(plan, 'expected a plan');
  assert.equal(plan.startSeq, old);
  assert.equal(plan.removedCount, 1);
  assert.ok(!plan.sourceEventSeqs.includes(head));
});

check('applyTtlCleanup 写出 developer/message + replace + sourceEventSeqs', () => {
  const session = baseSession();
  const result = applyTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 2, turn: 7, step: 2 });
  assert.ok(result);
  assert.equal(session.appended.length, 1);
  const [entry] = session.appended;
  assert.equal(entry.type, 'developer/message');
  assert.equal(entry.data.message.content.length, 0, 'marker must be invisible to the model');
  assert.equal(entry.data.turn, 7, 'marker must carry the pre-step turn (format v4 requirement)');
  assert.equal(entry.data.step, 2, 'marker must carry the pre-step step (format v4 requirement)');
  assert.equal(entry.options.surfaceOp.op, 'replace');
  assert.ok(Array.isArray(entry.options.sourceEventSeqs) && entry.options.sourceEventSeqs.length === 3);
  assert.equal(result.removed, 3);
});

check('surface 损坏（孤立的 tool/result）时拒绝清理', () => {
  const session = new FakeSession();
  session.addSystem(NOW - 100 * HOUR);
  session.addToolResult(NOW - 99 * HOUR);
  session.addUser(NOW - 1 * HOUR);
  const plan = planTtlCleanup(session, { now: NOW, retentionMs: 72 * HOUR, keepMinVisible: 1 });
  assert.equal(plan, null);
});

/* ------------------------- 生效范围：只认当前会话 ------------------------- */

function makeCtx() {
  const listeners = new Map();
  const ctx = {
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      const entry = { handler, active: true };
      list.push(entry);
      listeners.set(event, list);
      return () => {
        entry.active = false;
      };
    },
  };
  const emit = (event, ...args) => {
    for (const entry of listeners.get(event) ?? []) if (entry.active) entry.handler(...args);
  };
  return { ctx, listeners, emit };
}

async function trigger(harness, session, turn = 1, step = 1) {
  harness.emit('session/event', session, { type: 'step/start', data: { turn, step } });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeHarness({ active = { sessionId: 'dsh-QQntFishbowl-g-test-g1' }, config = {}, memory = { enabled: true }, now = () => NOW, state = null, saveState = null } = {}) {
  const { ctx, listeners, emit } = makeCtx();
  const logs = [];
  const scheduleTime = String(config.scheduleTime ?? '04:00');
  // 默认模拟“昨天已经建立过记录”的正常运行状态；专门验证首次运行/重载/改时间时传共享 state。
  const existing = state ?? {
    contextTtlRuns: {
      scheduleTime,
      baseline: lastScheduleOccurrence(now(), scheduleTime) - 24 * HOUR,
      sessions: {},
    },
  };
  let saves = 0;
  const store = {
    config: { memory, contextTtl: { retentionHours: 72, keepMinVisible: 1, scheduleTime: '04:00', ...config } },
    state: existing,
    saveState: saveState ?? (() => {
      saves += 1;
      return { ok: true, written: 'state' };
    }),
  };
  const handle = startContextTtl({ ctx, store, log: (level, text) => logs.push([level, text]), getActive: () => active, now });
  return { handle, listeners, emit, logs, store, saves: () => saves };
}

await checkAsync('没有正在使用的会话时不清理', async () => {
  const session = baseSession();
  const before = session.nodes.length;
  const harness = makeHarness({ active: null });
  await trigger(harness, session);
  assert.equal(session.appended.length, 0);
  assert.equal(session.nodes.length, before);
  assert.equal(harness.handle.status().lastSkip, '没有正在使用的会话');
});

await checkAsync('不是当前会话（或不是项目前缀）时不清理', async () => {
  const session = baseSession();
  const harness = makeHarness({ active: { sessionId: 'dsh-QQntFishbowl-g-other-g1' } });
  await trigger(harness, session);
  assert.equal(session.appended.length, 0);

  const other = new FakeSession('main-session');
  const harness2 = makeHarness({ active: { sessionId: 'main-session' } });
  await trigger(harness2, other);
  assert.equal(other.appended.length, 0);
});

await checkAsync('当前 qq 会话会在到点后的第一个 step 清理，并记录状态', async () => {
  const session = baseSession();
  const harness = makeHarness();
  await trigger(harness, session);
  assert.equal(session.appended.length, 1);
  const status = harness.handle.status();
  assert.ok(status.lastCleanup);
  assert.equal(status.lastCleanup.removed, 3);
  assert.ok(harness.logs.some(([level, text]) => level === 'info' && text.includes('上下文保留')));
});

await checkAsync('只在 turn 的第一个 step 清理，同一次到点只执行一次', async () => {
  const session = baseSession();
  const harness = makeHarness();
  await trigger(harness, session, 1, 2);
  assert.equal(session.appended.length, 0, 'mid-turn step must not clean');
  await trigger(harness, session, 1, 1);
  assert.equal(session.appended.length, 1, 'first step of a turn cleans when due');
  assert.equal(session.appended[0].data.turn, 1);
  assert.equal(session.appended[0].data.step, 1);
  await trigger(harness, session, 2, 1);
  assert.equal(session.appended.length, 1, 'same occurrence must not run twice');
});

await checkAsync('记忆系统关闭后不清理（开关并入记忆总开关）', async () => {
  const session = baseSession();
  const harness = makeHarness({ memory: { enabled: false } });
  await trigger(harness, session);
  assert.equal(session.appended.length, 0);
  assert.equal(harness.handle.status().lastSkip, '记忆系统已关闭');
});

await checkAsync('保留时长来自配置（72 小时以外的值同样生效）', async () => {
  const session = new FakeSession();
  session.addSystem(NOW - 200 * HOUR);
  session.addUser(NOW - 30 * HOUR);
  session.addUser(NOW - 1 * HOUR);
  const harness = makeHarness({ config: { retentionHours: 24, keepMinVisible: 1 } });
  await trigger(harness, session);
  assert.equal(session.appended.length, 1, '30 小时前的消息在 24 小时保留期里应被清掉');
});

await checkAsync('首次使用且时间点未到：等时间点到了再清理', async () => {
  const clock = { value: NOW }; // 本地 20:00
  const session = baseSession();
  const harness = makeHarness({ config: { scheduleTime: '21:00' }, now: () => clock.value, state: {} });
  await trigger(harness, session);
  assert.equal(session.appended.length, 0, 'must wait for today 21:00');
  clock.value = NOW + HOUR; // 21:00
  await trigger(harness, session, 2, 1);
  assert.equal(session.appended.length, 1, 'runs after the scheduled time');
});

await checkAsync('清理异常不会打断模型请求', async () => {
  const broken = { id: 'dsh-QQntFishbowl-g-test-g1', surface: null };
  const harness = makeHarness();
  await trigger(harness, broken);
});

/* ------------------------- 触发记录的持久化与改时间边界 ------------------------- */

await checkAsync('首次使用先建立持久基线，不在当天已过点后立刻补清', async () => {
  const session = baseSession();
  const state = {};
  const harness = makeHarness({ state });
  await trigger(harness, session);
  assert.equal(session.appended.length, 0, '第一次只建立基线');
  assert.equal(state.contextTtlRuns.scheduleTime, '04:00');
  assert.equal(state.contextTtlRuns.baseline, lastScheduleOccurrence(NOW, '04:00'));
  assert.deepEqual(state.contextTtlRuns.sessions, {});
  assert.ok(harness.saves() >= 1, '建立基线后要持久化');

  const clock = { value: NOW };
  const nextDay = makeHarness({ state, now: () => clock.value });
  clock.value = NOW + 24 * HOUR;
  const later = baseSession();
  await trigger(nextDay, later, 2, 1);
  assert.equal(later.appended.length, 1, '下一个到点时刻正常触发一次');
  assert.equal(state.contextTtlRuns.sessions[later.id], lastScheduleOccurrence(clock.value, '04:00'));
});

await checkAsync('同一触发时刻在插件重载后不会再次清理', async () => {
  const state = {};
  const clock = { value: NOW + 24 * HOUR };
  const first = makeHarness({ state, now: () => clock.value });
  // 先在昨天 20:00（今天之前）建立基线，今天到点后才会真正执行一次。
  clock.value = NOW;
  await trigger(first, baseSession(), 1, 1);
  clock.value = NOW + 24 * HOUR;
  const beforeReload = baseSession();
  await trigger(first, beforeReload, 2, 1);
  assert.equal(beforeReload.appended.length, 1);
  const occurrence = state.contextTtlRuns.sessions[beforeReload.id];
  assert.equal(occurrence, lastScheduleOccurrence(clock.value, '04:00'));

  first.handle.dispose();
  const reloaded = makeHarness({ state, now: () => clock.value });
  const afterReload = baseSession();
  await trigger(reloaded, afterReload, 3, 1);
  assert.equal(afterReload.appended.length, 0, '重载后的同一个触发时刻必须跳过');
  assert.equal(state.contextTtlRuns.sessions[afterReload.id], occurrence);

  clock.value += 24 * HOUR;
  const nextDay = baseSession();
  await trigger(reloaded, nextDay, 4, 1);
  assert.equal(nextDay.appended.length, 1, '下一天的新触发时刻仍会执行');
  reloaded.handle.dispose();
});

await checkAsync('把触发时间改晚不会把昨天的新时刻当成今天到点，只等今天的新时刻', async () => {
  const oldOccurrence = lastScheduleOccurrence(NOW, '04:00') - 24 * HOUR;
  const state = {
    contextTtlRuns: {
      scheduleTime: '04:00',
      baseline: oldOccurrence,
      sessions: { 'dsh-QQntFishbowl-g-test-g1': oldOccurrence },
    },
  };
  const clock = { value: NOW };
  const harness = makeHarness({ config: { scheduleTime: '21:00' }, state, now: () => clock.value });
  const atChange = baseSession();
  await trigger(harness, atChange, 2, 1);
  assert.equal(atChange.appended.length, 0, '20:00 改到 21:00 不能立刻补清');
  assert.equal(state.contextTtlRuns.scheduleTime, '21:00');
  assert.equal(state.contextTtlRuns.baseline, lastScheduleOccurrence(NOW, '21:00'));
  assert.deepEqual(state.contextTtlRuns.sessions, {});

  clock.value = NOW + HOUR;
  const atNewTime = baseSession();
  await trigger(harness, atNewTime, 3, 1);
  assert.equal(atNewTime.appended.length, 1, '今天的 21:00 到点后正常执行一次');
});

await checkAsync('损坏的基线会自愈并从下一次到点继续，不会永久停掉清理', async () => {
  const state = {
    contextTtlRuns: { scheduleTime: '04:00', baseline: null, sessions: {} },
  };
  const clock = { value: NOW };
  const harness = makeHarness({ state, now: () => clock.value });
  const repaired = baseSession();
  await trigger(harness, repaired, 2, 1);
  assert.equal(repaired.appended.length, 0, '修复基线的当次不补清');
  assert.equal(state.contextTtlRuns.baseline, lastScheduleOccurrence(NOW, '04:00'));
  assert.deepEqual(state.contextTtlRuns.sessions, {});

  clock.value = NOW + 24 * HOUR;
  const nextDay = baseSession();
  await trigger(harness, nextDay, 3, 1);
  assert.equal(nextDay.appended.length, 1, '修好基线后，下一个到点照常执行');
});

await checkAsync('记录保存失败不会打断清理或模型请求', async () => {
  const session = baseSession();
  const logs = [];
  const harness = makeHarness({
    saveState: () => ({ ok: false, error: 'EACCES' }),
  });
  harness.logs.splice(0, harness.logs.length);
  await trigger(harness, session);
  assert.equal(session.appended.length, 1, '写盘失败不影响本次清理');
  assert.ok(harness.logs.some(([level, text]) => level === 'warn' && text.includes('EACCES')));
});

console.log(`context-ttl-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
