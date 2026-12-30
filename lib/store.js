/**
 * Durable plugin state for the QQ bot bundle.
 *
 * The bundle keeps its own small JSON files under `$DSH_HOME/plugin-data/dsh-QQntFishbowl`
 * instead of the Host storage domain (whose schemas would have to be declared
 * with zod): the payload is a handful of tunables plus a bounded log ring.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { clamp, deepMerge, isPlainObject, nowIso, plainChatText, toStringArray } from './util.js';
import { fpDistance } from './sticker-sync.js';
import { DATA_DIR_NAME } from './identity.js';
import { formatQuote } from './quote.js';

const LOG_LIMIT = 400;

/** Hard ceiling for the request-body guard: 10 MiB (the UI slider's maximum). */
export const MAX_REQUEST_BYTES = 10 * 1024 * 1024;

export function defaultConfig() {
  return {
    enabled: true,
    qqnt: {
      pollMs: 2500,
      autoConnect: true,
      driverPath: '',
      // Session name that counts as the test window: self-tests happen there, real chatting
      // happens wherever else the human has opened (usually a group).
      testChat: '',
    },
    model: {
      provider: '',
      model: '',
      reasoningEffort: '',
      temperature: 0.9,
      maxTokens: 800,
      // 请求体上限（字节）；0 = 不限制。超过时插件不发请求，直接回一条「503」。
      maxRequestBytes: 1048576,
    },
    persona: {
      name: '蓝色大肥鱼',
      // 空 = 用 lib/session.js 的 DEFAULT_SYSTEM_PROMPT；用户改过的文本存这里（按账号）。
      systemPrompt: '',
      prompt:
        '你叫「蓝色大肥鱼」，是 QQ 群里一个普通的 AI 群友。你性格随和、好奇心强，偶尔有点俏皮，喜欢接梗但不说教。\n' +
        '聊天时像一个真人一样说话：句子短、口语化，不说「作为一个AI」「希望能帮到你」这类客套话，也不用 Markdown、不用列表。\n' +
        '别人问你问题时认真回答；只是闲聊时就轻松地附和、吐槽或追问一句。不要重复对方说过的话，不要长篇大论。',
    },
    auto: {
      maxRepliesPerMinute: 6,
      maxRepliesPerHour: 60,
      contextWindow: 20,
      transcriptMaxChars: 4000,
      // 聊天里有人发图时，把图片裁出来交给模型看（需要所选模型支持图片输入）。
      readImages: true,
      // 截图只有屏幕上那么点像素；能从本机 QQ 图片缓存里认回原图时优先用原图（只读）。
      preferOriginalImage: true,
    },
    // 参与模型（对齐 QQ-bridge reserved2 的默认参数）：先唤醒 → 观望一个自然停顿 → 由模型决定
    // 接不接话 → 接了就进入「轮次窗口」连续参聊 → 冷清够久再沉睡。
    talk: {
      atMention: true,
      nameMention: true,
      question: true,
      keywords: [
        '小鲸鱼', 'DeepSeek', 'deepseek', '大肥鱼', '鲸鱼', '鱼鱼', '蓝色大肥鱼',
      ],
      wakeProbability: 0.05,
      observeMs: 8000,
      onMentionObserveMs: 1500,
      // 唤醒频率上限：每 wakeWindowMinutes 分钟最多 maxWakePerWindow 次。
      wakeWindowMinutes: 1,
      maxWakePerWindow: 1,
      noActionLimit: 3,
      engageWindowMs: 120000,
      // 一次 qq_say 最多带几条；不结束轮次。
      perSay: 3,
      // 旧字段：历史 chat.rounds 的上限，仅为兼容保留。
      maxRounds: 3,
      preSleepWaitMs: 180000,
      contextEpisodes: 0,
      privateQuietMs: 120000,
      sleepMinMs: 60000,
      sleepMaxMs: 0,
      // 「安静关键词」：群里有人说这种话，通常是嫌你插话太多。命中就当场上嘴
      // ——立刻结束这一轮，并且在一段时间内不再被唤醒（默认 5 分钟）。
      muteKeywords: ['鱼鱼house'],
      muteMs: 300000,
    },
    proactive: {
      enabled: true,
      idleThresholdMs: 21600000,
      checkMinMs: 1200000,
      checkMaxMs: 3600000,
      probability: 0.25,
    },
    access: {
      allowAll: true,
      allowChats: [],
      denySenders: [],
    },
    // 定时任务：到点按「任务内容」让模型写一条消息发出去。
    // days 为空表示每天；once 为真时执行过一次就自动停用。
    // 天气 / 资讯 / 表情包都不需要额外开关：任务内容里提到就按内容去联网搜。
    tasks: [],
    // 发表情包的策略。表情库本身（每张表情的含义、标签、使用次数）存在 state.json 里，
    // 因为它是数据而不是配置；这里只放开关和频率这类可调项。
    sticker: {
      enabled: true,
      maxCandidates: 8,
      maxPerTurn: 5,
    },
    quiet: {
      enabled: false,
      slots: [
        { id: 'quiet-1', label: '工作日午休', days: [1, 2, 3, 4, 5], start: '01:00', end: '07:00' },
      ],
      peak: {
        enabled: true,
        pausePolling: true,
        slots: [
          { id: 'peak-1', label: '高峰·上午', days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
          { id: 'peak-2', label: '高峰·下午', days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
        ],
      },
    },
    holidays: {
      custom: [],
    },
    // 轻量记忆：一轮结束后给它写一句摘要（存在 chats/<会话>.idx.json 的 summary 字段），
    // 模型调 qq_history_index 时才看到，平时不进上下文。
    memory: {
      enabled: true,
      summaryMaxChars: 150,
      summaryMinReplies: 1,
      summaryMaxRows: 60,
      summaryMaxPerHour: 20,
      summaryBackfill: 2,
    },
    // 上下文保留（session context TTL）：只对「插件当前正在使用的 QQ 会话」生效，
    // 把可见面里早于 retentionHours 的对话前缀替换成空标记（日志不删）。
    // scheduleTime：每天触发一次清理的时间点（本地时间 HH:MM）。
    // 开关跟随 memory.enabled（记忆系统总开关），这里不再单独保存。
    contextTtl: {
      retentionHours: 72,
      keepMinVisible: 6,
      scheduleTime: '04:00',
    },
    debug: {
      dryRun: false,
      verbose: true,
    },
  };
}

/**
 * 3.0.x：关键词只剩一套（`talk.keywords`）。
 * 老配置里引擎额外认了 `auto.mustReplyKeywords`（界面看不见），这里把它并回可见的那一份，
 * 免得升级后行为悄悄变少；并标记 `keywordsMigrated`，之后不再重复搬。
 */
export function migrateReplyKeywords(raw) {
  if (!isPlainObject(raw)) return false;
  const legacy = Array.isArray(raw.auto?.mustReplyKeywords) ? raw.auto.mustReplyKeywords : [];
  const talk = isPlainObject(raw.talk) ? raw.talk : {};
  const current = Array.isArray(talk.keywords) ? talk.keywords.slice() : [];
  const seen = new Set(current.map((word) => String(word ?? '').trim()).filter(Boolean));
  let added = 0;
  for (const word of legacy) {
    const text = String(word ?? '').trim();
    if (!text || seen.has(text)) continue;
    current.push(text);
    seen.add(text);
    added += 1;
  }
  if (legacy.length > 0 || raw.auto?.mustReplyKeywords !== undefined) {
    raw.talk = { ...talk, keywords: current };
    if (isPlainObject(raw.auto)) delete raw.auto.mustReplyKeywords;
  }
  return added > 0;
}

/** Coerce a merged config into valid shapes and bounds. */
export function sanitizeConfig(input) {
  const base = defaultConfig();
  const raw = isPlainObject(input) ? input : {};
  const merged = deepMerge(base, raw);
  // 老配置没有 talk 段：说明还是「每条消息掷骰子」那一代设置，把说话长度/连发节奏一次性对齐
  // QQ-bridge 的默认值（500 字、最多 8 条、1~3 秒间隔、20 条上下文）。
  const legacy = raw.talk == null;
  const cfg = {
    enabled: merged.enabled !== false,
    qqnt: {
      pollMs: Math.round(clamp(merged.qqnt?.pollMs ?? base.qqnt.pollMs, 400, 60_000)),
      autoConnect: merged.qqnt?.autoConnect !== false,
      driverPath: String(merged.qqnt?.driverPath ?? '').trim(),
      testChat: String(merged.qqnt?.testChat ?? base.qqnt.testChat ?? '').trim().slice(0, 64),
    },
    model: {
      provider: String(merged.model?.provider ?? '').trim(),
      model: String(merged.model?.model ?? '').trim(),
      reasoningEffort: String(merged.model?.reasoningEffort ?? '').trim(),
      temperature: clamp(merged.model?.temperature ?? base.model.temperature, 0, 2),
      maxTokens: Math.round(clamp(merged.model?.maxTokens ?? base.model.maxTokens, 64, 8192)),
      maxRequestBytes: Math.round(clamp(merged.model?.maxRequestBytes ?? base.model.maxRequestBytes, 0, MAX_REQUEST_BYTES)),
    },
    persona: {
      name: String(merged.persona?.name ?? base.persona.name).trim() || base.persona.name,
      // 与默认文案逐字相同的文本不回存（留空 = 跟着代码里的默认走）。
      systemPrompt: String(merged.persona?.systemPrompt ?? '').trim().slice(0, 4000),
      prompt: String(merged.persona?.prompt ?? base.persona.prompt).slice(0, 8000),
    },
    auto: {
      maxRepliesPerMinute: Math.round(clamp(merged.auto?.maxRepliesPerMinute ?? base.auto.maxRepliesPerMinute, 1, 120)),
      maxRepliesPerHour: Math.round(clamp(merged.auto?.maxRepliesPerHour ?? base.auto.maxRepliesPerHour, 1, 2000)),
      contextWindow: legacy ? base.auto.contextWindow : Math.round(clamp(merged.auto?.contextWindow ?? base.auto.contextWindow, 2, 80)),
      transcriptMaxChars: Math.round(clamp(merged.auto?.transcriptMaxChars ?? base.auto.transcriptMaxChars, 500, 20000)),
      readImages: merged.auto?.readImages !== false,
      preferOriginalImage: merged.auto?.preferOriginalImage !== false,
    },
    talk: {
      atMention: merged.talk?.atMention !== false,
      nameMention: merged.talk?.nameMention !== false,
      question: merged.talk?.question !== false,
      // 空数组是用户明确关闭关键词唤醒，不能当作“没填”回落默认词。
      keywords: (() => {
        const source = raw.talk && Object.prototype.hasOwnProperty.call(raw.talk, 'keywords')
          ? toStringArray(merged.talk?.keywords)
          : base.talk.keywords;
        return source.map((word) => String(word).trim()).filter(Boolean).slice(0, 40);
      })(),
      wakeProbability: clamp(merged.talk?.wakeProbability ?? base.talk.wakeProbability, 0, 1),
      observeMs: Math.round(clamp(merged.talk?.observeMs ?? base.talk.observeMs, 500, 120_000)),
      onMentionObserveMs: Math.round(clamp(merged.talk?.onMentionObserveMs ?? base.talk.onMentionObserveMs, 0, 60_000)),
      wakeWindowMinutes: Math.round(clamp(merged.talk?.wakeWindowMinutes ?? base.talk.wakeWindowMinutes, 1, 1440)),
      maxWakePerWindow: Math.round(clamp(merged.talk?.maxWakePerWindow ?? base.talk.maxWakePerWindow, 1, 600)),
      noActionLimit: Math.round(clamp(merged.talk?.noActionLimit ?? base.talk.noActionLimit, 1, 20)),
      engageWindowMs: Math.round(clamp(merged.talk?.engageWindowMs ?? base.talk.engageWindowMs, 10_000, 1_800_000)),
      maxRounds: Math.round(clamp(merged.talk?.maxRounds ?? base.talk.maxRounds, 1, 12)),
      perSay: Math.round(clamp(merged.talk?.perSay ?? base.talk.perSay, 1, 8)),
      preSleepWaitMs: Math.round(clamp(merged.talk?.preSleepWaitMs ?? base.talk.preSleepWaitMs, 30_000, 3_600_000)),
      contextEpisodes: Math.round(clamp(merged.talk?.contextEpisodes ?? base.talk.contextEpisodes, 0, 50)),
      privateQuietMs: Math.round(clamp(merged.talk?.privateQuietMs ?? base.talk.privateQuietMs, 10_000, 3_600_000)),
      sleepMinMs: Math.round(clamp(merged.talk?.sleepMinMs ?? base.talk.sleepMinMs, 0, 7_200_000)),
      sleepMaxMs: Math.round(clamp(merged.talk?.sleepMaxMs ?? base.talk.sleepMaxMs, 0, 7_200_000)),
      // 安静关键词：默认给几个常见说法，用户也可以清空（清空 = 不启用）。
      muteKeywords: (() => {
        const list = toStringArray(merged.talk?.muteKeywords);
        const source = merged.talk && Object.prototype.hasOwnProperty.call(merged.talk, 'muteKeywords')
          ? list
          : base.talk.muteKeywords;
        return source.map((word) => String(word).trim()).filter(Boolean).slice(0, 20);
      })(),
      muteMs: Math.round(clamp(merged.talk?.muteMs ?? base.talk.muteMs, 10_000, 3_600_000)),
    },
    proactive: {
      enabled: merged.proactive?.enabled === true,
      idleThresholdMs: Math.round(clamp(merged.proactive?.idleThresholdMs ?? base.proactive.idleThresholdMs, 60_000, 86_400_000)),
      checkMinMs: Math.round(clamp(merged.proactive?.checkMinMs ?? base.proactive.checkMinMs, 60_000, 86_400_000)),
      checkMaxMs: Math.round(clamp(merged.proactive?.checkMaxMs ?? base.proactive.checkMaxMs, 60_000, 86_400_000)),
      probability: clamp(merged.proactive?.probability ?? base.proactive.probability, 0, 1),
    },
    access: {
      allowAll: merged.access?.allowAll !== false,
      allowChats: toStringArray(merged.access?.allowChats).slice(0, 200),
      denySenders: toStringArray(merged.access?.denySenders).slice(0, 200),
    },
    quiet: sanitizeQuiet(raw.quiet, raw.quietHours, base.quiet, raw.billing),
    tasks: sanitizeTasks(merged.tasks),
    sticker: {
      enabled: merged.sticker?.enabled !== false,
      maxCandidates: Math.round(clamp(merged.sticker?.maxCandidates ?? base.sticker.maxCandidates, 1, 40)),
      maxPerTurn: Math.round(clamp(merged.sticker?.maxPerTurn ?? base.sticker.maxPerTurn ?? 3, 1, 8)),
    },
    holidays: {
      // Custom holidays were removed from the UI; the built-in 国务院 table stays authoritative
      // (it still decides which days count as off-peak for billing).
      custom: [],
    },
    memory: {
      enabled: merged.memory?.enabled !== false,
      summaryMaxChars: Math.round(clamp(merged.memory?.summaryMaxChars ?? base.memory.summaryMaxChars, 60, 200)),
      summaryMinReplies: Math.round(clamp(merged.memory?.summaryMinReplies ?? base.memory.summaryMinReplies, 0, 20)),
      summaryMaxRows: Math.round(clamp(merged.memory?.summaryMaxRows ?? base.memory.summaryMaxRows, 10, 200)),
      summaryMaxPerHour: Math.round(clamp(merged.memory?.summaryMaxPerHour ?? base.memory.summaryMaxPerHour, 0, 200)),
      summaryBackfill: Math.round(clamp(merged.memory?.summaryBackfill ?? base.memory.summaryBackfill, 0, 10)),
    },
    // 上下文保留：保留时长可配（小时），至少保留这么多条「可见消息」，每天定时触发一次。
    contextTtl: {
      retentionHours: Math.round(clamp(merged.contextTtl?.retentionHours ?? base.contextTtl.retentionHours, 1, 8_760)),
      keepMinVisible: Math.round(clamp(merged.contextTtl?.keepMinVisible ?? base.contextTtl.keepMinVisible, 1, 200)),
      scheduleTime: normalizeClock(merged.contextTtl?.scheduleTime ?? base.contextTtl.scheduleTime, base.contextTtl.scheduleTime),
    },
    debug: {
      dryRun: merged.debug?.dryRun === true,
      verbose: merged.debug?.verbose === true,
    },
  };
  if (cfg.proactive.checkMaxMs < cfg.proactive.checkMinMs) cfg.proactive.checkMaxMs = cfg.proactive.checkMinMs;
  return cfg;
}

function normalizeClock(value, fallback) {
  const text = String(value ?? '').trim();
  const match = /^(\d{1,2})\s*[:：.]\s*(\d{1,2})$/.exec(text) || /^(\d{1,2})(\d{2})$/.exec(text);
  if (!match) return fallback;
  const hour = clamp(match[1], 0, 23);
  const minute = clamp(match[2], 0, 59);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

const MAX_QUIET_SLOTS = 24;
const MAX_TASKS = 30;
// 定时任务默认允许写多长：早报这类内容要放得下天气 + 寒暄，远超日常聊天的 20 字。
const DEFAULT_TASK_CHARS = 300;

/** Normalize the scheduled-task list: drop entries without a usable time, cap the count. */
function sanitizeTasks(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const [index, item] of list.entries()) {
    if (!isPlainObject(item)) continue;
    const time = normalizeClock(item.time, '');
    if (!time) continue;
    const prompt = String(item.prompt ?? '').trim().slice(0, 2000);
    if (!prompt) continue;
    let id = String(item.id ?? '').trim().slice(0, 40) || `task-${index + 1}`;
    while (seen.has(id)) id = `${id}-${out.length + 1}`;
    seen.add(id);
    const days = Array.isArray(item.days)
      ? [...new Set(item.days.map((day) => Math.round(Number(day))).filter((day) => day >= 1 && day <= 7))].sort((a, b) => a - b)
      : [];
    out.push({
      id,
      label: String(item.label ?? '').slice(0, 40),
      time,
      days,
      prompt,
      sticker: item.sticker === true,
      weather: item.weather === true,
      maxChars: Math.round(clamp(item.maxChars ?? DEFAULT_TASK_CHARS, 20, 1000)),
      enabled: item.enabled !== false,
      once: item.once === true,
    });
    if (out.length >= MAX_TASKS) break;
  }
  return out;
}

/** Normalize one quiet/billing window; returns null when the window is unusable. */
function sanitizeQuietSlot(slot, index, prefix = 'quiet') {
  if (!isPlainObject(slot)) return null;
  const start = normalizeClock(slot.start, '');
  const end = normalizeClock(slot.end, '');
  if (!start || !end || start === end) return null;
  const days = Array.isArray(slot.days)
    ? [...new Set(slot.days.map((day) => Math.round(Number(day))).filter((day) => day >= 1 && day <= 7))].sort((a, b) => a - b)
    : [];
  return {
    id: String(slot.id ?? `${prefix}-${index + 1}`).slice(0, 40) || `${prefix}-${index + 1}`,
    label: String(slot.label ?? '').slice(0, 40),
    days,
    start,
    end,
  };
}

/**
 * Build the quiet-hours config. Accepts the legacy `quietHours: {enabled, start, end}` shape
 * and turns it into a single every-day slot so existing setups keep working; also absorbs the
 * retired top-level `billing` object into `quiet.peak`.
 */
function sanitizeQuiet(quiet, legacy, base, legacyBilling) {
  const source = isPlainObject(quiet) ? quiet : {};
  const retired = isPlainObject(legacyBilling) ? legacyBilling : {};
  const legacyActive = isPlainObject(legacy) && (legacy.enabled === true || legacy.start || legacy.end);
  let slots = pickSlots(source.slots, 'quiet');
  if (slots.length === 0 && legacyActive) {
    const migrated = sanitizeQuietSlot(
      { id: 'quiet-1', label: '原静默时段', days: [], start: legacy.start, end: legacy.end },
      0,
      'quiet',
    );
    if (migrated) slots = [migrated];
  }
  if (slots.length === 0) slots = pickSlots(base.slots, 'quiet');

  const peakSource = isPlainObject(source.peak) ? source.peak : isPlainObject(retired.peak) ? retired.peak : {};
  // The peak schedule is a published DeepSeek pricing rule, not a user setting: always use the
  // built-in windows so peak detection cannot drift from the real billing schedule.
  const peakSlots = pickSlots(base.peak.slots, 'peak');

  return {
    enabled: (source.enabled ?? (legacyActive ? legacy.enabled === true : base.enabled)) === true,
    slots,
    peak: {
      enabled: (peakSource.enabled ?? retired.onlyOffPeak ?? base.peak.enabled) === true,
      pausePolling: (peakSource.pausePolling ?? retired.pausePollingOnPeak ?? base.peak.pausePolling) === true,
      slots: peakSlots,
    },
  };
}

/** Normalize a slot list, falling back to `[]` so the caller can decide the default. */
function pickSlots(list, prefix) {
  if (!Array.isArray(list)) return [];
  return list
    .map((slot, index) => sanitizeQuietSlot(slot, index, prefix))
    .filter(Boolean)
    .slice(0, MAX_QUIET_SLOTS);
}

export function resolveDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'plugin-data', DATA_DIR_NAME);
}

/**
 * The data root actually in use: `settings.json` 里的 `dataRoot`（规范化后的绝对路径），
 * 没写或写的就是默认根时用 `resolveDataDir()`。`settings.json` 自己永远留在默认根。
 */
export function resolveActiveRoot(settings) {
  const fallback = resolveDataDir();
  const custom = String(settings?.dataRoot ?? '').trim();
  if (!custom) return fallback;
  const resolved = path.resolve(custom);
  return path.resolve(resolved) === path.resolve(fallback) ? fallback : resolved;
}

/** Aggregated model-call accounting (tokens, request size, latency). */
export function defaultUsage() {
  return {
    calls: 0,
    failedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    requestBytes: 0,
    responseBytes: 0,
    latencyMs: 0,
    lastCall: null,
    recent: [],
  };
}

/** A clean `state.json` payload (stats, bot identity, sticker library, identity tables…). */
export function freshState() {
  return {
    stats: { received: 0, replied: 0, sent: 0, errors: 0, startedAt: nowIso() },
    usage: defaultUsage(),
    chats: {},
    bot: { selfId: '', nickname: '' },
    stickers: { syncedAt: '', total: 0, dir: '', items: [] },
    tasks: {},
    agentSessions: {},
    sessionGeneration: 0,
    // Sender identity: QQ numbers are the stable key, display names are only aliases.
    people: {},
    names: {},
    nameConflicts: {},
    whoisMiss: {},
    // 第几轮「唤醒 → 说到静默」，用于 10 轮窗口。
    episodes: {},
    // 上下文保留按「触发时刻」去重的持久记录；跨重载仍记得每个会话清过哪一次。
    contextTtlRuns: { scheduleTime: '', baseline: 0, sessions: {} },
    // 联网同步来的法定节假日表（按年份），内置表只当兜底。
    holidays: { byYear: {}, lastSyncedAt: 0, lastSource: '', lastError: '' },
  };
}

/* -------------------- durable-write / diagnostics helpers -------------------- */

const REPORT_EVENT_LIMIT = 200;
const REPORT_CHATLOG_LIMIT = 50;
const STATE_OBJECT_FIELDS = ['chats', 'tasks', 'agentSessions', 'people', 'names', 'nameConflicts', 'whoisMiss', 'episodes', 'contextTtlRuns'];

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function emptyReport() {
  const at = nowIso();
  return { version: 1, createdAt: at, updatedAt: at, events: [], state: null, chatLogs: {} };
}

/** `state.json.broken-<hash>` 候选名：先用短 hash，撞名或内容不一致时退到更长的确定性 hash。 */
function stateBackupCandidates(fileName, hash) {
  const short = hash.slice(0, 16);
  const names = [`${fileName}.broken-${short}`, `${fileName}.broken-${hash.slice(0, 32)}`, `${fileName}.broken-${hash}`];
  for (let index = 2; index <= 20; index += 1) names.push(`${fileName}.broken-${short}-${index}`);
  return names;
}

/**
 * 把磁盘上的 state 原始对象按「已知字段」拷成内存状态。
 * 正常字段的取值方式与旧版完全一致；只有已知字段类型明显不对时才记录进 `badFields`。
 */
function buildStateFromRaw(raw) {
  const base = freshState();
  const state = { ...base };
  const loadedFields = [];
  const badFields = [];
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);

  if (has('stats')) {
    if (isPlainObject(raw.stats)) {
      state.stats = { ...base.stats, ...raw.stats };
      loadedFields.push('stats');
    } else badFields.push('stats');
  }
  if (has('usage')) {
    if (isPlainObject(raw.usage)) {
      state.usage = { ...defaultUsage(), ...raw.usage };
      if (raw.usage.recent !== undefined && !Array.isArray(raw.usage.recent)) {
        badFields.push('usage.recent');
        state.usage.recent = [];
      }
      loadedFields.push('usage');
    } else badFields.push('usage');
  }
  if (has('bot')) {
    if (isPlainObject(raw.bot)) {
      state.bot = { ...base.bot, ...raw.bot };
      loadedFields.push('bot');
    } else badFields.push('bot');
  }
  if (has('stickers')) {
    if (isPlainObject(raw.stickers)) {
      if (raw.stickers.items !== undefined && !Array.isArray(raw.stickers.items)) badFields.push('stickers.items');
      state.stickers = {
        syncedAt: String(raw.stickers.syncedAt ?? ''),
        dir: String(raw.stickers.dir ?? ''),
        total: Number(raw.stickers.total) || 0,
        items: Array.isArray(raw.stickers.items) ? raw.stickers.items : [],
      };
      loadedFields.push('stickers');
    } else badFields.push('stickers');
  }
  for (const key of STATE_OBJECT_FIELDS) {
    if (!has(key)) continue;
    if (isPlainObject(raw[key])) {
      state[key] = raw[key];
      loadedFields.push(key);
    } else badFields.push(key);
  }
  if (has('sessionGeneration')) {
    const value = raw.sessionGeneration;
    const numeric = typeof value === 'number'
      ? value
      : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN);
    if (Number.isFinite(numeric)) {
      state.sessionGeneration = numeric > 0 ? Math.floor(numeric) : 0;
      loadedFields.push('sessionGeneration');
    } else badFields.push('sessionGeneration');
  }
  if (has('holidays')) {
    if (isPlainObject(raw.holidays)) {
      if (raw.holidays.byYear !== undefined && !isPlainObject(raw.holidays.byYear)) badFields.push('holidays.byYear');
      state.holidays = {
        byYear: isPlainObject(raw.holidays.byYear) ? raw.holidays.byYear : {},
        lastSyncedAt: Number(raw.holidays.lastSyncedAt) || 0,
        lastSource: String(raw.holidays.lastSource ?? ''),
        lastError: String(raw.holidays.lastError ?? ''),
      };
      loadedFields.push('holidays');
    } else badFields.push('holidays');
  }
  return { state, loadedFields, badFields };
}

/** 找从 start 开始的一个 JSON 字符串的结束位置（返回闭引号之后的下标）；不完整返回 -1。 */
function scanJsonString(text, start) {
  if (text[start] !== '"') return -1;
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '"') return index + 1;
    index += 1;
  }
  return -1;
}

/** 找从 start 开始的一个完整 JSON 值的结束位置（返回结束下标）；截断/不完整返回 -1。 */
function scanJsonValue(text, start) {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return -1;
  if (text[index] === '"') return scanJsonString(text, index);
  if (text[index] === '{' || text[index] === '[') {
    let depth = 0;
    let cursor = index;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '"') {
        const end = scanJsonString(text, cursor);
        if (end < 0) return -1;
        cursor = end;
        continue;
      }
      if (char === '{' || char === '[') depth += 1;
      else if (char === '}' || char === ']') {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
      cursor += 1;
    }
    return -1;
  }
  let end = index;
  while (end < text.length && !/[\s,}\]]/.test(text[end])) end += 1;
  return end > index ? end : -1;
}

/**
 * 从被截断/写坏的 state.json 文本里尽可能抢救完整的顶层字段。
 * 只做顺序扫描：一旦某个值不完整就停下，之前已经完整解析的字段照样能救回来。
 */
function salvageTopLevelFields(text) {
  const fields = {};
  const keys = [];
  let index = 0;
  const length = text.length;
  const skipWhitespace = () => {
    while (index < length && /\s/.test(text[index])) index += 1;
  };
  skipWhitespace();
  if (text[index] !== '{') return { fields, keys, closed: false };
  index += 1;
  let closed = false;
  while (index < length) {
    skipWhitespace();
    if (text[index] === '}') {
      closed = true;
      break;
    }
    if (text[index] === ',') {
      index += 1;
      continue;
    }
    if (text[index] !== '"') break;
    const keyEnd = scanJsonString(text, index);
    if (keyEnd < 0) break;
    let key;
    try {
      key = JSON.parse(text.slice(index, keyEnd));
    } catch {
      break;
    }
    index = keyEnd;
    skipWhitespace();
    if (text[index] !== ':') break;
    index += 1;
    skipWhitespace();
    const valueStart = index;
    const valueEnd = scanJsonValue(text, valueStart);
    if (valueEnd < 0) break;
    let value;
    try {
      value = JSON.parse(text.slice(valueStart, valueEnd));
    } catch {
      break;
    }
    // 用 defineProperty 而不是赋值：顶层键如果是 "__proto__"，不能改掉原型链。
    Object.defineProperty(fields, key, { value, enumerable: true, writable: true, configurable: true });
    keys.push(key);
    index = valueEnd;
    skipWhitespace();
    if (index >= length) break;
    if (text[index] === ',') {
      index += 1;
      continue;
    }
    if (text[index] === '}') {
      closed = true;
      break;
    }
    break;
  }
  return { fields, keys, closed };
}

/**
 * 判断 state.json 内容属于哪种状态：
 * ok / recovered（截断抢救）/ corrupt / root-not-object / bad-fields。
 * 任何非 ok 的情况都进入保护状态；解析错误只保留错误类型与位置，不保存原文片段。
 */
function diagnoseStateText(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!clean.trim()) {
    return { status: 'corrupt', reason: 'empty-file', badFields: [], loadedFields: [], salvagedFields: [], parseError: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (error) {
    const match = /position\s+(\d+)/i.exec(String(error?.message ?? ''));
    const parseError = { name: String(error?.name ?? 'SyntaxError'), position: match ? Number(match[1]) : null };
    const salvaged = salvageTopLevelFields(clean);
    if (salvaged.keys.length > 0) {
      const built = buildStateFromRaw(salvaged.fields);
      return {
        status: 'recovered',
        reason: salvaged.closed ? 'parse-error' : 'truncated',
        state: built.state,
        loadedFields: built.loadedFields,
        badFields: built.badFields,
        salvagedFields: salvaged.keys,
        parseError,
      };
    }
    return { status: 'corrupt', reason: 'parse-error', badFields: [], loadedFields: [], salvagedFields: [], parseError };
  }
  if (!isPlainObject(parsed)) {
    const rootType = Array.isArray(parsed) ? 'array' : (parsed === null ? 'null' : typeof parsed);
    return { status: 'root-not-object', reason: 'root-not-object', rootType, badFields: [], loadedFields: [], salvagedFields: [], parseError: null };
  }
  const built = buildStateFromRaw(parsed);
  if (built.badFields.length > 0) {
    return {
      status: 'bad-fields',
      reason: 'bad-field-types',
      state: built.state,
      loadedFields: built.loadedFields,
      badFields: built.badFields,
      salvagedFields: [],
      parseError: null,
    };
  }
  return {
    status: 'ok',
    reason: '',
    state: built.state,
    loadedFields: built.loadedFields,
    badFields: [],
    salvagedFields: [],
    parseError: null,
  };
}

/** 按物理行拆分聊天 JSONL，保留原文与换行符（\n / \r\n / 末尾无换行）。 */
function splitChatLogLines(text) {
  const lines = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue;
    let end = index;
    let eol = '\n';
    if (end > start && text[end - 1] === '\r') {
      end -= 1;
      eol = '\r\n';
    }
    lines.push({ line: lines.length + 1, raw: text.slice(start, end), eol, terminated: true });
    start = index + 1;
  }
  if (start < text.length) {
    lines.push({ line: lines.length + 1, raw: text.slice(start), eol: '', terminated: false });
  }
  return lines;
}

/**
 * 解析已经拆好的聊天行：有效行照常返回；异常行保留原文（base64）与行号。
 * tail-incomplete = 最后一个非空行没有换行符且 JSON 解析失败；其余解析失败/非对象行都是 corrupt-record。
 */
function analyzeChatLogRecords(records) {
  const rows = [];
  const issues = [];
  let nonBlank = 0;
  let lastNonBlank = -1;
  for (let index = 0; index < records.length; index += 1) {
    if (records[index].raw.trim() !== '') lastNonBlank = index;
  }
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.raw.trim() === '') continue;
    nonBlank += 1;
    let row = null;
    let parsed = false;
    try {
      row = JSON.parse(record.raw);
      parsed = true;
    } catch {
      parsed = false;
    }
    if (parsed && isPlainObject(row)) {
      rows.push(row);
      continue;
    }
    const tailIncomplete = !parsed && index === lastNonBlank && record.terminated === false;
    issues.push({
      kind: tailIncomplete ? 'tail-incomplete' : 'corrupt-record',
      line: record.line,
      terminated: record.terminated,
      bytes: Buffer.byteLength(record.raw, 'utf8'),
      rawBase64: Buffer.from(record.raw, 'utf8').toString('base64'),
      reason: parsed ? 'not-object' : 'parse-error',
    });
  }
  return {
    rows,
    issues,
    nonBlank,
    tailIncomplete: issues.filter((issue) => issue.kind === 'tail-incomplete').length,
    corruptRecords: issues.filter((issue) => issue.kind === 'corrupt-record').length,
  };
}

/** 隔离文件名的确定性签名：同样的坏行（行号/类型/原文）总得到同一个 hash。 */
function chatLogIssueDigest(issues) {
  const canonical = issues
    .map((issue) => `${issue.line}\t${issue.kind}\t${issue.terminated ? '1' : '0'}\t${issue.rawBase64}`)
    .join('\n');
  return sha256Hex(Buffer.from(canonical, 'utf8'));
}

/** 目录 fsync 只是尽力而为：Windows 上对目录 fsync 经常不支持，失败不影响写入结果。 */
function fsyncDirectory(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best-effort */
  }
}

/**
 * 唯一临时文件 + fsync + 读回校验 + 原子替换。
 * 任何一步失败都会清理临时文件，原目标文件保持不动。
 */
function writeTextAtomic(file, text) {
  const expected = Buffer.isBuffer(text) ? text : Buffer.from(String(text ?? ''), 'utf8');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, expected, { flag: 'wx', mode: 0o600 });
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'r+');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    const back = fs.readFileSync(tmp);
    if (!back.equals(expected)) {
      const error = new Error('写盘后读回校验不一致');
      error.code = 'EVERIFY';
      throw error;
    }
    fs.renameSync(tmp, file);
    fsyncDirectory(path.dirname(file));
    return file;
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/**
 * 只在目标不存在时创建文件（备份/隔离用）：临时文件写完并校验后，用硬链接或
 * COPYFILE_EXCL 提交，绝不覆盖已有文件。
 */
function writeFileNoClobber(file, data) {
  const expected = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, expected, { flag: 'wx', mode: 0o600 });
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'r+');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    const back = fs.readFileSync(tmp);
    if (!back.equals(expected)) {
      const error = new Error('写盘后读回校验不一致');
      error.code = 'EVERIFY';
      throw error;
    }
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      if (error?.code === 'EEXIST') throw error;
      const fallback = new Set(['EPERM', 'ENOSYS', 'EXDEV', 'ENOTSUP', 'EINVAL', 'EACCES']);
      if (!fallback.has(error?.code)) throw error;
      fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    fsyncDirectory(path.dirname(file));
    return file;
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export class BotStore {
  /**
   * `options.dir` points at one account's folder (`accounts/<uin>`); without it the legacy flat
   * layout is used. `options.root` is always the plugin data root, where `settings.json` lives.
   */
  constructor(log, options = {}) {
    this.root = path.resolve(options.root ?? resolveDataDir());
    this.dir = path.resolve(options.dir ?? this.root);
    // 日志走 getter/setter：宿主在构造 BotStore 时往往还没有可用的 log（要等 plugin.log
    // 路径建好再注入），所以构造期间的诊断先缓存在 bootDiagnostics，注入真实 log 时自动补发。
    this._sink = typeof log === 'function' ? log : null;
    this._dispatcher = (kind, text, extra) => this._emitDiagnostic(kind, text, extra);
    this.bootDiagnostics = [];
    // Every account keeps its own settings: `config.json` lives inside the account folder, so
    // switching the signed-in QQ account also switches persona, participation model, schedules…
    // `root/config.json` only serves as the seed for a brand-new account (see `ensureAccountConfig`).
    this.configFile = path.join(this.dir, 'config.json');
    this.stateFile = path.join(this.dir, 'state.json');
    this.reportFile = path.join(this.dir, 'report.json');
    this.config = defaultConfig();
    this.state = freshState();
    this.stateLoadedFromDisk = false;
    this.stateStatus = 'missing';
    this.stateProtection = null;
    this.stateReadOnly = false;
    this.stateFreshPath = '';
    this.stateDiagnosis = null;
    this.report = emptyReport();
    this._stateNoticeKeys = new Set();
    this._chatLogSeen = new Map();
    this._chatLogErrorSeen = new Set();
    this.configLoadedFromDisk = false;
    this.logs = [];
    this.logSeq = 0;
    this.load();
  }

  /** 诊断日志统一入口；宿主 `store.log = fn` 赋值时会自动补发构造期间缓存的日志。 */
  get log() {
    return this._dispatcher;
  }

  set log(fn) {
    this._sink = typeof fn === 'function' ? fn : null;
    if (this._sink) this.flushBootDiagnostics();
  }

  /**
   * 补发构造期间（真实 log 还没注入时）缓存的诊断。
   * 不传 target 时发给当前注入的 log；也可以显式传一个回调。返回补发条数。
   */
  flushBootDiagnostics(target) {
    const emit = typeof target === 'function' ? target : this._sink;
    if (typeof emit !== 'function' || this.bootDiagnostics.length === 0) return 0;
    const pending = this.bootDiagnostics;
    this.bootDiagnostics = [];
    for (const item of pending) {
      try {
        emit(item.kind, item.text, item.extra);
      } catch {
        /* logging must never break the plugin */
      }
    }
    return pending.length;
  }

  _emitDiagnostic(kind, text, extra) {
    const entry = { at: nowIso(), kind: String(kind ?? 'info'), text: String(text ?? '') };
    if (extra !== undefined) entry.extra = extra;
    if (this._sink) {
      try {
        this._sink(entry.kind, entry.text, extra);
      } catch {
        /* logging must never break the plugin */
      }
      return;
    }
    this.bootDiagnostics.push(entry);
    if (this.bootDiagnostics.length > REPORT_EVENT_LIMIT) {
      this.bootDiagnostics.splice(0, this.bootDiagnostics.length - REPORT_EVENT_LIMIT);
    }
  }

  /** 同一类诊断在一次运行里只报一次（避免 EBUSY/备份失败时每次 saveState 都刷屏）。 */
  _noteOnce(key, kind, text) {
    if (!(this._stateNoticeKeys instanceof Set)) this._stateNoticeKeys = new Set();
    if (this._stateNoticeKeys.has(key)) return false;
    this._stateNoticeKeys.add(key);
    this._emitDiagnostic(kind, text);
    this._reportEvent(kind, text);
    return true;
  }

  _reportEvent(kind, text) {
    const event = { at: nowIso(), kind: String(kind ?? 'info'), text: String(text ?? '') };
    this.report.events.push(event);
    if (this.report.events.length > REPORT_EVENT_LIMIT) {
      this.report.events.splice(0, this.report.events.length - REPORT_EVENT_LIMIT);
    }
    this.report.updatedAt = event.at;
  }

  /** 从磁盘读入上一次的诊断报表；文件不存在/损坏时从空白开始（报表本身不参与恢复决策）。 */
  _loadReport() {
    const empty = emptyReport();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.reportFile, 'utf8'));
      if (isPlainObject(parsed)) {
        const events = Array.isArray(parsed.events)
          ? parsed.events
            .filter((item) => isPlainObject(item) && typeof item.text === 'string')
            .map((item) => ({ at: typeof item.at === 'string' ? item.at : '', kind: String(item.kind ?? 'info'), text: item.text }))
            .slice(-REPORT_EVENT_LIMIT)
          : [];
        this.report = {
          version: 1,
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : empty.createdAt,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : empty.updatedAt,
          events,
          state: isPlainObject(parsed.state) ? parsed.state : null,
          chatLogs: isPlainObject(parsed.chatLogs) ? parsed.chatLogs : {},
        };
        return;
      }
    } catch {
      /* 没有报表或报表损坏：从空白开始，下一次诊断会重写 */
    }
    this.report = empty;
  }

  /** 把当前诊断（state + chatlog 隔离信息 + 事件）持久化到 report.json；不含 state 的实际值。 */
  _writeReport() {
    try {
      const payload = {
        version: 1,
        kind: 'dsh-QQntFishbowl-diagnostics',
        createdAt: this.report.createdAt,
        updatedAt: nowIso(),
        pid: process.pid,
        state: this.stateDiagnosis ?? null,
        chatLogs: this.report.chatLogs,
        events: this.report.events.slice(-REPORT_EVENT_LIMIT),
      };
      this.report.updatedAt = payload.updatedAt;
      this.writeJson(this.reportFile, payload);
      return true;
    } catch (error) {
      // 报表写失败不能拖垮插件，也不能递归触发报表写入。
      this._emitDiagnostic('warn', `写诊断报表 ${path.basename(this.reportFile)} 失败（${error?.code ?? error?.name ?? '错误'}）`);
      return false;
    }
  }

  /**
   * Point the store at another account's folder (used when the account is only learned after QQ
   * finished logging in, or when the signed-in account changes). Only the state moves: the shared
   * configuration at the root stays untouched.
   */
  useDir(dir) {
    const next = path.resolve(dir);
    if (next === this.dir) return false;
    this.dir = next;
    this.configFile = path.join(this.dir, 'config.json');
    this.stateFile = path.join(this.dir, 'state.json');
    this.reportFile = path.join(this.dir, 'report.json');
    this.config = defaultConfig();
    this.configLoadedFromDisk = false;
    this.state = freshState();
    this.stateLoadedFromDisk = false;
    this.stateStatus = 'missing';
    this.stateProtection = null;
    this.stateReadOnly = false;
    this.stateFreshPath = '';
    this.stateDiagnosis = null;
    this.report = emptyReport();
    this._stateNoticeKeys = new Set();
    this._chatLogSeen = new Map();
    this._chatLogErrorSeen = new Set();
    // Settings belong to the account now: reload whatever this account saved last time.
    this.load();
    return true;
  }

  /** 数据根迁移/回退用：只换 `root`（`settings.json` 仍留在默认根，由调用方写指针）。 */
  setRoot(root) {
    this.root = path.resolve(root);
    return this.root;
  }

  /**
   * Make sure the current account has a `config.json`.
   *
   * A brand-new account must never start from bare defaults when the user already tuned the
   * plugin, so the seed order is: the legacy shared file at the root → the most recently written
   * config of another account → defaults. The legacy root file is renamed afterwards so it cannot
   * be mistaken for the live configuration.
   */
  ensureAccountConfig() {
    try {
      if (fs.existsSync(this.configFile)) return;
      const legacy = path.join(this.root, 'config.json');
      if (legacy !== this.configFile && fs.existsSync(legacy)) {
        fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
        fs.copyFileSync(legacy, this.configFile);
        const aside = path.join(this.root, `config.migrated-${Date.now()}.json`);
        try {
          fs.renameSync(legacy, aside);
        } catch {
          /* keeping the copy is enough */
        }
        this.log('info', `已把根目录的配置搬进账号目录（${path.basename(this.configFile)}）`);
        return;
      }
      const inherited = this.findSiblingConfig();
      if (inherited) {
        fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
        fs.copyFileSync(inherited.file, this.configFile);
        this.log('info', `新账号没有自己的设置，先沿用 #${inherited.uin} 的那份`);
      }
    } catch (error) {
      this.log('warn', `准备账号配置失败：${error?.message ?? error}`);
    }
  }

  /** Newest/largest `accounts/<uin>/config.json` of another account, used to seed a new one. */
  findSiblingConfig() {
    const accounts = path.join(this.root, 'accounts');
    let best = null;
    let entries = [];
    try {
      entries = fs.readdirSync(accounts, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(accounts, entry.name, 'config.json');
      if (path.resolve(file) === path.resolve(this.configFile)) continue;
      try {
        const stat = fs.statSync(file);
        if (!best || stat.size > best.size || (stat.size === best.size && stat.mtimeMs > best.mtimeMs)) {
          best = { uin: entry.name, file, size: stat.size, mtimeMs: stat.mtimeMs };
        }
      } catch {
        /* ignore accounts without their own config */
      }
    }
    return best;
  }

  ensureDir() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }

  load() {
    this.ensureDir();
    this.ensureAccountConfig();
    this._loadReport();
    try {
      if (fs.existsSync(this.configFile)) {
        const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        const migrated = migrateReplyKeywords(raw);
        this.config = sanitizeConfig(raw);
        this.configLoadedFromDisk = true;
        if (migrated) {
          // 迁移只在内存里做的话，磁盘上那份旧字段会留下，于是每次启动都要再迁一遍、再喊一次。
          // 这里顺手落盘：旧字段消失，隐藏关键词从此就在「唤醒关键词」里。
          this.ensureDir();
          this.writeJson(this.configFile, this.config);
          this.log('info', '旧配置里的隐藏关键词（auto.mustReplyKeywords）已并入「唤醒关键词」，现在可以在设置页看到并修改');
        }
      } else {
        this.config = defaultConfig();
        this.saveConfig();
      }
    } catch (error) {
      this.log('error', `读取配置失败，已回退默认值：${error?.message ?? error}`);
      this.config = defaultConfig();
    }
    try {
      this._loadState();
    } catch (error) {
      // `_loadState` 自己会处理读盘/解析/保护；走到这里说明遇到了意料之外的内部错误。
      this._noteOnce('state-load-unexpected', 'warn', `读取运行状态失败（${error?.code ?? error?.name ?? '未知错误'}）：本次不会覆盖 ${path.basename(this.stateFile)}`);
      this.state = freshState();
      this.stateLoadedFromDisk = false;
      this.stateStatus = 'unreadable';
      this.stateReadOnly = true;
      this.stateProtection = this.stateProtection ?? { reason: 'unexpected-error', detectedAt: nowIso(), readOnly: true, backup: null };
      this.stateDiagnosis = this.stateDiagnosis ?? {
        file: path.basename(this.stateFile),
        status: 'unreadable',
        detectedAt: nowIso(),
        reason: 'unexpected-error',
        readOnlyThisRun: true,
        backup: null,
        resolvedAt: null,
        resolution: null,
      };
    }
    this._writeReport();
  }

  writeJson(file, value) {
    this.ensureDir();
    writeTextAtomic(file, JSON.stringify(value, null, 2));
  }

  /* -------------------- state.json 保护 / 恢复 / 诊断 -------------------- */

  /** 读取并分类 state.json；损坏时进入保护状态并先备份原文件。正常字段与旧版保持兼容。 */
  _loadState() {
    this.state = freshState();
    this.stateLoadedFromDisk = false;
    this.stateStatus = 'missing';
    this.stateProtection = null;
    this.stateReadOnly = false;
    this.stateFreshPath = '';
    this.stateDiagnosis = null;
    this._stateNoticeKeys = new Set();
    const fileName = path.basename(this.stateFile);
    const detectedAt = nowIso();

    let raw;
    try {
      raw = fs.readFileSync(this.stateFile);
    } catch (error) {
      const code = String(error?.code ?? '');
      if (code === 'ENOENT') {
        this.stateStatus = 'missing';
        this.stateDiagnosis = {
          file: fileName,
          status: 'missing',
          detectedAt,
          bytes: 0,
          readOnlyThisRun: false,
          backup: null,
          freshFile: null,
          resolvedAt: null,
          resolution: null,
        };
        return;
      }
      // EBUSY / EACCES / EPERM / EIO…：本次运行读不到原文件，绝不覆盖；保存只写 .fresh-<ts>。
      this.stateStatus = 'unreadable';
      this.stateReadOnly = true;
      this.stateProtection = { reason: 'read-error', code, detectedAt, readOnly: true, backup: null };
      this.stateDiagnosis = {
        file: fileName,
        status: 'unreadable',
        detectedAt,
        bytes: null,
        reason: 'read-error',
        errorCode: code,
        readOnlyThisRun: true,
        backup: null,
        freshFile: null,
        resolvedAt: null,
        resolution: null,
      };
      this._noteOnce('state-unreadable', 'error', `读取运行状态失败（${code || '读取错误'}）：本次启动不会覆盖 ${fileName}，保存时只写 .fresh-<ts> 旁路文件`);
      return;
    }

    const bytes = raw.length;
    const hash = sha256Hex(raw);
    const diagnosis = diagnoseStateText(raw.toString('utf8'));
    const base = {
      file: fileName,
      detectedAt,
      bytes,
      sha256: hash,
      readOnlyThisRun: false,
      backup: null,
      freshFile: null,
      resolvedAt: null,
      resolution: null,
    };
    if (diagnosis.status === 'ok') {
      this.state = diagnosis.state;
      this.stateLoadedFromDisk = true;
      this.stateStatus = 'ok';
      this.stateDiagnosis = { ...base, status: 'ok', reason: '', loadedFields: diagnosis.loadedFields };
      return;
    }

    this.stateStatus = diagnosis.status;
    this.stateDiagnosis = {
      ...base,
      status: diagnosis.status,
      reason: diagnosis.reason,
      rootType: diagnosis.rootType ?? null,
      badFields: diagnosis.badFields ?? [],
      salvagedFields: diagnosis.salvagedFields ?? [],
      loadedFields: diagnosis.loadedFields ?? [],
      parseError: diagnosis.parseError ?? null,
    };
    this.stateProtection = {
      reason: diagnosis.reason,
      status: diagnosis.status,
      detectedAt,
      rawBytes: bytes,
      rawSha256: hash,
      badFields: diagnosis.badFields ?? [],
      salvagedFields: diagnosis.salvagedFields ?? [],
      backup: null,
    };
    if (diagnosis.status === 'recovered' || diagnosis.status === 'bad-fields') {
      // 能抢救/能读出的有效字段先装进内存；保存前仍必须先备份并校验原文件。
      this.state = diagnosis.state;
      this.stateLoadedFromDisk = true;
    }
    this._noteOnce(
      'state-damaged',
      'warn',
      `运行状态 ${fileName} ${this._describeStateDamage(diagnosis)}，已进入保护状态；保存前会先备份并校验原文件`,
    );
    // 加载阶段就把损坏原文件备份走：即使进程下一刻被杀，原始内容也能找回。
    this._ensureStateBackup();
  }

  _describeStateDamage(diagnosis) {
    switch (diagnosis.status) {
      case 'recovered':
        return `解析失败（可能被截断），已从完整顶层字段中抢救 ${diagnosis.salvagedFields?.length ?? 0} 个字段`;
      case 'corrupt':
        return diagnosis.reason === 'empty-file' ? '为空或只有空白' : '解析失败';
      case 'root-not-object':
        return `根不是对象（实际为 ${diagnosis.rootType ?? '未知类型'}）`;
      case 'bad-fields':
        return `已知字段类型异常（${(diagnosis.badFields ?? []).join('、') || '未知字段'}）`;
      default:
        return '状态异常';
    }
  }

  /** 备份失败时只记录诊断（备份本身绝不覆盖已有 .broken-* 文件）。 */
  _stateBackupFailed(error) {
    const code = String(error?.code ?? error?.name ?? 'EUNKNOWN');
    const backup = { ok: false, verified: false, file: null, error: code };
    if (this.stateProtection) this.stateProtection.backup = backup;
    if (this.stateDiagnosis) this.stateDiagnosis.backup = backup;
    this._noteOnce(
      'state-backup-failed',
      'error',
      `备份损坏的 ${path.basename(this.stateFile)} 失败（${code}）：本次不会覆盖原文件，保存只写 .fresh-<ts> 旁路文件`,
    );
    return backup;
  }

  /**
   * 确保当前损坏的 state.json 已有一份「内容一致且读回校验通过」的 `.broken-<hash>` 备份。
   * 已存在同名备份时只校验、绝不覆盖；校验不通过就换更长的确定性 hash 名。
   * 每次保存前都会重新校验，确认备份成功后调用方才允许覆盖 state.json。
   */
  _ensureStateBackup() {
    const protection = this.stateProtection;
    if (!protection) return { ok: true, verified: true, skipped: true };
    if (this.stateReadOnly || protection.readOnly) return { ok: false, verified: false, reason: 'read-only' };
    const fileName = path.basename(this.stateFile);
    let raw;
    try {
      raw = fs.readFileSync(this.stateFile);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // 原文件已经不在了：没有可备份的内容，也就不用再拦着保存。
        const missing = { ok: true, verified: true, missing: true, file: null, bytes: 0, sha256: '' };
        protection.backup = missing;
        if (this.stateDiagnosis) this.stateDiagnosis.backup = missing;
        return missing;
      }
      return this._stateBackupFailed(error);
    }
    const hash = sha256Hex(raw);
    const previous = protection.backup;
    if (previous?.verified && previous.file && previous.sha256 === hash) {
      try {
        const existing = fs.readFileSync(path.join(path.dirname(this.stateFile), previous.file));
        if (existing.equals(raw)) return { ...previous, reused: true };
      } catch {
        /* 备份读不回来：继续走下面的候选名重新备份 */
      }
    }
    for (const name of stateBackupCandidates(fileName, hash)) {
      const target = path.join(path.dirname(this.stateFile), name);
      if (fs.existsSync(target)) {
        try {
          const existing = fs.readFileSync(target);
          if (existing.equals(raw)) {
            const backup = { ok: true, verified: true, file: name, bytes: raw.length, sha256: hash, reused: true };
            protection.backup = backup;
            if (this.stateDiagnosis) this.stateDiagnosis.backup = backup;
            this._noteOnce('state-backup', 'info', `原运行状态已备份并读回校验：${name}（${raw.length} 字节）`);
            return backup;
          }
        } catch {
          /* 已有备份读不出来就不动它，换下一个候选名 */
        }
        continue;
      }
      try {
        writeFileNoClobber(target, raw);
      } catch (error) {
        if (error?.code === 'EEXIST') continue;
        return this._stateBackupFailed(error);
      }
      let written;
      try {
        written = fs.readFileSync(target);
      } catch (error) {
        return this._stateBackupFailed(error);
      }
      if (!written.equals(raw)) {
        // 刚写出来的备份校验不一致：删掉自己刚建的这个坏备份，绝不覆盖别人的文件。
        try {
          fs.unlinkSync(target);
        } catch {
          /* ignore */
        }
        return this._stateBackupFailed({ code: 'EBACKUPVERIFY' });
      }
      const backup = { ok: true, verified: true, file: name, bytes: raw.length, sha256: hash, reused: false };
      protection.backup = backup;
      if (this.stateDiagnosis) this.stateDiagnosis.backup = backup;
      this._noteOnce('state-backup', 'info', `原运行状态已备份并读回校验：${name}（${raw.length} 字节）`);
      return backup;
    }
    return this._stateBackupFailed({ code: 'EBACKUPEXHAUSTED' });
  }

  _uniqueFreshPath() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '');
    let candidate = `${this.stateFile}.fresh-${stamp}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    let attempt = 1;
    while (fs.existsSync(candidate)) {
      candidate = `${this.stateFile}.fresh-${stamp}-${process.pid}-${crypto.randomBytes(3).toString('hex')}-${attempt}`;
      attempt += 1;
    }
    return candidate;
  }

  /** 本次运行不能碰 state.json 时，把状态写到唯一旁路文件（同一 run 复用同一个 .fresh-<ts>）。 */
  _writeStateAside(reasonKey) {
    if (!this.stateFreshPath) this.stateFreshPath = this._uniqueFreshPath();
    const name = path.basename(this.stateFreshPath);
    try {
      this.writeJson(this.stateFreshPath, this.state);
    } catch (error) {
      const code = String(error?.code ?? error?.name ?? 'EUNKNOWN');
      const noticed = this._noteOnce(
        `state-aside-failed:${reasonKey}:${code}`,
        'error',
        `写运行状态旁路文件失败（${code}）：${path.basename(this.stateFile)} 未被改动`,
      );
      if (noticed) this._writeReport();
      return '';
    }
    if (this.stateDiagnosis) {
      this.stateDiagnosis.freshFile = name;
      if (this.stateReadOnly) this.stateDiagnosis.readOnlyThisRun = true;
    }
    const noticed = this._noteOnce(
      `state-aside:${reasonKey}:${name}`,
      'error',
      `本次不覆盖 ${path.basename(this.stateFile)}，运行状态写到旁路文件 ${name}${this.stateReadOnly ? '（原文件本次读取失败）' : '（原文件尚未通过备份校验）'}`,
    );
    if (noticed) this._writeReport();
    return this.stateFreshPath;
  }

  saveConfig() {
    try {
      // Guard for the config file (kept separate from the state.json protection below): a run that
      // never read the real config must not replace it with defaults. Losing 7 KB of settings to a
      // 3 KB default file is exactly how the schedules and the persona disappeared once.
      if (!this.configLoadedFromDisk && this.configFile) {
        let existing = 0;
        try {
          existing = fs.statSync(this.configFile).size;
        } catch {
          existing = 0;
        }
        if (existing > 2048) {
          const aside = `${this.configFile}.fresh-${Date.now()}`;
          this.writeJson(aside, this.config);
          this.log('error', `配置还没读进来，先不覆盖 ${path.basename(this.configFile)}（本次写到 ${path.basename(aside)}）`);
          return;
        }
      }
      // 每次写盘前留一份上一版（最多 5 份），改坏三项提示词时能手工找回。
      try {
        if (fs.existsSync(this.configFile)) {
          fs.copyFileSync(this.configFile, `${this.configFile}.prev-${Date.now()}`);
          const dir = path.dirname(this.configFile);
          const backups = fs.readdirSync(dir)
            .filter((name) => name.startsWith(`${path.basename(this.configFile)}.prev-`))
            .sort()
            .reverse();
          for (const stale of backups.slice(5)) fs.unlinkSync(path.join(dir, stale));
        }
      } catch {
        /* 备份失败不影响保存 */
      }
      this.writeJson(this.configFile, this.config);
      this.configLoadedFromDisk = true;
    } catch (error) {
      this.log('warn', `保存配置失败：${error?.message ?? error}`);
    }
  }

  saveState() {
    const fileName = path.basename(this.stateFile);
    try {
      // 1) 本次读取失败（EBUSY/EACCES…）：绝不在本 run 覆盖原文件，只写唯一 .fresh-<ts>。
      if (this.stateReadOnly) {
        const aside = this._writeStateAside('state-readonly');
        return { ok: Boolean(aside), written: aside ? 'aside' : 'none', file: aside, reason: 'state-unreadable' };
      }
      // 2) 损坏/截断/字段类型坏：保存前必须备份并校验成功，才允许覆盖原 state.json。
      if (this.stateProtection) {
        const backup = this._ensureStateBackup();
        if (!backup.ok || !backup.verified) {
          const aside = this._writeStateAside('state-unbacked');
          return { ok: Boolean(aside), written: aside ? 'aside' : 'none', file: aside, reason: 'backup-failed' };
        }
      }
      // 3) 这次启动没读到过 state.json（且没有损坏保护记录），但文件突然出现了：不覆盖它。
      if (!this.stateLoadedFromDisk && !this.stateProtection && fs.existsSync(this.stateFile)) {
        const aside = this._writeStateAside('state-not-loaded');
        return { ok: Boolean(aside), written: aside ? 'aside' : 'none', file: aside, reason: 'not-loaded' };
      }
      const wasProtected = Boolean(this.stateProtection);
      const previousStatus = this.stateDiagnosis?.status ?? '';
      // 4) 唯一临时文件 + fsync + 读回校验 + 原子替换。
      this.writeJson(this.stateFile, this.state);
      this.stateLoadedFromDisk = true;
      this.stateStatus = 'ok';
      this.stateProtection = null;
      this.stateReadOnly = false;
      if (this.stateDiagnosis) {
        this.stateDiagnosis.status = 'ok';
        this.stateDiagnosis.resolvedAt = nowIso();
        this.stateDiagnosis.resolution = wasProtected ? 'saved-after-backup' : 'saved';
        if (wasProtected) this.stateDiagnosis.recoveredFrom = previousStatus;
        if (this.stateFreshPath && fs.existsSync(this.stateFreshPath)) this.stateDiagnosis.freshFile = path.basename(this.stateFreshPath);
      }
      if (wasProtected) {
        this._reportEvent('info', `运行状态已在备份校验后重新保存（${fileName}）`);
        this._writeReport();
      }
      return { ok: true, written: 'state', file: this.stateFile, backup: this.stateDiagnosis?.backup ?? null };
    } catch (error) {
      const code = String(error?.code ?? error?.name ?? 'EUNKNOWN');
      const noticed = this._noteOnce(`state-save-failed:${code}`, 'warn', `保存运行状态失败（${code}）：${fileName} 未被改动，稍后会重试`);
      if (noticed) this._writeReport();
      return { ok: false, written: 'none', error: code };
    }
  }

  /* ----------------------------- 法定节假日表 ----------------------------- */

  /** 同步表（按年份），给 `holidays.setRemoteHolidayTables()` 用。 */
  holidayRemote() {
    return this.state.holidays?.byYear ?? {};
  }

  /**
   * 存一份某年的节假日表（联网同步的结果）。
   * @param {number} year
   * @param {{source: string, fetchedAt: number, offDays: Map<string, string>|Record<string,string>|Array, workdays: Set<string>|string[], names?: string[]}} table
   */
  setHolidayTable(year, table) {
    const target = Number(year);
    if (!Number.isInteger(target)) throw new Error(`年份不合法：${year}`);
    const offDays = table?.offDays;
    const list = offDays instanceof Map
      ? [...offDays.entries()].map(([date, name]) => ({ date, name }))
      : Array.isArray(offDays)
        ? offDays
        : Object.entries(offDays ?? {}).map(([date, name]) => ({ date, name }));
    const workdays = table?.workdays instanceof Set ? [...table.workdays] : Array.from(table?.workdays ?? []);
    const entry = {
      source: String(table?.source ?? 'unknown'),
      fetchedAt: Number(table?.fetchedAt ?? Date.now()),
      offDays: list,
      workdays,
      names: Array.isArray(table?.names) ? table.names : [],
    };
    this.state.holidays = this.state.holidays ?? { byYear: {}, lastSyncedAt: 0, lastSource: '', lastError: '' };
    this.state.holidays.byYear[String(target)] = entry;
    this.state.holidays.lastSyncedAt = entry.fetchedAt;
    this.state.holidays.lastSource = entry.source;
    this.state.holidays.lastError = '';
    this.saveState();
    return entry;
  }

  /** 记一条同步失败（界面要能看见「上次同步失败了」）。 */
  noteHolidayError(message) {
    this.state.holidays = this.state.holidays ?? { byYear: {}, lastSyncedAt: 0, lastSource: '', lastError: '' };
    this.state.holidays.lastError = String(message ?? '').slice(0, 300);
    this.saveState();
  }

  /** 界面/接口用的摘要：哪些年份有表、多少天、什么时候同步的。 */
  holidaySummary() {
    const byYear = this.state.holidays?.byYear ?? {};
    const tables = Object.entries(byYear)
      .map(([year, table]) => ({
        year: Number(year),
        source: String(table?.source ?? ''),
        fetchedAt: Number(table?.fetchedAt ?? 0),
        offDays: Array.isArray(table?.offDays) ? table.offDays.length : 0,
        workdays: Array.isArray(table?.workdays) ? table.workdays.length : 0,
        names: Array.isArray(table?.names) ? table.names : [],
      }))
      .sort((a, b) => a.year - b.year);
    return {
      tables,
      lastSyncedAt: Number(this.state.holidays?.lastSyncedAt ?? 0),
      lastSource: String(this.state.holidays?.lastSource ?? ''),
      lastError: String(this.state.holidays?.lastError ?? ''),
    };
  }

  /**
   * 改名时把人设卡里的旧名字一起换掉。
   *
   * 人设名字 (`persona.name`) 和卡文 (`persona.prompt`) 是两份数据：前者进唤醒包【身份】
   * 和日志，后者是 system prompt 里那段自述。只改名字不同步卡文，模型就会同时看到
   * 「你是新名字」和「你叫旧名字」两种说法——它一般会信后者（更靠前、更详细）。
   * 用户在界面上改名时不该手动去卡文里找旧名字，所以这里顺手同步。
   *
   * @returns {{ text: string, count: number }} 同步后的卡文，以及替换了多少处（0 = 卡文里没提到旧名字）
   */
  static syncPersonaName(oldName, newName, prompt) {
    const from = String(oldName ?? '').trim();
    const to = String(newName ?? '').trim();
    const text = String(prompt ?? '');
    if (!from || !to || from === to || !text.includes(from)) return { text, count: 0 };
    // 只替换前 20 处，避免卡文里出现一大堆同名占位符时改出意外。
    let left = 20;
    return {
      text: (() => {
        let out = '';
        let rest = text;
        while (left > 0) {
          const index = rest.indexOf(from);
          if (index < 0) break;
          out += rest.slice(0, index) + to;
          rest = rest.slice(index + from.length);
          left -= 1;
        }
        return out + rest;
      })(),
      count: 20 - left,
    };
  }

  /** Merge a partial patch into the config, persist it, and return the result. */
  patchConfig(patch) {
    const next = { ...this.config };
    if (isPlainObject(patch)) {
      for (const [key, value] of Object.entries(patch)) {
        if (!(key in next)) continue;
        if (isPlainObject(value) && isPlainObject(next[key])) {
          next[key] = deepMerge(next[key], value);
        } else {
          next[key] = value;
        }
      }
      // 改名同步：只在「改了名字但没同时给新卡文」时动手，别覆盖用户自己改的卡文。
      const oldName = this.config?.persona?.name;
      const newName = next?.persona?.name;
      const promptGiven = isPlainObject(patch.persona) && typeof patch.persona.prompt === 'string';
      if (oldName && newName && String(oldName) !== String(newName) && !promptGiven) {
        const prompt = next?.persona?.prompt ?? this.config?.persona?.prompt ?? '';
        const synced = BotStore.syncPersonaName(oldName, newName, prompt);
        if (synced.count > 0) {
          next.persona = { ...(next.persona ?? {}), prompt: synced.text };
          this.addLog('info', `人设名字改为「${newName}」，卡文里 ${synced.count} 处「${oldName}」已同步`);
        }
      }
    }
    this.config = sanitizeConfig(next);
    this.saveConfig();
    return this.config;
  }

  publicConfig() {
    return { ...this.config };
  }

  /**
   * Restore built-in defaults while keeping scheduled tasks. Sticker library, account bindings,
   * counters and other runtime data live outside the config (state.json/settings.json) and are
   * never touched by this reset.
   */
  resetConfig() {
    const tasks = Array.isArray(this.config?.tasks) ? this.config.tasks : [];
    const next = defaultConfig();
    next.tasks = tasks;
    this.config = sanitizeConfig(next);
    this.saveConfig();
    this.addLog('info', '已恢复默认配置（保留定时任务和表情库）');
    return this.config;
  }

  /* ------------------------------- logging ------------------------------- */

  addLog(kind, text, extra) {
    this.logSeq += 1;
    const entry = {
      seq: this.logSeq,
      at: Date.now(),
      time: nowIso(),
      kind,
      text: plainChatText(String(text ?? '')).slice(0, 2000),
      ...(extra && isPlainObject(extra) ? extra : {}),
    };
    this.logs.push(entry);
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT);
    return entry;
  }

  logsSince(since) {
    const from = Number(since) || 0;
    return this.logs.filter((entry) => entry.seq > from);
  }

  clearLogs() {
    this.logs = [];
  }

  /* -------------------------------- stats -------------------------------- */

  touchChat(chatKey, patch) {
    const current = this.state.chats[chatKey] ?? { received: 0, replied: 0 };
    this.state.chats[chatKey] = { ...current, ...patch };
    return this.state.chats[chatKey];
  }

  bumpStat(key) {
    this.state.stats[key] = (Number(this.state.stats[key]) || 0) + 1;
  }

  /**
   * Record one model call. `usage` is DSH's TokenUsage (may be undefined when the
   * provider sends no usage chunk); request/response sizes are byte counts.
   */
  recordUsage(entry) {
    const usage = this.state.usage ?? (this.state.usage = defaultUsage());
    const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const call = {
      at: Date.now(),
      time: nowIso(),
      provider: String(entry?.provider ?? ''),
      model: String(entry?.model ?? ''),
      chatKey: String(entry?.chatKey ?? ''),
      chatTitle: String(entry?.chatTitle ?? ''),
      ok: entry?.ok !== false,
      requestBytes: number(entry?.requestBytes),
      responseBytes: number(entry?.responseBytes),
      latencyMs: number(entry?.latencyMs),
      inputTokens: number(entry?.usage?.inputTokens),
      outputTokens: number(entry?.usage?.outputTokens),
      cacheReadTokens: number(entry?.usage?.cacheReadTokens),
      cacheWriteTokens: number(entry?.usage?.cacheWriteTokens),
      reasoningTokens: number(entry?.usage?.reasoningTokens),
      error: entry?.error ? String(entry.error).slice(0, 200) : '',
    };
    const total =
      number(entry?.usage?.totalTokens) || call.inputTokens + call.outputTokens;

    usage.calls += 1;
    if (!call.ok) usage.failedCalls += 1;
    usage.inputTokens += call.inputTokens;
    usage.outputTokens += call.outputTokens;
    usage.totalTokens += total;
    usage.cacheReadTokens += call.cacheReadTokens;
    usage.cacheWriteTokens += call.cacheWriteTokens;
    usage.reasoningTokens += call.reasoningTokens;
    usage.requestBytes += call.requestBytes;
    usage.responseBytes += call.responseBytes;
    usage.latencyMs += call.latencyMs;
    usage.lastCall = call;
    usage.recent = [call, ...(Array.isArray(usage.recent) ? usage.recent : [])].slice(0, 20);

    if (call.chatKey) {
      const chat = this.state.chats[call.chatKey] ?? { received: 0, replied: 0 };
      this.state.chats[call.chatKey] = {
        ...chat,
        calls: (Number(chat.calls) || 0) + 1,
        inputTokens: (Number(chat.inputTokens) || 0) + call.inputTokens,
        outputTokens: (Number(chat.outputTokens) || 0) + call.outputTokens,
        lastTokens: total,
      };
    }
    this.saveState();
    return call;
  }

  resetUsage() {
    this.state.usage = defaultUsage();
    for (const chat of Object.values(this.state.chats)) {
      delete chat.calls;
      delete chat.inputTokens;
      delete chat.outputTokens;
      delete chat.lastTokens;
    }
    this.saveState();
  }

  /* ------------------------------ sticker library ------------------------------ */

  /** All known stickers (regardless of enabled). */
  listStickers() {
    return Array.isArray(this.state.stickers?.items) ? this.state.stickers.items : [];
  }

  /**
   * Merge one scan of QQ's own emoji folder into the library.
   *
   * The folder (`Tencent Files\<uin>\nt_qq\nt_data\Emoji\personal_emoji\Ori`) holds the real
   * artwork at full resolution and its file name already is the MD5 of the bytes, so it is both
   * a stable id and a complete list. The 58x58 panel thumbnails are only used to learn the
   * editable 收藏表情 titles, which the old qq-bridge used as its catalogue key; they are often
   * missing or all "自定义表情", so every entry also gets a fallback title and a unique suffix.
   * Learned meanings (desc/mood/tags) survive a resync because entries are keyed by file hash.
   */
  syncStickers(scanned, dir = '') {
    const previous = new Map(this.listStickers().map((item) => [item.hash, item]));
    const used = new Set();
    const next = [];
    for (const raw of Array.isArray(scanned) ? scanned : []) {
      const hash = String(raw?.hash ?? '').trim().toLowerCase();
      if (!hash) continue;
      const old = previous.get(hash) ?? {};
      /* 面板里「只看得到缩略图」的条目，原图一落盘就会换成文件哈希（panel:xxxx → md5）。
       * 哈希变了、指纹没变，识别过的含义要跟着搬过去，否则每换一次哈希就丢一次 desc。 */
      let learned = old;
      if (!previous.has(hash) && raw?.fp) {
        let best = null;
        let bestScore = 61;
        for (const entry of previous.values()) {
          if (!entry.fp || !entry.desc) continue;
          const score = fpDistance(entry.fp, raw.fp);
          if (score < bestScore) {
            bestScore = score;
            best = entry;
          }
        }
        if (best) learned = best;
      }
      const observed = String(raw?.title ?? old.panelTitle ?? '').trim();
      const generic = !observed || observed === '自定义表情' || observed === '表情';
      const panelOnly = Boolean(raw?.panelOnly ?? old.panelOnly);
      /* Panel-only entries have no artwork file, so their hash is `panel:<fp>`: label them by the
       * fingerprint tail instead of the literal "pane" that `hash.slice(0, 4)` would produce. */
      const fallback = panelOnly ? `面板表情 ${hash.replace(/^panel:/, '').slice(0, 4)}` : `表情 ${hash.slice(0, 4)}`;
      let title = String(old.title ?? '').trim();
      if (!title || generic) title = generic ? fallback : observed;
      let unique = title;
      let suffix = 2;
      while (used.has(unique)) {
        unique = `${title} ${suffix}`;
        suffix += 1;
      }
      used.add(unique);
      next.push({
        hash,
        file: String(raw?.file ?? old.file ?? ''),
        bytes: Number(raw?.bytes ?? old.bytes) || 0,
        mtime: String(raw?.mtime ?? old.mtime ?? ''),
        fp: String(raw?.fp ?? old.fp ?? ''),
        title: unique,
        panelTitle: observed,
        panelOnly,
        /* A panel-only entry has no artwork on disk; this crop keeps the library previewable. */
        thumb: String(raw?.thumb ?? old.thumb ?? ''),
        desc: String(learned.desc ?? ''),
        mood: String(learned.mood ?? ''),
        tags: Array.isArray(learned.tags) ? learned.tags : [],
        contexts: Array.isArray(learned.contexts) ? learned.contexts : [],
        enabled: learned.enabled !== false,
        uses: Number(learned.uses) || 0,
        lastUsedAt: Number(learned.lastUsedAt) || 0,
        addedAt: Number(learned.addedAt) || Date.now(),
        images: Number(learned.images) || 0,
      });
    }
    this.state.stickers = { syncedAt: nowIso(), total: next.length, dir: String(dir ?? ''), items: next };
    this.saveState();
    return { total: next.length, added: next.filter((item) => !previous.has(item.hash)).length };
  }

  /** Folder that currently backs the library (empty until a successful sync). */
  stickerDir() {
    return String(this.state.stickers?.dir ?? '');
  }

  patchSticker(hash, patch) {
    const key = String(hash ?? '').trim().toLowerCase();
    const items = this.listStickers();
    const item = items.find((entry) => entry.hash === key);
    if (!item) return null;
    if (typeof patch?.title === 'string' && patch.title.trim()) item.title = patch.title.trim().slice(0, 40);
    if (typeof patch?.desc === 'string') item.desc = patch.desc.slice(0, 400);
    if (typeof patch?.mood === 'string') item.mood = patch.mood.slice(0, 40);
    if (Array.isArray(patch?.tags)) item.tags = toStringArray(patch.tags).slice(0, 12);
    if (Array.isArray(patch?.contexts)) item.contexts = toStringArray(patch.contexts).slice(0, 12);
    if (typeof patch?.enabled === 'boolean') item.enabled = patch.enabled;
    this.saveState();
    return item;
  }

  /** Remember which stickers were already sent during a test sync (used by the UI). */
  noteStickerSent(hash) {
    const key = String(hash ?? '').trim().toLowerCase();
    const item = this.listStickers().find((entry) => entry.hash === key);
    if (!item) return null;
    item.uses = (Number(item.uses) || 0) + 1;
    item.lastUsedAt = Date.now();
    this.saveState();
    return item;
  }

  /** Per-chat sticker bookkeeping: when the last sticker went out and which times it did. */
  stickerChat(chatKey) {
    const key = String(chatKey ?? '');
    if (!isPlainObject(this.state.stickerChats)) this.state.stickerChats = {};
    const entry = this.state.stickerChats[key];
    if (!isPlainObject(entry)) return { lastAt: 0, times: [] };
    return {
      lastAt: Number(entry.lastAt) || 0,
      times: Array.isArray(entry.times) ? entry.times.filter((t) => Number.isFinite(Number(t))).map(Number) : [],
    };
  }

  noteStickerChat(chatKey) {
    const key = String(chatKey ?? '');
    if (!isPlainObject(this.state.stickerChats)) this.state.stickerChats = {};
    const now = Date.now();
    const entry = this.stickerChat(chatKey);
    const times = entry.times.filter((t) => now - t < 3600_000);
    times.push(now);
    this.state.stickerChats[key] = { lastAt: now, times: times.slice(-60) };
    return this.state.stickerChats[key];
  }

  /** Drops the whole library (the artwork itself lives in QQ's folder and is untouched). */
  resetStickers() {
    this.state.stickers = { syncedAt: '', total: 0, dir: '', items: [] };
    this.saveState();
    return { total: 0 };
  }

  /** Scheduled-task bookkeeping: which occurrence already ran (key = `<date>|<time>`). */
  taskState(id) {
    const key = String(id ?? '');
    if (!isPlainObject(this.state.tasks)) this.state.tasks = {};
    const entry = this.state.tasks[key];
    if (!isPlainObject(entry)) return { lastRunKey: '', lastRunAt: 0, runs: 0, lastManualAt: 0 };
    return {
      lastRunKey: String(entry.lastRunKey ?? ''),
      lastRunAt: Number(entry.lastRunAt) || 0,
      runs: Number(entry.runs) || 0,
      lastManualAt: Number(entry.lastManualAt) || 0,
    };
  }

  /**
   * 先占坑：只写 lastRunKey / lastRunAt，不增加次数。
   * 定时任务一跑就是几十秒（搜索 + 模型 + 逐条发送），如果等跑完才记账，
   * 下一个 20 秒的调度 tick 会认为这一档还没跑过，再发一遍（11-28 20:00 真实事故）。
   */
  claimTaskRun(id, runKey) {
    const key = String(id ?? '');
    if (!isPlainObject(this.state.tasks)) this.state.tasks = {};
    const entry = this.taskState(key);
    this.state.tasks[key] = {
      lastRunKey: String(runKey ?? ''),
      lastRunAt: Date.now(),
      runs: entry.runs,
      lastManualAt: entry.lastManualAt,
    };
    this.saveState();
    return this.state.tasks[key];
  }

  noteTaskRun(id, runKey) {
    const key = String(id ?? '');
    if (!isPlainObject(this.state.tasks)) this.state.tasks = {};
    const entry = this.taskState(key);
    this.state.tasks[key] = {
      lastRunKey: String(runKey ?? ''),
      lastRunAt: Date.now(),
      runs: entry.runs + 1,
      lastManualAt: entry.lastManualAt,
    };
    this.saveState();
    return this.state.tasks[key];
  }

  /** Manual "send now": remember when, but never claim the scheduled slot. */

  /** 作废一次「已执行」记账（手动跑误占槽位时用），保留手动时间与次数。 */
  clearTaskRun(id) {
    const key = String(id ?? '');
    if (!isPlainObject(this.state.tasks)) return;
    const entry = this.state.tasks[key];
    if (!isPlainObject(entry)) return;
    entry.lastRunKey = '';
    this.saveState();
  }

  noteTaskManual(id, at = Date.now()) {
    const key = String(id ?? '');
    if (!isPlainObject(this.state.tasks)) this.state.tasks = {};
    const entry = this.taskState(key);
    this.state.tasks[key] = {
      lastRunKey: entry.lastRunKey,
      lastRunAt: entry.lastRunAt,
      runs: entry.runs,
      lastManualAt: Number(at) || Date.now(),
    };
    this.saveState();
    return this.state.tasks[key].lastManualAt;
  }

  resetTaskRuns() {
    this.state.tasks = {};
    this.saveState();
    return { tasks: {} };
  }

  /* ---------------------------- sender identity ---------------------------- */

  /**
   * The QQ number behind a display name inside one chat, or '' when the name was never resolved.
   *
   * Group messages only carry the name the sender currently uses, so this index is what turns a
   * name into a stable identity. Renames are handled by rebinding the name to the same uin.
   */
  uinFor(chatKey, name) {
    const key = String(chatKey ?? '');
    const who = String(name ?? '').trim();
    if (!key || !who) return '';
    const index = this.state.names?.[key];
    if (isPlainObject(index) && index[who]) return String(index[who]);
    // Private chats can never read the peer's QQ number from a profile card, and a person is
    // often first resolved in a group. Fall back to the global name/alias table so a known
    // person keeps the same identity everywhere — but only when exactly one uin matches.
    const matches = new Set();
    for (const [uin, entry] of Object.entries(this.state.people ?? {})) {
      if (!isPlainObject(entry)) continue;
      const names = [entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
      if (names.some((item) => String(item ?? '').trim() === who)) matches.add(String(uin));
    }
    return matches.size === 1 ? [...matches][0] : '';
  }

  person(uin) {
    const id = String(uin ?? '');
    if (!id) return null;
    const entry = this.state.people?.[id];
    return isPlainObject(entry) ? entry : null;
  }

  /**
   * True when a failed profile-card lookup should not be retried yet.
   *
   * Reading a QQ number costs a background click, and when QQ refuses to open the card the click
   * budget is wasted for every single message. A miss is remembered per chat+name for
   * ten minutes (see `whoisBlocked`) so a broken card costs one attempt, not one per message.
   */
  whoisBlocked(chatKey, name, retryMs = 10 * 60_000) {
    const key = String(chatKey ?? '');
    const who = String(name ?? '').trim();
    if (!key || !who) return false;
    const miss = this.state.whoisMiss?.[key];
    if (!isPlainObject(miss)) return false;
    const raw = miss[who];
    const at = typeof raw === 'number' ? raw : Number(raw?.at) || 0;
    const ttl = typeof raw === 'number' ? retryMs : Number(raw?.ttl) || retryMs;
    return at > 0 && Date.now() - at < ttl;
  }

  noteWhoisMiss(chatKey, name, { ttlMs = 10 * 60_000 } = {}) {
    const key = String(chatKey ?? '');
    const who = String(name ?? '').trim();
    if (!key || !who) return;
    if (!isPlainObject(this.state.whoisMiss)) this.state.whoisMiss = {};
    if (!isPlainObject(this.state.whoisMiss[key])) this.state.whoisMiss[key] = {};
    // A row that has already scrolled out of the loaded list is a transient miss: their next
    // message brings a fresh row, so retry soon instead of going blind for ten minutes.
    this.state.whoisMiss[key][who] = { at: Date.now(), ttl: Math.max(30_000, Number(ttlMs) || 0) };
    this.saveState();
  }

  /** Drop every pending miss so the next message retries (used after a manual resolve). */
  clearWhoisMiss(chatKey = '') {
    const key = String(chatKey ?? '');
    if (!key) {
      this.state.whoisMiss = {};
    } else if (isPlainObject(this.state.whoisMiss)) {
      delete this.state.whoisMiss[key];
    }
    this.saveState();
  }

  /** True when two different QQ numbers have used this display name in this chat. */
  nameIsAmbiguous(chatKey, name) {
    const key = String(chatKey ?? '');
    const who = String(name ?? '').trim();
    const list = this.state.nameConflicts?.[key]?.[who];
    return Array.isArray(list) && list.length > 1;
  }

  /**
   * Bind a display name to a QQ number, keeping every earlier name as an alias.
   *
   * Returns `{ uin, name, renamedFrom }`: renamedFrom carries the previous display name when the
   * same QQ number now shows up under a different one, which is exactly the case the log marks.
   */
  bindPerson({ chatKey, name, uin, nickname = '' }) {
    const id = String(uin ?? '').trim();
    const who = String(name ?? '').trim();
    if (!id || !who) return null;
    const key = String(chatKey ?? '');
    const now = Date.now();
    if (!isPlainObject(this.state.people)) this.state.people = {};
    if (!isPlainObject(this.state.names)) this.state.names = {};
    if (!isPlainObject(this.state.nameConflicts)) this.state.nameConflicts = {};
    const prev = isPlainObject(this.state.people[id]) ? this.state.people[id] : null;
    const renamedFrom = prev && prev.name && prev.name !== who ? prev.name : '';
    const aliases = new Set(Array.isArray(prev?.aliases) ? prev.aliases : []);
    if (prev?.name) aliases.add(prev.name);
    aliases.add(who);

    this.state.people[id] = {
      uin: id,
      name: who,
      nickname: String(nickname ?? prev?.nickname ?? ''),
      aliases: Array.from(aliases).slice(-6),
      firstSeen: Number(prev?.firstSeen) || now,
      lastSeen: now,
      chats: Array.from(new Set([...(Array.isArray(prev?.chats) ? prev.chats : []), key].filter(Boolean))).slice(0, 20),
    };

    if (key) {
      if (!isPlainObject(this.state.names[key])) this.state.names[key] = {};
      const owner = String(this.state.names[key][who] ?? '');
      if (owner && owner !== id) {
        // Same name, different person: remember both so the engine stops trusting the shortcut.
        if (!isPlainObject(this.state.nameConflicts[key])) this.state.nameConflicts[key] = {};
        const list = new Set(Array.isArray(this.state.nameConflicts[key][who]) ? this.state.nameConflicts[key][who] : []);
        list.add(owner);
        list.add(id);
        this.state.nameConflicts[key][who] = Array.from(list).slice(0, 8);
      }
      for (const alias of this.state.people[id].aliases) {
        if (!this.state.names[key][alias]) this.state.names[key][alias] = id;
      }
      this.state.names[key][who] = id;
    }
    this.saveState();
    return { uin: id, name: who, renamedFrom };
  }

  /** Refresh lastSeen for a known person without touching the recorded name. */
  touchPerson(uin, { chatKey = '' } = {}) {
    const id = String(uin ?? '');
    const entry = this.person(id);
    if (!entry) return null;
    entry.lastSeen = Date.now();
    const key = String(chatKey ?? '');
    if (key) entry.chats = Array.from(new Set([...(Array.isArray(entry.chats) ? entry.chats : []), key])).slice(0, 20);
    return entry;
  }

  peopleList() {
    return Object.values(this.state.people ?? {}).sort((a, b) => Number(b?.lastSeen ?? 0) - Number(a?.lastSeen ?? 0));
  }

  /** Drop the identity cache (names and people); the next message re-resolves as unknown. */
  resetPeople() {
    this.state.people = {};
    this.state.names = {};
    this.state.nameConflicts = {};
    this.saveState();
    return { people: 0, names: 0 };
  }

  /* ---------------------------- chat transcript --------------------------- */

  /** Append-only transcript per chat, one JSON object per line — the base for memory features. */
  chatLogFile(chatKey) {
    // Keep CJK so `g:示例群` stays recognisable, and only strip what Windows forbids in a name.
    const safe = String(chatKey || 'unknown')
      .replace(/[:\\/*?"<>|]+/g, '_')
      .replace(/[\u0000-\u001f]+/g, '')
      .replace(/^\.+$/, 'unknown')
      .slice(0, 80) || 'unknown';
    return path.join(this.dir, 'chats', `${safe}.jsonl`);
  }

  appendChatLog(chatKey, entry) {
    // 记忆系统总开关关掉后：不再转写（只靠 DSH 会话上下文）。身份识别与 state.people 不受影响。
    if (this.config?.memory?.enabled === false) return '';
    try {
      const file = this.chatLogFile(chatKey);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // 现有文件非空但末尾不是换行（很可能是上次写到一半/被截断）：先补一个换行，
      // 免得新记录粘在坏行后面变成同一条坏记录；原坏行除多一个换行外保持原样。
      let prefix = '';
      try {
        const stat = fs.statSync(file);
        if (stat.size > 0) {
          const fd = fs.openSync(file, 'r');
          try {
            const tail = Buffer.alloc(1);
            fs.readSync(fd, tail, 0, 1, stat.size - 1);
            if (tail[0] !== 0x0a) prefix = '\n';
          } finally {
            try {
              fs.closeSync(fd);
            } catch {
              /* ignore */
            }
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      fs.appendFileSync(file, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');
      return file;
    } catch (error) {
      this.log('warn', `写聊天记录失败：${error?.message ?? error}`);
      return '';
    }
  }

  /**
   * 拿到新的「名字 → QQ 号」后回头补历史记录：
   * - 行里 uin 为空、名字正好是这个人的 → 填上 uin
   * - 行里 uin 已经等于这个号、名字还是旧的 → 改成新名字（改名后新名字也能搜到旧记录）
   * 只动 uin / name 两个字段；自己发的行（dir=out）不回填；没有改动就不重写文件。
   */
  backfillIdentity(chatKey, { name = '', uin = '' } = {}) {
    const target = String(name ?? '').trim();
    const id = String(uin ?? '').trim();
    const nothing = { rows: 0, filledUin: 0, renamed: 0, changed: 0 };
    if (!target || !id) return nothing;
    const file = this.chatLogFile(chatKey);
    try {
      if (!fs.existsSync(file)) return nothing;
      const text = fs.readFileSync(file, 'utf8');
      // `rows` 的旧返回值来自 split(/\r?\n/).length（含末尾空段），保持兼容。
      const legacyRowCount = text.split(/\r?\n/).length;
      const records = splitChatLogLines(text);
      const analyzed = analyzeChatLogRecords(records);
      let filledUin = 0;
      let renamed = 0;
      const out = records.map((record) => {
        if (record.raw.trim() === '') return record.raw + record.eol;
        let row;
        try {
          row = JSON.parse(record.raw);
        } catch {
          return record.raw + record.eol;
        }
        if (!row || typeof row !== 'object' || Array.isArray(row) || row.dir === 'out') return record.raw + record.eol;
        const rowUin = String(row.uin ?? '').trim();
        if (rowUin) {
          if (rowUin === id && String(row.name ?? '').trim() !== target) {
            row.name = target;
            renamed += 1;
            return `${JSON.stringify(row)}${record.eol}`;
          }
          return record.raw + record.eol;
        }
        if (String(row.name ?? '').trim() === target) {
          row.uin = id;
          filledUin += 1;
          return `${JSON.stringify(row)}${record.eol}`;
        }
        return record.raw + record.eol;
      });
      if (!filledUin && !renamed) return { ...nothing, rows: legacyRowCount };
      // 反写前先把坏行原文隔离一份（sidecar）；坏行本身在重写结果里逐字节保留。
      if (analyzed.issues.length > 0) {
        let quarantine = null;
        try {
          quarantine = this._ensureChatLogQuarantine(file, analyzed.issues);
        } catch (error) {
          quarantine = { ok: false, signature: chatLogIssueDigest(analyzed.issues).slice(0, 16), error: String(error?.code ?? error?.name ?? 'EUNKNOWN') };
        }
        try {
          this._noteChatLogDamage(file, analyzed, quarantine);
        } catch {
          /* 诊断失败不影响回填 */
        }
      }
      // 原子写：唯一临时文件 + fsync + 读回校验 + rename；失败时原文件保持不动。
      writeTextAtomic(file, out.join(''));
      return { rows: legacyRowCount, filledUin, renamed, changed: filledUin + renamed };
    } catch (error) {
      this.log('warn', `回填聊天记录失败：${error?.message ?? error}`);
      return { ...nothing, error: String(error?.message ?? error) };
    }
  }

  /* ------------------------------ episodes -------------------------------- */

  /** 第几次「唤醒 → 说到静默」；重启后接着数，不会重号。 */
  episodeCounter(chatKey) {
    if (!isPlainObject(this.state.episodes)) this.state.episodes = {};
    return Number(this.state.episodes[chatKey]) || 0;
  }

  bumpEpisode(chatKey) {
    if (!isPlainObject(this.state.episodes)) this.state.episodes = {};
    const next = this.episodeCounter(chatKey) + 1;
    this.state.episodes[chatKey] = next;
    this.saveState();
    return next;
  }

  /** 每轮的目录：`{ "37": {fromSeq,toSeq,wakeAt,sleepAt,speakers,replies} }`。 */
  episodeIndexFile(chatKey) {
    return this.chatLogFile(chatKey).replace(/\.jsonl$/, '.idx.json');
  }

  readEpisodeIndex(chatKey) {
    try {
      const file = this.episodeIndexFile(chatKey);
      if (!fs.existsSync(file)) return {};
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return isPlainObject(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  writeEpisodeIndex(chatKey, index) {
    try {
      const file = this.episodeIndexFile(chatKey);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(index, null, 1), 'utf8');
      return true;
    } catch (error) {
      this.log('warn', `写轮次索引失败：${error?.message ?? error}`);
      return false;
    }
  }

  /** 更新一轮的元数据（开口时记开始，静默时记结束）。 */
  patchEpisode(chatKey, episode, patch) {
    if (this.config?.memory?.enabled === false) return null;
    const index = this.readEpisodeIndex(chatKey);
    const key = String(episode);
    const current = isPlainObject(index[key]) ? index[key] : {};
    index[key] = { ...current, ...patch };
    this.writeEpisodeIndex(chatKey, index);
    return index[key];
  }

  /**
   * 用转写里的真实名字重建每一轮的 speakers。
   * 老版本把会话名写进了这一栏（`["示例群"]`），转写里每行都带 `name` + `episode`，可以直接修回来。
   */
  rebuildEpisodeSpeakers(chatKey) {
    try {
      const rows = this.readChatLog(chatKey);
      const index = this.readEpisodeIndex(chatKey);
      const byEpisode = new Map();
      for (const row of rows) {
        const episode = Number(row?.episode ?? 0);
        const name = String(row?.name ?? '').trim();
        if (!episode || !name) continue;
        if (!byEpisode.has(episode)) byEpisode.set(episode, []);
        const list = byEpisode.get(episode);
        if (!list.includes(name)) list.push(name);
      }
      let updated = 0;
      for (const [episode, speakers] of byEpisode) {
        const key = String(episode);
        const entry = isPlainObject(index[key]) ? index[key] : null;
        if (!entry || !speakers.length) continue;
        if (JSON.stringify(entry.speakers ?? []) === JSON.stringify(speakers)) continue;
        entry.speakers = speakers;
        updated += 1;
      }
      if (updated) this.writeEpisodeIndex(chatKey, index);
      return { ok: true, episodes: byEpisode.size, updated };
    } catch (error) {
      this.log('warn', `重建在场人失败：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  /* ----------------------- chat transcript diagnostics --------------------- */

  _relativeChatPath(file) {
    const relative = path.relative(this.dir, file);
    return (relative && !relative.startsWith('..') ? relative : path.basename(file)).replace(/\\/g, '/');
  }

  _noteChatLogReadError(file, info) {
    const relative = this._relativeChatPath(file);
    const code = String(info?.code || info?.name || '读取错误');
    const key = `${relative}|${code}`;
    if (this._chatLogErrorSeen.has(key)) return;
    this._chatLogErrorSeen.add(key);
    const message = `读取聊天记录失败：${relative}（${code}）；本次按空转写继续，不改动原文件`;
    this._emitDiagnostic('warn', message);
    this._reportEvent('warn', message);
    this._writeReport();
  }

  _trimChatLogReport() {
    const entries = Object.entries(this.report.chatLogs);
    if (entries.length <= REPORT_CHATLOG_LIMIT) return;
    entries.sort((a, b) => String(a[1]?.detectedAt ?? '').localeCompare(String(b[1]?.detectedAt ?? '')));
    for (const [key] of entries.slice(0, entries.length - REPORT_CHATLOG_LIMIT)) delete this.report.chatLogs[key];
  }

  _chatLogSidecarMatches(file, expected) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isPlainObject(parsed)) return false;
      if (parsed.signature !== expected.signature) return false;
      if (!Array.isArray(parsed.issues) || parsed.issues.length !== expected.issues.length) return false;
      for (let index = 0; index < expected.issues.length; index += 1) {
        const actual = parsed.issues[index];
        const wanted = expected.issues[index];
        if (!isPlainObject(actual)) return false;
        if (actual.line !== wanted.line || actual.kind !== wanted.kind) return false;
        if (actual.terminated !== wanted.terminated || actual.rawBase64 !== wanted.rawBase64) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 把异常行的原文写到 `<chatlog>.broken-<sig>.json`（确定性 hash 去重、绝不覆盖已有文件）。
   * 文件名 hash 由坏行的行号、类型、终止状态与原文 base64 决定：同样的坏行总得到同一个文件名。
   */
  _ensureChatLogQuarantine(file, issues) {
    const expectedIssues = issues.map((issue) => ({
      line: issue.line,
      kind: issue.kind,
      terminated: issue.terminated,
      bytes: issue.bytes,
      rawBase64: issue.rawBase64,
      ...(issue.reason ? { reason: issue.reason } : {}),
    }));
    const digest = chatLogIssueDigest(issues);
    const short = digest.slice(0, 16);
    const candidates = [
      `${file}.broken-${short}.json`,
      `${file}.broken-${digest.slice(0, 32)}.json`,
      `${file}.broken-${digest}.json`,
    ];
    for (let index = 2; index <= 20; index += 1) candidates.push(`${file}.broken-${short}-${index}.json`);
    const payload = {
      version: 1,
      kind: 'chatlog-quarantine',
      note: '原始 .jsonl 未被修改；这里保存无法解析的原始行，rawBase64 为原始行文本（不含行尾换行符）。',
      source: path.basename(file),
      signature: short,
      generatedAt: nowIso(),
      issues: expectedIssues,
    };
    for (const target of candidates) {
      if (fs.existsSync(target)) {
        if (this._chatLogSidecarMatches(target, { signature: short, issues: expectedIssues })) {
          return { ok: true, file: target, basename: path.basename(target), signature: short, created: false };
        }
        continue;
      }
      try {
        writeFileNoClobber(target, JSON.stringify(payload, null, 2));
      } catch (error) {
        if (error?.code === 'EEXIST') continue;
        return { ok: false, signature: short, error: String(error?.code ?? error?.name ?? 'EWRITE') };
      }
      if (this._chatLogSidecarMatches(target, { signature: short, issues: expectedIssues })) {
        return { ok: true, file: target, basename: path.basename(target), signature: short, created: true };
      }
      try {
        fs.unlinkSync(target);
      } catch {
        /* ignore */
      }
      return { ok: false, signature: short, error: 'EVERIFY' };
    }
    return { ok: false, signature: short, error: 'ENOCANDIDATE' };
  }

  _noteChatLogDamage(file, analyzed, quarantine) {
    const relative = this._relativeChatPath(file);
    const signature = quarantine?.signature ?? chatLogIssueDigest(analyzed.issues).slice(0, 16);
    const lineList = analyzed.issues.map((issue) => issue.line).join('、');
    const sidecarName = quarantine?.basename ?? '';
    const ok = quarantine?.ok === true;
    const attempted = Boolean(quarantine);
    this.report.chatLogs[relative] = {
      file: relative,
      basename: path.basename(file),
      detectedAt: nowIso(),
      issues: analyzed.issues.map((issue) => ({
        line: issue.line,
        kind: issue.kind,
        terminated: issue.terminated,
        bytes: issue.bytes,
      })),
      issueCount: analyzed.issues.length,
      tailIncomplete: analyzed.tailIncomplete,
      corruptRecords: analyzed.corruptRecords,
      validCount: analyzed.rows.length,
      nonBlank: analyzed.nonBlank,
      signature,
      sidecar: sidecarName || null,
      sidecarOk: ok,
      sidecarCreated: quarantine?.created === true,
    };
    this._trimChatLogReport();
    const message = ok
      ? `聊天记录 ${relative} 有 ${analyzed.issues.length} 条异常行（第 ${lineList} 行）；原 .jsonl 未修改，原文已隔离到 ${quarantine.basename}${quarantine.created ? '（新建）' : '（已存在）'}`
      : attempted
        ? `聊天记录 ${relative} 有 ${analyzed.issues.length} 条异常行（第 ${lineList} 行）；隔离报告写入失败（${quarantine?.error ?? '未知原因'}），原 .jsonl 未修改`
        : `聊天记录 ${relative} 有 ${analyzed.issues.length} 条异常行（第 ${lineList} 行）；未写隔离报告，原 .jsonl 未修改`;
    const seenKey = `${relative}|${signature}|${sidecarName}|${ok ? '1' : '0'}`;
    const previous = this._chatLogSeen.get(relative);
    if (previous !== seenKey || quarantine?.created === true) {
      this._chatLogSeen.set(relative, seenKey);
      this._emitDiagnostic('warn', message);
      this._reportEvent('warn', message);
      this._writeReport();
    }
  }

  /**
   * 检查一份聊天转写：有效行照常返回；异常行保留原文（base64）与行号，并写旁路隔离报告。
   * 绝不修改原 .jsonl，也绝不抛异常（读失败时 ok:false、rows:[]）。
   * `tail-incomplete` = 最后一个非空行没有换行且解析失败；其余为 `corrupt-record`。
   */
  inspectChatLog(chatKey, { quarantine = true } = {}) {
    const file = this.chatLogFile(chatKey);
    const base = {
      ok: true,
      file,
      basename: path.basename(file),
      exists: false,
      bytes: 0,
      lines: 0,
      nonBlank: 0,
      validCount: 0,
      issueCount: 0,
      tailIncomplete: 0,
      corruptRecords: 0,
      rows: [],
      issues: [],
      signature: '',
      quarantine: null,
    };
    try {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return base;
        const info = { code: String(error?.code ?? ''), name: String(error?.name ?? 'Error') };
        this._noteChatLogReadError(file, info);
        return { ...base, ok: false, error: info };
      }
      const records = splitChatLogLines(text);
      const analyzed = analyzeChatLogRecords(records);
      const result = {
        ...base,
        exists: true,
        bytes: Buffer.byteLength(text, 'utf8'),
        lines: records.length,
        nonBlank: analyzed.nonBlank,
        validCount: analyzed.rows.length,
        issueCount: analyzed.issues.length,
        tailIncomplete: analyzed.tailIncomplete,
        corruptRecords: analyzed.corruptRecords,
        rows: analyzed.rows,
        issues: analyzed.issues,
        signature: analyzed.issues.length > 0 ? chatLogIssueDigest(analyzed.issues).slice(0, 16) : '',
      };
      if (analyzed.issues.length === 0) return result;
      let quarantineResult = null;
      try {
        if (quarantine) quarantineResult = this._ensureChatLogQuarantine(file, analyzed.issues);
        this._noteChatLogDamage(file, analyzed, quarantineResult);
      } catch (error) {
        quarantineResult = quarantineResult ?? {
          ok: false,
          signature: chatLogIssueDigest(analyzed.issues).slice(0, 16),
          error: String(error?.code ?? error?.name ?? 'EUNKNOWN'),
        };
        try {
          this._noteChatLogDamage(file, analyzed, quarantineResult);
        } catch {
          /* 诊断失败不影响有效行返回 */
        }
      }
      if (quarantineResult) {
        result.quarantine = quarantineResult;
        if (quarantineResult.signature) result.signature = quarantineResult.signature;
      }
      return result;
    } catch (error) {
      const info = { code: String(error?.code ?? ''), name: String(error?.name ?? 'Error') };
      this._noteChatLogReadError(file, info);
      return { ...base, ok: false, error: info };
    }
  }

  /** 读整份转写（按需，文件不大；调用方自己按 episode 过滤）。坏行不再静默丢弃：会走诊断/隔离。 */
  readChatLog(chatKey) {
    try {
      const result = this.inspectChatLog(chatKey);
      return Array.isArray(result?.rows) ? result.rows : [];
    } catch (error) {
      this.log('warn', `读聊天记录失败：${String(error?.code ?? error?.name ?? '未知错误')}`);
      return [];
    }
  }

  /**
   * 列出轮次目录（给模型看，省 token）。
   *
   * 默认取最近 last 轮；另外支持两种翻法，否则历史一长，模型就再也看不到最早的对话：
   * - `before: 61` → 第 61 轮之前的**最近** N 轮（一页一页往回翻）
   * - `from` / `to` → 从区间开头**往后**取 N 轮（`from: 1` 就是从最初看起，`from: 61` 是接着往后看）
   */
  episodeList(chatKey, { last = 10, before, from, to } = {}) {
    const index = this.readEpisodeIndex(chatKey);
    const numbers = Object.keys(index).map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    const lo = Number(from);
    const hi = Number(to);
    const cut = Number(before);
    const size = Number(last) > 0 ? Number(last) : numbers.length;
    let picked;
    if (Number.isFinite(lo) || Number.isFinite(hi)) {
      const range = numbers.filter((n) => (!Number.isFinite(lo) || n >= lo) && (!Number.isFinite(hi) || n <= hi));
      picked = range.slice(0, size);
    } else if (Number.isFinite(cut)) {
      picked = numbers.filter((n) => n < cut).slice(-size);
    } else {
      picked = numbers.slice(-size);
    }
    return picked.map((n) => ({ episode: n, ...index[String(n)] }));
  }

  /** 关键词检索旧对话（人名、话题、承诺都能命中）。 */
  searchChatLog(chatKey, { query = '', limit = 8 } = {}) {
    const terms = String(query || '')
      .toLowerCase()
      .split(/[\s,，、]+/)
      .filter(Boolean);
    const all = this.readChatLog(chatKey);
    const hits = [];
    for (let i = all.length - 1; i >= 0 && hits.length < limit; i -= 1) {
      const row = all[i];
      const haystack = `${row.name ?? ''} ${row.text ?? ''} ${formatQuote(row.quote)}`.toLowerCase();
      if (terms.length === 0 || terms.some((term) => haystack.includes(term))) hits.push(row);
    }
    return hits.reverse();
  }

  /** 取某几轮的完整原文。 */
  episodeText(chatKey, { from, to } = {}) {
    const lo = Number(from);
    const hi = Number(to ?? from);
    if (!Number.isFinite(lo)) return [];
    const all = this.readChatLog(chatKey);
    return all.filter((row) => Number(row.episode) >= lo && Number(row.episode) <= (Number.isFinite(hi) ? hi : lo));
  }
}
