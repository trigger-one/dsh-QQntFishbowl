/**
 * 上下文保留（session context TTL）。
 *
 * 目的：DSH 会话的上下文会随聊天无限增长。这里按「保留时长」把**模型可见面**里
 * 过期的前缀替换成一条空标记——日志一条不删（可审计、可回滚），只是模型请求里
 * 再也拿不到那部分消息。
 *
 * 语义（与 docs/DETAIL.md 的「上下文保留」一节一致）：
 * - 只作用于**插件当前正在使用的那个 QQ 会话**（`dsh-QQntFishbowl-` 前缀，且 id 与当前聊天一致）；
 *   没有正在使用的会话时全局不生效；
 * - 只淘汰可见面**前缀**里早于 `now - retentionHours` 的连续区段；
 * - system/message 头部永不遮蔽；
 * - 截断点必须落在工具配平边界（assistant tool-call 与其 tool/result 不能拆开）；
 * - 至少保留 keepMinVisible 条「可见消息」（空标记不算）；
 * - 只有空 content 的 system/message、developer/message、assistant/message 是透明节点
 *   （本模块的 developer 标记、DSH 在 in-history 模式下刷新历史 system 提示时留下的
 *   空 system/message、无内容的 assistant 消息）：`deriveEventMessage` 对它们返回 null，
 *   不产生模型消息，也不阻断过期扫描；下一次清理会把它们一并吃掉。
 * - 空 user/message 仍会派生一条模型消息（DSH 对 user/message 不做空内容过滤），
 *   因此不透明、按时间正常阻断扫描；tool/result 同样计入可见消息数量。
 */

import { SESSION_PREFIX } from './identity.js';

const HOUR_MS = 60 * 60 * 1000;

/** 受保护的 system 头部。 */
function isProtectedHead(event) {
  return event !== undefined && event !== null && event.type === 'system/message';
}

/**
 * 取会派生模型消息的事件里的消息对象。
 * DSH 会话格式 v4 的结构不一致：`user/message` 的 `data` 直接就是 UserMessage；
 * `system/message` / `developer/message` / `assistant/message` 是 `data.message`；
 * `tool/result` 同样在 `data.message`。
 */
function eventMessage(event) {
  if (!event || typeof event.type !== 'string') return undefined;
  if (event.type === 'user/message') return event.data;
  if (event.type === 'tool/result' || event.type.endsWith('/message')) return event.data?.message;
  return undefined;
}

function eventContent(event) {
  const content = eventMessage(event)?.content;
  return Array.isArray(content) ? content : undefined;
}

const INVISIBLE_EMPTY_TYPES = new Set(['system/message', 'developer/message', 'assistant/message']);

/**
 * 空 content 的 system/developer/assistant 消息节点会在模型侧产生 0 条消息，
 * 过期扫描不应被它们阻断。user/message 不做此判断——DSH 会把空 user/message 也派发成消息。
 */
function isInvisibleMessage(event) {
  if (!event || typeof event.type !== 'string' || !INVISIBLE_EMPTY_TYPES.has(event.type)) return false;
  const content = event.data?.message?.content;
  return Array.isArray(content) && content.length === 0;
}

/**
 * 该事件是否会在模型上下文里派生出一条消息（决定 keepMinVisible 的计数口径）。
 * 与 DSH `deriveEventMessage` 对齐：user/message 直接派发；非空 system/developer/
 * assistant 派发；tool/result 只要带 message 就派发；空 system/developer/assistant 不派发。
 */
function derivesMessage(event) {
  if (!event || typeof event.type !== 'string') return false;
  if (event.type === 'user/message') return event.data !== undefined && event.data !== null;
  if (event.type === 'tool/result') return event.data?.message !== undefined && event.data?.message !== null;
  const content = eventContent(event);
  return content !== undefined && content.length > 0;
}

/** assistant/message 里的 tool-call 数量。 */
function toolCallCount(event) {
  const content = eventContent(event);
  if (content === undefined) return 0;
  let count = 0;
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'tool-call') count += 1;
  }
  return count;
}

/** 一个 surface 事件对「未完成 tool-call 计数」的增量。 */
function balanceDelta(event) {
  if (!event) return 0;
  if (event.type === 'assistant/message') return toolCallCount(event);
  if (event.type === 'tool/result') return -1;
  return 0;
}

function readEvent(session, seq) {
  if (typeof session.eventAt === 'function') return session.eventAt(seq);
  const log = session.log;
  if (Array.isArray(log)) {
    const event = log[seq];
    return event !== undefined && event.seq === seq ? event : undefined;
  }
  return undefined;
}

function clampInt(value, min, max, fallback) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/**
 * 计算一次清理计划（纯函数，只读会话）。
 *
 * @returns {null | { startSeq: number, endSeq: number, sourceEventSeqs: number[], removedCount: number, keptCount: number, expiredCount: number }}
 */
export function planTtlCleanup(session, options = {}) {
  const now = Number(options.now ?? Date.now());
  const retentionMs = Number(options.retentionMs);
  const keepMinVisible = clampInt(options.keepMinVisible ?? 6, 1, 1000, 6);
  if (!Number.isFinite(now)) throw new TypeError('context-ttl: now must be a finite number');
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
    throw new TypeError('context-ttl: retentionMs must be a positive finite number');
  }

  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  let startIdx = 0;
  while (startIdx < nodes.length && isProtectedHead(readEvent(session, nodes[startIdx]))) startIdx += 1;
  if (startIdx >= nodes.length) return null;

  const cutoff = now - retentionMs;

  // 前缀扫描：空消息节点是透明的（不阻止继续往后找，也不计入“遇到的未过期节点”）。
  let boundary = startIdx - 1;
  for (let i = startIdx; i < nodes.length; i += 1) {
    const event = readEvent(session, nodes[i]);
    if (!event || !Number.isFinite(event.time)) break;
    if (isInvisibleMessage(event)) continue;
    if (event.time >= cutoff) break;
    boundary = i;
  }
  if (boundary < startIdx) return null;

  // 未完成 tool-call 计数：截断点必须让「被移除的前缀」恰好配平。
  const balanced = new Set([startIdx]);
  let pending = 0;
  for (let i = startIdx; i < nodes.length; i += 1) {
    pending += balanceDelta(readEvent(session, nodes[i]));
    if (pending < 0) return null; // surface 损坏（tool/result 没有对应的 tool-call）
    if (pending === 0) balanced.add(i + 1);
  }

  // 尾部可见消息数（空标记、tool/result 等不计）。
  const tailVisible = new Array(nodes.length + 1).fill(0);
  for (let i = nodes.length - 1; i >= startIdx; i -= 1) {
    tailVisible[i] = tailVisible[i + 1] + (derivesMessage(readEvent(session, nodes[i])) ? 1 : 0);
  }

  // 从「能清得最多」的截断点往回退，直到既不拆工具、又留够可见消息。
  let cut = -1;
  for (let c = boundary + 1; c > startIdx; c -= 1) {
    if (!balanced.has(c)) continue;
    if (tailVisible[c] < keepMinVisible) continue;
    cut = c;
    break;
  }
  if (cut <= startIdx) return null;

  const sourceEventSeqs = nodes.slice(startIdx, cut);
  return {
    startSeq: nodes[startIdx],
    endSeq: nodes[cut - 1],
    sourceEventSeqs,
    removedCount: sourceEventSeqs.length,
    keptCount: nodes.length - cut,
    expiredCount: boundary - startIdx + 1,
  };
}

/** 淘汰标记：空 content 的 developer 消息，模型侧派生 0 条。
 * DSH 会话格式 v4 要求 developer/message 带正整数 turn/step，否则持久化编码会报
 * 「developer/message turn must be a non-negative safe integer」并丢弃该事件。 */
export function createMarker(session, plan, position = {}) {
  const positive = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 1);
  return {
    message: {
      id: `${SESSION_PREFIX}-ttl-${session?.id ?? 'session'}-${plan.endSeq}`,
      role: 'developer',
      source: { kind: 'developer' },
      content: [],
    },
    turn: positive(position.turn),
    step: positive(position.step),
  };
}

/**
 * 把一次清理应用到会话。异常一律吞掉（不能因为清理失败让模型请求失败）。
 *
 * @returns {null | { removed: number, kept: number, startSeq: number, endSeq: number }}
 */
export function applyTtlCleanup(session, options = {}) {
  const plan = planTtlCleanup(session, options);
  if (plan === null) return null;
  session.append('developer/message', createMarker(session, plan, { turn: options.turn, step: options.step }), {
    surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
    sourceEventSeqs: plan.sourceEventSeqs,
  });
  return { removed: plan.removedCount, kept: plan.keptCount, startSeq: plan.startSeq, endSeq: plan.endSeq };
}

/** 今天的触发时刻（本地时间）。 */
function todayScheduleAt(nowMs, scheduleTime) {
  const match = /^(\d{1,2})[:：.](\d{1,2})$/.exec(String(scheduleTime ?? '').trim());
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 4;
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  const at = new Date(nowMs);
  at.setHours(hour, minute, 0, 0);
  return at.getTime();
}

/** 最近一次已到达的触发时刻（本地时间）。 */
export function lastScheduleOccurrence(nowMs, scheduleTime) {
  const todayAt = todayScheduleAt(nowMs, scheduleTime);
  return todayAt > nowMs ? todayAt - 24 * 60 * 60 * 1000 : todayAt;
}

/** 把 `4:00` / `04：00` 等写法归一成持久记录里稳定的 `HH:MM`。 */
function scheduleKey(scheduleTime) {
  const match = /^(\d{1,2})[:：.](\d{1,2})$/.exec(String(scheduleTime ?? '').trim());
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 4;
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * 在插件 ctx 上挂一个全局 `session/event` 监听：每天到用户指定的时间点后，
 * 等「当前正在使用的 QQ 会话」进入新一轮的第一个 step 时执行一次清理。
 *
 * 为什么不在到点瞬间写：DSH 会话格式要求 developer/message 落在已打开的
 * turn/step 内；空闲会话没有打开的 turn。因此：
 * - 到点时会话空闲 → 下一次发消息（新 turn 的第一个 step）时清理；
 * - 到点时正在使用 → 当前轮次不受影响，等这一轮结束、下一轮第一个 step 再清理。
 * 每个会话每个触发时刻最多执行一次；已执行的触发时刻随账号 state 持久保存，
 * 插件重载 / 重启 / 切换账号回来都不会把同一个触发时刻再执行一次。
 * 首次建立记录或修改时间时，只把当前时间点设为基线，从下一个到点时刻开始生效，
 * 不会因为升级、重载或改时间而在配置当下补跑一次。
 *
 * @param {{
 *   ctx: object,
 *   store: { config?: { contextTtl?: object } },
 *   log?: (level: string, message: string) => void,
 *   getActive?: () => null | { chatKey?: string, sessionId?: string, title?: string },
 *   now?: () => number,
 * }} deps
 */
export function startContextTtl({ ctx, store, log, getActive, now = () => Date.now() }) {
  const state = { lastCleanup: null, lastSkip: '' };

  const config = () => {
    const cfg = store?.config?.contextTtl ?? {};
    return {
      // 开关并入「记忆系统」总开关：关掉记忆就不再按时间裁剪。
      enabled: store?.config?.memory?.enabled !== false,
      retentionHours: clampInt(cfg.retentionHours ?? 72, 1, 24 * 365, 72),
      keepMinVisible: clampInt(cfg.keepMinVisible ?? 6, 1, 1000, 6),
      scheduleTime: scheduleKey(cfg.scheduleTime),
    };
  };

  /**
   * 触发时刻的持久记录跟着账号的 `store.state` 走；不能放在模块内存里：
   * 重载会清空内存，账号切换会换一份 state。结构：
   * `{ scheduleTime, baseline, sessions: { [sessionId]: occurrence } }`。
   */
  const ttlRuns = () => {
    if (!store || typeof store !== 'object') return null;
    if (!store.state || typeof store.state !== 'object' || Array.isArray(store.state)) store.state = {};
    let runs = store.state.contextTtlRuns;
    if (!runs || typeof runs !== 'object' || Array.isArray(runs)) {
      runs = { scheduleTime: '', baseline: 0, sessions: {} };
      store.state.contextTtlRuns = runs;
    }
    if (!runs.sessions || typeof runs.sessions !== 'object' || Array.isArray(runs.sessions)) runs.sessions = {};
    return runs;
  };

  const persistRuns = () => {
    if (typeof store?.saveState !== 'function') return;
    try {
      const saved = store.saveState();
      if (saved && saved.ok === false) {
        log?.('warn', `上下文保留的触发记录保存失败：${saved.reason ?? saved.error ?? '未知原因'}`);
      }
    } catch (error) {
      log?.('warn', `上下文保留的触发记录保存失败：${error?.message ?? error}`);
    }
  };

  const runDue = (session, turn, step) => {
    try {
      const cfg = config();
      if (!cfg.enabled) {
        state.lastSkip = '记忆系统已关闭';
        return;
      }

      const active = typeof getActive === 'function' ? getActive() : null;
      const targetId = String(active?.sessionId ?? '');
      if (!targetId || !targetId.startsWith(`${SESSION_PREFIX}-`) || !session || session.id !== targetId) {
        state.lastSkip = targetId ? '不是当前会话' : '没有正在使用的会话';
        return;
      }

      const at = Number(now());
      const occurrence = lastScheduleOccurrence(at, cfg.scheduleTime);
      const runs = ttlRuns();
      if (!runs) return;
      if (runs.scheduleTime !== cfg.scheduleTime) {
        // 首次建立记录（包括从旧版升级）或改了时间：以当前触发时刻为基线。
        // 旧版把「最近一次已执行时刻」存成一个数字，改晚时间时可能把前一天的
        // 新时刻拿来比较而立刻补跑；这里重置会话记录并明确只从下一个时刻生效。
        runs.scheduleTime = cfg.scheduleTime;
        runs.baseline = occurrence;
        runs.sessions = {};
        persistRuns();
        return;
      }
      const baseline = runs.baseline;
      if (typeof baseline !== 'number' || !Number.isFinite(baseline)) {
        // 坏掉的基线不能让这个会话的每日清理永远失效；按首次建立记录的同一规则自愈。
        runs.baseline = occurrence;
        runs.sessions = {};
        persistRuns();
        return;
      }
      if (occurrence <= baseline) return;
      const lastRun = Number(runs.sessions[session.id]);
      if (Number.isFinite(lastRun) && occurrence <= lastRun) return;

      const plan = planTtlCleanup(session, {
        now: at,
        retentionMs: cfg.retentionHours * HOUR_MS,
        keepMinVisible: cfg.keepMinVisible,
      });
      if (plan === null) {
        runs.sessions[session.id] = occurrence;
        persistRuns();
        state.lastSkip = '到点但没有可清理的过期前缀';
        return;
      }

      const result = applyTtlCleanup(session, {
        now: at,
        retentionMs: cfg.retentionHours * HOUR_MS,
        keepMinVisible: cfg.keepMinVisible,
        turn,
        step,
      });
      if (result !== null) {
        runs.sessions[session.id] = occurrence;
        persistRuns();
        state.lastCleanup = { at, sessionId: session.id, ...result };
        log?.('info', `上下文保留：清掉 ${result.removed} 个过期节点（seq ${result.startSeq}..${result.endSeq}），保留最近 ${cfg.retentionHours} 小时`);
      }
    } catch (error) {
      log?.('warn', `上下文保留清理失败：${error?.message ?? error}`);
    }
  };

  const onSessionEvent = (first, second) => {
    try {
      const session = second === undefined ? first?.session : first;
      const event = second === undefined ? first?.event : second;
      if (!event || event.type !== 'step/start') return;
      const data = event.data ?? {};
      if (data.step !== 1) return;
      // DSH 禁止在 session/event dispatch 内重入 append；排到微任务后写入，
      // 此时 step/start 已落库、本轮 buildRequest 尚未执行。
      const turn = data.turn;
      const step = data.step;
      queueMicrotask(() => runDue(session, turn, step));
    } catch (error) {
      log?.('warn', `上下文保留清理失败：${error?.message ?? error}`);
    }
  };

  const disposeEvent = ctx.on('session/event', onSessionEvent);
  return {
    dispose: () => {
      try {
        disposeEvent?.();
      } catch {
        /* already disposed with the plugin ctx */
      }
    },
    status: () => ({ ...config(), lastCleanup: state.lastCleanup, lastSkip: state.lastSkip }),
  };
}
