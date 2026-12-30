/**
 * Autonomous group-chat engine.
 *
 * Receives normalized OneBot messages, keeps a bounded per-chat transcript, and
 * decides — on its own — whether to speak. Replies are generated through the
 * Host `llm` service so the bot reuses the model route the user already
 * configured in DeepSeek Harness (no second API key needed).
 */
import { clamp, formatBytes, formatClock, normalizeReply, parseMessageList, plainChatText, randomBetween, sleep, truncate } from './util.js';
import { quietState } from './quiet.js';
import { peakState } from './billing.js';
import { dueRunKey, nextRunAt } from './tasks.js';
import { searchWeb } from './search.js';
import { MAX_REQUEST_BYTES } from './store.js';
import { PIC_WINDOW_MS, listPicCandidates, pickOriginal } from './origpic.js';
import { accountFilesDir } from './account.js';
import { syncStickerLibrary } from './sticker-sync.js';
import { PROJECT_NAME } from './identity.js';
import { normalizeQuote, quoteIsSelf, withQuote } from './quote.js';

const HISTORY_CAP = 80;

/** 搜索词最长就这么多字，太长的任务原文不适合直接当查询。 */
function clipQuery(text, limit = 60) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length <= limit ? value : value.slice(0, limit);
}

/**
 * 对方这句话是不是在「收尾」（晚安、睡觉、拜拜、下线、不聊了…）。
 * 命中就允许 qq_sleep 免掉 5 分钟观察。
 */
export function saysGoodnight(text) {
  const body = String(text ?? '').trim();
  if (!body || body.length > 40) return '';
  const rules = [
    /晚安/u,
    /睡觉了|睡去了|去睡了|我先睡|要睡了|该睡了|困了先睡/u,
    /拜拜|bye-bye|bye\b/iu,
    /不聊了|先不聊了|回头再聊|下次再聊|改天聊/u,
    /下了|下线了|先撤了|溜了溜了/u,
  ];
  for (const rule of rules) {
    const hit = body.match(rule);
    if (hit) return hit[0];
  }
  return '';
}

export function isSpectatorNote(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  // 模型常把「自我说明」写成一句带括号的旁白：（这次没有需要接的话，我就先不发了）。
  // 先把最外层括号/引号剥掉再判断，避免因为它「看着像句话」就发进群里。
  const body = raw
    .replace(/^[\s"'“”‘’（(【\[「]+/u, '')
    .replace(/[\s"'“”‘’）)】\]」]+$/u, '')
    .trim();
  if (!body) return false;
  if (body.length > 80) return false;
  if (/^(skip|不发言|不说话|观望|潜水|不接话|不发)$/i.test(body)) return true;
  const roundish = /(这轮|这一轮|本轮|这波|这次|这条|上面|他们|他俩|她们|她们俩|刚才)/.test(body);
  const spectator = /(插不上|插不进去|不掺和|不出声|不发言|不说话|不插嘴|不跟着|继续听|继续看|在旁边听|在旁边看|听着就行|不接话|先不发|没必要接|不用接|没有需要接)/.test(body);
  const decision = /(我|咱|这边)?(就|也|还是)?(先)?(不|别)(发|说|接|回|吭声|出声|插话|参与)/.test(body);
  // 有「这轮/他们」这类指代 + 旁观或决定不说话的措辞 → 旁白。
  if ((roundish && spectator) || (roundish && decision)) return true;
  // 整句都被括号包起来、又在说「不发/不说」的，一律当旁白。
  if (/^[（(【\[「].*[）)】\]」]$/u.test(raw) && decision) return true;
  // 「我还是先不发了」这类第一人称的收声说明，本身也是在描述「我不说话」，
  // 真发言很少长这样；带问号/感叹号的（如「我不发了！」）留给正常回复。
  if (/(我|咱)(就|也|还是)?(先)?(不|别)(发了|说了|吭声|出声|接话|回)/u.test(body) && !/[？?！!]/u.test(body)) return true;
  return false;
}

/**
 * 把 `qq_say` 的 messages 参数摊平成「真正要发出去的一条条文本」。
 *
 * 触发过的线上问题：模型偶发把数组参数写成 JSON 字符串
 * （`"[\"示例一\"]"`），或把整句包在 `[...]` 里。`sayInTurn()` 过去只做
 * trim 与旁白过滤，方括号和引号就被原样发进群了（2026-11-26 / 11-29 / 11-30 均有记录）。
 * `normalizeReply()` 本来就是干这个的，但只有定时任务的拆条播报走那条路。
 *
 * 只还原「整段像 JSON」的文本；「他说[原话]是这样」这类正常方括号内容原样保留。
 * 普通字符串里的换行要留给 QQ 发送链处理（不能压成空格）；每条横向空白仍在行内归一。
 */
function sayMessageParts(value) {
  if (typeof value === 'string') {
    const text = value.replace(/\r\n?/g, '\n').trim();
    if (!text) return [];
    const normalized = normalizeReply(text);
    const tidy = (line) => line.replace(/[^\S\n]+/g, ' ').trim();
    if (normalized === text) {
      const kept = text.split('\n').map(tidy).join('\n').trim();
      return kept ? [kept] : [];
    }
    return normalized.split('\n').map(tidy).filter(Boolean);
  }
  if (Array.isArray(value)) return value.flatMap(sayMessageParts);
  if (value && typeof value === 'object') {
    for (const key of ['text', 'content', 'message', 'messages']) {
      if (value[key] !== undefined) return sayMessageParts(value[key]);
    }
  }
  return [];
}

/**
 * 从模型的回答里取出摘要：优先当 JSON 解析（`{"summary": "…"}`），
 * 拿不到就退回整段文本（模型偶尔直接给一句话）。
 */
export function extractSummaryJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const fenced = raw.replace(/^```(?:json)?\s*/iu, '').replace(/```$/u, '').trim();
  const attempt = (candidate) => {
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed === 'string') return parsed;
      if (parsed && typeof parsed === 'object') {
        for (const key of ['summary', '摘要', 'text', 'content']) {
          if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key];
        }
      }
    } catch {
      /* 不是 JSON，接着试下一种 */
    }
    return '';
  };
  const direct = attempt(fenced);
  if (direct) return direct;
  const braced = fenced.match(/\{[\s\S]*\}/u);
  if (braced) {
    const nested = attempt(braced[0]);
    if (nested) return nested;
  }
  // 既不是 JSON 也不带花括号：整段当摘要，但去掉明显是客套的前后缀。
  return fenced.replace(/^(摘要|总结)[:：]\s*/u, '').trim();
}

export class ChatEngine {
  constructor({ store, getLlm, getDefaultSelection, getAttachments, getWeb, getSessionChat, getAccount, log }) {
    this.store = store;
    this.getLlm = getLlm;
    this.getDefaultSelection = getDefaultSelection;
    this.getAttachments = getAttachments;
    this.getWeb = getWeb;
    this.getSessionChat = getSessionChat;
    this.getAccount = getAccount ?? (() => ({}));
    this.log = log;
    this.client = null;
    this.chats = new Map();
    this.replyTimes = [];
    this.busy = new Set();
    this.proactiveTimer = null;
    this.searchBrokenUntil = 0;
    this.stopped = false;
    // 账号切换时，旧 QQ 连接上的异步结果不得落到新账号的 store/会话里。
    // epoch 只在真正 reset 时递增；switching 用于在排空旧回合的窗口期挡住新的入站和自动任务。
    this.channelEpoch = 0;
    this.switching = false;
    this._inflightInbound = 0;
    // 参与模型：每个会话的「观望停顿」定时器与待处理消息。
    this.burstTimers = new Map();
    this.pendingMsg = new Map();
    // 一轮还没结束时到的消息进收件箱，等 qq_wait_for_messages 取走。
    this.inbox = new Map();
    this.waiters = new Map();
    // 收尾后异步补摘要的定时器。账号切换时先取消它们；已经跑起来的摘要用 accountContext 校验。
    this.summaryTimers = new Set();
    // 长回合：一个 turn 里可以听—说—听很多次，状态挂在这里（不在 store 里，重载即弃）。
    this.live = new Map();
  }

  /**
   * 账号切换后丢掉所有内存态：会话阶段、观望定时器、收件箱、已说条数、冷却记录都属于上一个
   * QQ 号，混到新账号上会串味（甚至把上一个号的「沉睡中」带到新号）。
   */
  resetRuntime() {
    this.channelEpoch = (Number(this.channelEpoch) || 0) + 1;
    this.switching = false;
    this._inflightInbound = 0;
    for (const handle of this.burstTimers.values()) {
      try {
        clearTimeout(handle);
      } catch {
        /* ignore */
      }
    }
    this.burstTimers.clear();
    this.pendingMsg.clear();
    this.inbox.clear();
    this.live.clear();
    for (const set of this.waiters.values()) for (const poke of [...set]) poke();
    this.waiters.clear();
    const droppedSummaries = this.summaryTimers?.size ?? 0;
    if (this.summaryTimers instanceof Set) {
      for (const handle of this.summaryTimers) {
        try {
          clearTimeout(handle);
        } catch {
          /* ignore */
        }
      }
      this.summaryTimers.clear();
    }
    if (droppedSummaries > 0) {
      this.log?.('warn', `账号已切换，丢弃旧账号的 ${droppedSummaries} 个待执行轮次摘要（未写入新账号）`);
    }
    this.busy.clear();
    this.chats.clear();
    this.activeTurn = null;
    this.currentChatKey = '';
    this.identifyChain = null;
    this.replyTimes.length = 0;
    this.imageNotes?.clear();
    this.blockedSlots?.clear();
    this.conflictNoticed?.clear();
    this.lastStaleCheck = 0;
    this.turnStickerSent = false;
    return true;
  }

  /** 账号切换闸门：先停止接受新消息/自动任务，让正在跑的回合经 qq_sleep 退场。 */
  beginAccountSwitch(reason = '账号切换') {
    if (this.switching) return false;
    this.switching = true;
    this.switchReason = String(reason || '账号切换');
    this.requestExit(this.switchReason);
    return true;
  }

  /** 排空失败时恢复原通道；epoch 未变，旧回合仍可继续。 */
  abortAccountSwitch() {
    if (!this.switching) return false;
    this.switching = false;
    this.switchReason = '';
    return true;
  }

  get config() {
    return this.store.config;
  }

  attachClient(client) {
    this.client = client;
  }

  /**
   * 异步工作开始时的账号快照。账号切换完成时 store.dir 与 channelEpoch 都会变化；用它可以在
   * 任何 await 之后判断“这份结果是否还属于当前账号”，过期结果一律丢弃而不是写进新账号目录。
   */
  accountContext() {
    return { dir: String(this.store?.dir ?? ''), epoch: Number(this.channelEpoch) || 0 };
  }

  accountContextValid(context) {
    return Boolean(context)
      && String(this.store?.dir ?? '') === String(context.dir ?? '')
      && (Number(this.channelEpoch) || 0) === (Number(context.epoch) || 0);
  }

  /** Current account context is still the one the operation started under (also false while switching). */
  accountStillCurrent(context) {
    return !this.switching && this.accountContextValid(context);
  }

  /** Safety breadcrumb for delayed work that crossed an account switch. */
  noteAccountDiscard(what) {
    this.log?.('warn', `账号已切换，丢弃旧账号的${what}（未写入新账号）`);
  }

  chatState(chatKey) {
    let state = this.chats.get(chatKey);
    if (!state) {
      state = {
        messages: [],
        lastMessageAt: 0,
        lastReplyAt: 0,
        title: '',
        // 参与模型状态：sleep / observe / engage
        phase: 'sleep',
        rounds: 0,
        engageUntil: 0,
        noAction: 0,
        wakeTimes: [],
        sleepUntil: 0,
        lastWakeReason: '',
        // 轮次（episode）：一次「唤醒 → 说到静默」= 一轮，用于 10 轮上下文窗口。
        episode: 0,
        episodeAt: 0,
        episodeReplies: 0,
        episodeSpeakers: [],
        // 收件箱序号与已读游标：qq_wait_for_messages 靠它们报 readThroughSeq / unreadCount，
        // 退场时把游标写进去，下次就不会被同一批消息重复唤醒。
        seq: 0,
        readThrough: 0,
        // 对话对象：最近一次「我在跟谁说话」以及我最后开口的时间。
        // 对方紧接着回话时用它判断「这是在跟我聊天」，而不是靠关键词/概率。
        lastPeer: '',
        lastSelfAt: 0,
        // 「安静关键词」命中后的冷却截止时间：在这之前 decide() 一律不唤醒，
        // 免得被人叫闭嘴之后还一条条往外冒话。
        mutedUntil: 0,
      };
      this.chats.set(chatKey, state);
    }
    return state;
  }

  /** 唤醒频率上限的滑动窗口：每 minutes 分钟最多 limit 次。 */
  wakeLimit(talk = this.config?.talk ?? {}) {
    const minutes = Math.max(1, Math.round(Number(talk.wakeWindowMinutes) || 1));
    const limit = Math.max(1, Math.round(Number(talk.maxWakePerWindow) || 1));
    return { minutes, limit, ms: minutes * 60_000 };
  }

  /** 只读查看当前窗口内还占着多少唤醒名额（decide / maybeProactive / queueWave 共用）。 */
  wakeLimitState(chat, now = Date.now(), talk = this.config?.talk ?? {}) {
    const { minutes, limit, ms } = this.wakeLimit(talk);
    const recent = (chat?.wakeTimes ?? []).filter((ts) => Number.isFinite(Number(ts)) && now - Number(ts) < ms);
    return { minutes, limit, used: recent.length, blocked: recent.length >= limit };
  }

  /** 记一次通过频率上限的唤醒，并顺手丢掉滑窗外的旧记录。 */
  noteWake(chat, now = Date.now(), talk = this.config?.talk ?? {}) {
    const { ms } = this.wakeLimit(talk);
    chat.wakeTimes = [...(chat.wakeTimes ?? []).filter((ts) => Number.isFinite(Number(ts)) && now - Number(ts) < ms), now];
  }

  /* ------------------------------ decisions ------------------------------ */

  inQuietHours(now = new Date()) {
    return this.quietState(now).quiet;
  }

  quietState(now = new Date()) {
    try {
      return quietState(now, this.config.quiet);
    } catch {
      return { quiet: false, reason: '静默规则解析失败' };
    }
  }

  billingState(now = new Date()) {
    try {
      const peak = peakState(now, this.config.quiet.peak, this.config.holidays?.custom ?? []);
      return { ...peak, onlyOffPeak: this.config.quiet.peak.enabled };
    } catch {
      return { peak: false, offPeak: true, reason: '计费时段解析失败', onlyOffPeak: false, nextChangeAt: 0, nextPhase: '' };
    }
  }

  /** True when the "off-peak only" mode should hold replies back. */
  blockedByBilling(now = new Date()) {
    const billing = this.billingState(now);
    if (!billing.onlyOffPeak || !billing.peak) return false;
    return true;
  }

  accessAllowed(msg) {
    const access = this.config.access;
    const chatName = msg.target || msg.groupId || msg.userId;
    if (access.denySenders.includes(msg.nickname)) return { ok: false, reason: `发言人「${msg.nickname}」在黑名单中` };
    if (access.allowAll) return { ok: true, reason: '放行全部会话' };
    if (access.allowChats.length === 0) return { ok: false, reason: '未配置允许的会话' };
    if (!access.allowChats.includes(chatName)) return { ok: false, reason: `会话「${chatName}」不在白名单` };
    return { ok: true, reason: '会话白名单命中' };
  }

  rateLimited() {
    const cfg = this.config.auto;
    const now = Date.now();
    this.replyTimes = this.replyTimes.filter((t) => now - t < 3_600_000);
    const lastMinute = this.replyTimes.filter((t) => now - t < 60_000).length;
    if (lastMinute >= cfg.maxRepliesPerMinute) return `每分钟回复数已达上限（${cfg.maxRepliesPerMinute}）`;
    if (this.replyTimes.length >= cfg.maxRepliesPerHour) return `每小时回复数已达上限（${cfg.maxRepliesPerHour}）`;
    return '';
  }

  /** Decide whether an incoming message deserves an answer. */
  /** True when this message comes from the chat configured as the test window. */
  isTestChat(msg) {
    const test = String(this.config.qqnt?.testChat ?? '').trim();
    if (!test) return false;
    const name = String(msg?.target ?? msg?.groupId ?? msg?.userId ?? '').trim();
    return Boolean(name) && name === test;
  }

  /**
   * 参与闸门：只判断「这条消息要不要唤醒我」，不判断「现在回不回」。
   * 回不回是后面攒完停顿（scheduleWave → engage）再让模型决定的事，这样一串消息只合成一次判断，
   * 而不是每条消息各掷一次骰子。
   */
  decide(msg, { state } = {}) {
    const cfg = this.config.talk;
    const now = Date.now();
    const chat = state ?? this.chatState(msg.chatKey);

    if (!this.config.enabled) return { reply: false, reason: '机器人已停用' };
    const access = this.accessAllowed(msg);
    if (!access.ok) return { reply: false, reason: access.reason };
    // 被叫安静了：这一时间段内谁来都不回，连测试窗口也不例外（否则等于没安静）。
    if (chat.mutedUntil && now < chat.mutedUntil) {
      const left = Math.max(1, Math.ceil((chat.mutedUntil - now) / 60000));
      return { reply: false, muted: true, reason: `被叫安静了，还有 ${left} 分钟` };
    }
    const quiet = this.quietState();
    if (quiet.quiet) return { reply: false, reason: `静默中：${quiet.reason}` };
    if (this.config.quiet.peak.enabled) {
      const billing = this.billingState();
      if (billing.peak) return { reply: false, reason: `高峰时段不发言（${billing.reason}），等闲时再聊` };
    }
    const text = String(msg.text ?? '');
    // 被引用也是被叫到：引用的是机器人自己发出的消息时，按「被 @ 或引用」处理。
    // 开关沿用 talk.atMention（设置页文案已经是「被 @ 或引用时叫醒」）。
    const quotedSelf = Boolean(cfg.atMention && quoteIsSelf(msg.quote, { selfName: this.config.persona?.name ?? '' }));
    if (!text && !quotedSelf) return { reply: false, reason: '消息没有文本内容' };

    // The test window is where the human talks to the bot directly: answer everything there
    // instead of waiting for keywords, cooldowns or luck. Real chats keep the full rules.
    if (this.isTestChat(msg)) {
      // Skip the random skip-probability in the test window: a test message that is ignored
      // looks exactly like a broken transport.
      return { reply: true, reason: '测试窗口，直接回复', direct: true, test: true };
    }

    // 已经在同一轮对话里：直接续上，不再走唤醒判定。
    if (chat.phase === 'engage' && now < chat.engageUntil) {
      return { reply: true, reason: '接上一轮（会话里继续）', direct: false, engaged: true };
    }

    // 这一轮还开着（正在攒停顿/等模型回话），对方又补了一句：把话说完整再判断，
    // 既不该另起一轮，更不该报「观望中：这句不接」——那等于当场把对方晾着。
    // 只认「同一个人、而且是刚刚那句」的补充：旁人的话、以及卡了很久的旧等待都照常走规则。
    const pending = this.pendingMsg.get(msg.chatKey);
    const pendingFresh = pending && now - Number(pending.receivedAt ?? 0) <= Math.max(cfg.observeMs, 5000);
    if (chat.phase === 'observe' && pendingFresh && String(pending.nickname ?? '') === String(msg.nickname ?? '')) {
      return { reply: true, reason: '同一轮里又补了一句，等说完一起回', direct: false, absorb: true };
    }

    // 刚才跟我对话的人紧接着说话：这就是同一个对话，按续接处理，不掷骰子。
    // 只有「跟我说话的人」+「我最近开过口」两个条件同时成立才算，群里旁人插话仍然走原来的规则。
    const lastPeer = String(chat.lastPeer ?? '');
    const sinceSelf = chat.lastSelfAt ? now - chat.lastSelfAt : Number.POSITIVE_INFINITY;
    if (lastPeer && msg.nickname === lastPeer && sinceSelf <= cfg.engageWindowMs) {
      const seconds = Math.max(1, Math.round(sinceSelf / 1000));
      return { reply: true, reason: `「${lastPeer}」接着你刚才的话说（${seconds}s 前回过）`, direct: false, engaged: true };
    }

    const lower = text.toLowerCase();
    // 关键词只有一套：设置页「唤醒关键词」（talk.keywords）。
    const keyword = (cfg.keywords ?? []).find((word) => word && lower.includes(String(word).toLowerCase()));
    const nameMention = cfg.nameMention && this.config.persona.name && text.includes(this.config.persona.name);
    const atSelf = cfg.atMention && msg.atSelf;
    const question = cfg.question && /[?？]|吗|怎么|为什么|咋|啥|多少|哪|能不能|要不要/.test(text);
    const direct = Boolean(atSelf || quotedSelf || keyword || nameMention);

    // 机制一：被叫到必唤醒（静默时段除外，上面已经拦掉）。
    if (direct) {
      const reason = atSelf
        ? '被 @ 了'
        : quotedSelf
          ? '对方引用了你的消息（回复对象是你）'
          : keyword
          ? `命中关键词「${keyword}」`
          : `被叫到名字「${this.config.persona.name}」`;
      return { reply: true, reason, direct: true };
    }

    // 私聊没有「不关我事」的余地，默认醒着。
    if (msg.chatType === 'private') return { reply: true, reason: '私聊消息', direct: false };

    // 沉睡冷却：只有被直接叫到才醒（上面已返回）。
    if (chat.phase === 'sleep' && chat.sleepUntil && now < chat.sleepUntil) {
      return { reply: false, soft: true, reason: `沉睡中（还有 ${Math.ceil((chat.sleepUntil - now) / 60000)} 分钟）` };
    }

    // 唤醒频率上限，防刷屏。
    const wake = this.wakeLimitState(chat, now, cfg);
    if (wake.blocked) return { reply: false, reason: `唤醒太频繁（每 ${wake.minutes} 分钟最多 ${wake.limit} 次）` };

    if (question) return { reply: true, reason: '群里有人提问', direct: false };
    if (Math.random() < cfg.wakeProbability) {
      return { reply: true, reason: `普通消息随机唤醒（${(cfg.wakeProbability * 100).toFixed(0)}%）`, direct: false };
    }
    return { reply: false, soft: true, reason: chat.phase === 'sleep' ? '沉睡中：没被叫到' : '观望中：这句不接' };
  }

  /* -------------------------------- prompt -------------------------------- */

  /** Names we can recognise when a quoted original mentions someone. */
  knownMentionNames(chatKey = '') {
    const names = new Set();
    const add = (value) => {
      const name = String(value ?? '').trim().replace(/^@+/, '');
      if (name) names.add(name);
    };
    add(this.config?.persona?.name);
    const chat = chatKey ? this.chatState(chatKey) : null;
    for (const item of chat?.messages ?? []) {
      if (!item.fromSelf) add(item.nickname);
    }
    try {
      for (const person of this.store?.peopleList?.() ?? []) {
        add(person.name);
        add(person.nickname);
        for (const alias of person.aliases ?? []) add(alias);
      }
    } catch {
      /* 名字表只是帮助切分 @对象；不可用时仍有通用 fallback */
    }
    return [...names];
  }

  /** Presentation options shared by every place a quoted original is rendered. */
  quoteOptions(chatKey, extra = {}) {
    const key = String(chatKey ?? '');
    const chat = key ? this.chatState(key) : null;
    return {
      selfName: this.config?.persona?.name ?? '',
      chatType: key.startsWith('g:') ? 'group' : (key.startsWith('p:') ? 'private' : ''),
      chatLabel: chat?.title || key.replace(/^[gp]:/, ''),
      knownNames: this.knownMentionNames(key),
      ...extra,
    };
  }

  transcript(chat, msg, { limit, maxChars }) {
    const messages = chat.messages.slice(-limit);
    const quoteOptions = this.quoteOptions(msg.chatKey);
    const lines = messages.map((item) => {
      const who = item.fromSelf ? `我（${this.config.persona.name}）` : `${item.nickname}(${item.userId})`;
      const text = truncate(item.text, 300);
      return `[${formatClock(new Date(item.receivedAt))}] ${who}: ${withQuote(text, item.quote, {
        ...quoteOptions,
        replyKind: item.kind ?? 'text',
        replySpeaker: item.fromSelf ? (this.config?.persona?.name ?? '') : (item.nickname ?? ''),
        replySelf: Boolean(item.fromSelf),
      })}`;
    });
    const text = lines.join('\n');
    if (text.length <= maxChars) return text;
    return `…（更早的消息已省略）\n${text.slice(text.length - maxChars)}`;
  }

  buildSystemPrompt(msg) {
    const cfg = this.config;
    const name = msg.target || (msg.chatType === 'group' ? `群 ${msg.groupId}` : msg.nickname);
    const where =
      msg.chatType === 'group'
        ? `你现在在 QQ 群「${name}」里，正在和群里的人聊天。`
        : `你正在和 QQ 好友「${name}」私聊。`;
    return [
      cfg.persona.prompt,
      '',
      `你的昵称是「${cfg.persona.name}」。${where}`,
      `当前时间：${new Date().toLocaleString('zh-CN', { hour12: false })}。`,
      `要求：只输出要发到 QQ 里的聊天内容；默认只发一条，一句话能说清就别拆；不要用 Markdown；不要加引号或“回复：”之类的前缀。`,
    ].join('\n');
  }

  buildUserPrompt(chat, msg, extraInstruction) {
    const cfg = this.config.auto;
    const transcript = this.transcript(chat, msg, { limit: cfg.contextWindow, maxChars: cfg.transcriptMaxChars });
    const instruction = extraInstruction ?? '请像真人一样自然回一句，符合你的性格和上下文。';
    return `${transcript}\n\n${instruction}`;
  }

  resolveModel() {
    const configured = this.config?.model ?? {};
    let provider = configured.provider;
    let model = configured.model;
    let reasoningEffort = configured.reasoningEffort || undefined;
    if (!provider || !model) {
      try {
        const selection = this.getDefaultSelection?.();
        if (selection?.provider && selection?.model) {
          provider = provider || selection.provider;
          model = model || selection.model;
          reasoningEffort = reasoningEffort ?? selection.reasoningEffort;
        }
      } catch {
        /* keep configured values */
      }
    }
    return { provider, model, reasoningEffort };
  }

  /* ------------------------------- pictures ------------------------------- */

  /** Whether the resolved route accepts image input (cached for a minute). */
  async visionSupported() {
    const now = Date.now();
    if (this.visionCache && now - this.visionCache.at < 60_000) return this.visionCache.supported;
    let supported = false;
    try {
      const llm = this.getLlm?.();
      const { provider, model } = this.resolveModel();
      if (llm?.resolveModelInfo && provider && model) {
        const info = await llm.resolveModelInfo(provider, model);
        supported = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image');
      }
    } catch (error) {
      this.log('debug', `查询模型能力失败：${error?.message ?? error}`);
    }
    this.visionCache = { at: now, supported };
    return supported;
  }

  /** Crops the picture bubble of this message and stores it as an attachment for the model. */
  async collectImages(msg) {
    if (!this.config.auto.readImages) return [];
    if (msg.kind !== 'image') return [];
    // The crop belongs to THIS chat's message. Carry the chat/kind so the driver can refuse when
    // the open chat changed while the image was being laid out (audit A20).
    const bound = this.chatIdentityFromKey(msg.chatKey);
    const shotTarget = bound?.target || String(msg.target ?? '');
    const shotKind = bound?.chatType || String(msg.chatType ?? '');
    // The rect that rides along with the poll belongs to the row as it was laid out at that
    // moment; a picture that just arrived can still have none. Ask the driver for that row's
    // rect and wait for the image to decode, so the crop is always of THIS picture.
    let rect = msg.rect && Number(msg.rect.w) > 0 && Number(msg.rect.h) > 0 ? msg.rect : null;
    if (!rect && typeof this.client?.locateImage === 'function') {
      try {
        const found = await this.client.locateImage({ y: msg.y, waitMs: 4000, target: shotTarget, chatType: shotKind });
        rect = found?.rect ?? null;
      } catch (error) {
        this.log('debug', `定位图片失败：${error?.message ?? error}`);
      }
    }
    if (!rect) return [];
    const attachments = this.getAttachments?.();
    if (!attachments?.saveImage) {
      this.log('debug', '附件服务不可用，无法读取图片');
      return [];
    }
    if (!this.client?.captureImage) return [];
    if (!(await this.visionSupported())) {
      if (!this.visionWarned) {
        this.visionWarned = true;
        this.log('warn', '当前模型不支持图片输入，图片只记录成「[图片]」');
      }
      return [];
    }
    try {
      // Passing the row position lets the driver re-locate this exact picture before cropping
      // instead of trusting coordinates measured earlier (audit A20).
      const shot = await this.client.captureImage(rect, { y: Number(msg.y) || 0, target: shotTarget, chatType: shotKind });
      if (this.config.auto.preferOriginalImage !== false) {
        const original = await this.collectOriginal(shot, msg);
        if (original) return [original];
      }
      const ref = await attachments.saveImage({
        data: shot.data,
        mediaType: 'image/png',
        name: `${PROJECT_NAME}-${String(msg.messageId || Date.now()).slice(0, 40)}.png`,
      });
      this.log('debug', `已截取图片 ${shot.width}x${shot.height}（${Math.max(1, Math.round(shot.data.length / 1024))} KB）`);
      return [ref];
    } catch (error) {
      this.log('warn', `读取图片失败：${error?.message ?? error}`);
      return [];
    }
  }

  /**
   * 气泡截图只有屏幕上那么点像素；QQ 自己缓存着原图。试着在本机缓存里认回同一张图，
   * 认不出来就用截图——宁可给模型看小图，也不能把别的图混进来。
   */
  async collectOriginal(shot, msg) {
    if (!shot?.fp || typeof this.client?.matchPic !== 'function' || typeof this.client?.originalImage !== 'function') return null;
    const account = this.getAccount?.() ?? {};
    const uin = String(account.uin ?? '').trim();
    if (!uin) {
      this.log('debug', '看图：还没识别到 QQ 账号，跳过原图匹配，用截图');
      return null;
    }
    const filesDir = String(account.filesDir ?? '').trim() || accountFilesDir(uin, { override: account.tencentFiles ?? '' });
    if (!filesDir) {
      this.log('info', `看图：没找到 QQ 号 ${uin} 的本地目录（可在设置页指定 Tencent Files 路径），用截图`);
      return null;
    }
    const at = Number(msg.receivedAt) || Date.now();
    const candidates = listPicCandidates(filesDir, { fromMs: at - PIC_WINDOW_MS, toMs: Date.now() });
    if (candidates.length === 0) {
      this.log('info', `看图：最近 10 分钟没有可匹配的原图（截图 ${shot.width}x${shot.height}），用截图`);
      return null;
    }
    const matched = await this.client.matchPic({ fp: shot.fp, paths: candidates.map((item) => item.path) });
    const pick = pickOriginal(shot, matched?.candidates ?? []);
    if (!pick.ok) {
      this.log('info', `看图：没有采用原图（${pick.reason}；候选 ${candidates.length} 张），用截图`);
      return null;
    }
    const original = await this.client.originalImage({ path: pick.best.path });
    const ref = await this.getAttachments().saveImage({
      data: original.data,
      mediaType: 'image/png',
        name: `${PROJECT_NAME}-orig-${String(msg.messageId || Date.now()).slice(0, 40)}.png`,
    });
    this.log('info', `看图：用原图 ${original.width}x${original.height}（截图 ${shot.width}x${shot.height}，距离 ${pick.best.distance}）`);
    return ref;
  }

  /**
   * 看图：把附件交给支持图片输入的模型，拿回一段「图里是什么」的客观描述。
   * 会话路径（startTurn）只投递文本，所以图片必须先在这里过一遍。
   */
  async describeImages(images = []) {
    const list = Array.isArray(images) ? images.filter(Boolean) : [];
    if (list.length === 0) return '';
    if (!(await this.visionSupported())) {
      if (!this.visionWarned) {
        this.visionWarned = true;
        this.log('warn', '当前模型不支持图片输入，图片只记录成「[图片]」');
      }
      return '';
    }
    try {
      const answer = await this.complete(
        '你是一个看图助手。只描述画面里实际存在的东西，不要寒暄、不要编造、不要评论。',
        '用一到两句话说清楚：这张图里是什么（人物/角色、动作、表情、图中的文字），以及它在聊天里大概率想表达什么。不要用列表，不要加标题。',
        { images: list },
      );
      const text = String(answer ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      this.log('debug', '看图完成：' + text.slice(0, 80));
      return text.slice(0, 400);
    } catch (error) {
      this.log('warn', '看图失败：' + (error?.message ?? error));
      return '';
    }
  }

  /**
   * Describe an inbound picture, caching per message.
   *
   * A picture can reach the model two ways: as the message that opens a turn (wake packet) or
   * as one that lands in the inbox while a turn is already running (qq_wait_for_messages).
   * Both go through here so the expensive capture+vision call happens once.
   */
  async inboundImageNote(msg) {
    const id = String(msg?.messageId ?? '').trim();
    if (id && this.imageNotes?.has(id)) return this.imageNotes.get(id);
    const images = await this.collectImages(msg);
    if (images.length === 0) return '';
    const note = await this.describeImages(images);
    if (note && id) {
      if (!this.imageNotes) this.imageNotes = new Map();
      this.imageNotes.set(id, note);
      if (this.imageNotes.size > 50) this.imageNotes.delete(this.imageNotes.keys().next().value);
    }
    return note;
  }

  /**
   * A quoted original can contain a picture even though the current message is text.
   * Capture only the quoted picture's own rect; never fall back to the current row's
   * rect or its y coordinate. Pictures sent by the model itself aren't read back.
   */
  async inboundQuoteImageNote(msg) {
    const quote = normalizeQuote(msg?.quote);
    if (!quote || quote.kind !== 'image' || !quote.rect) return '';
    if (quoteIsSelf(quote, { selfName: this.config?.persona?.name ?? '' })) return '';
    const rawId = String(msg?.messageId ?? '').trim();
    const id = rawId ? `${rawId}:quote` : '';
    if (id && this.imageNotes?.has(id)) return this.imageNotes.get(id);
    const images = await this.collectImages({
      ...msg,
      kind: 'image',
      rect: quote.rect,
      y: 0,
      messageId: id || rawId,
    });
    if (images.length === 0) return '';
    const note = await this.describeImages(images);
    if (note && id) {
      if (!this.imageNotes) this.imageNotes = new Map();
      this.imageNotes.set(id, note);
      if (this.imageNotes.size > 50) this.imageNotes.delete(this.imageNotes.keys().next().value);
    }
    return note;
  }

  async complete(system, userPrompt, context = {}) {
    const account = context.account ?? this.accountContext();
    const llm = this.getLlm?.();
    if (!llm) throw new Error('DSH 的 llm 服务不可用');
    const { provider, model, reasoningEffort } = this.resolveModel();
    if (!provider || !model) throw new Error('尚未选择模型：请在插件设置里选择提供方与模型');

    const attachments = Array.isArray(context.images) ? context.images : [];
    const content = [{ type: 'text', text: userPrompt }];
    for (const attachment of attachments) content.push({ type: 'image', attachment });

    const options = {
      provider,
      model,
      reasoningEffort,
      system,
      messages: [{ role: 'user', content }],
      temperature: clamp(this.config.model.temperature, 0, 2),
      maxTokens: this.config.model.maxTokens,
      purpose: `${PROJECT_NAME}-autochat`,
    };
    // Size of the request we hand to the provider: system prompt + messages + parameters.
    const requestBytes = Buffer.byteLength(JSON.stringify(options), 'utf8');
    const startedAt = Date.now();

    // Request-body guard: over the configured ceiling the provider would very likely
    // answer 503, so we skip the call entirely and send a bare "503" instead.
    const limitBytes = Math.round(clamp(this.config.model.maxRequestBytes ?? 0, 0, MAX_REQUEST_BYTES));
    if (limitBytes > 0 && requestBytes > limitBytes) {
      const reason = `请求体 ${formatBytes(requestBytes)} 超过阈值 ${formatBytes(limitBytes)}，已跳过模型调用`;
      this.log('warn', `${reason}，直接回复 503`);
      if (this.accountStillCurrent(account)) {
        try {
          this.store.recordUsage({
            provider,
            model,
            chatKey: context.chatKey ?? '',
            chatTitle: context.chatTitle ?? '',
            ok: false,
            requestBytes,
            responseBytes: 3,
            latencyMs: 0,
            usage: null,
            error: reason,
          });
        } catch (error) {
          this.log('warn', `记录用量失败：${error?.message ?? error}`);
        }
      } else {
        this.noteAccountDiscard('模型用量记录');
      }
      return '503';
    }

    let text = '';
    let failure = null;
    let usage = null;
    let finishKind = '';
    const stream = llm.stream(options);
    for await (const chunk of stream) {
      if (!chunk) continue;
      if (chunk.type === 'text-delta') text += chunk.text ?? '';
      else if (chunk.type === 'usage') usage = chunk.usage ?? usage;
      else if (chunk.type === 'finish') {
        const reason = chunk.reason;
        finishKind = reason?.kind ?? '';
        if (reason?.kind === 'error') failure = reason.failure?.message ?? '模型调用失败';
        else if (reason?.kind === 'aborted') failure = reason.failure?.message ?? '模型调用被中断';
        else if (reason?.kind === 'max-tokens' && !text.trim()) failure = '模型输出被 maxTokens 截断且没有内容';
      }
    }

    const latencyMs = Date.now() - startedAt;
    const call = {
      provider,
      model,
      chatKey: context.chatKey ?? '',
      chatTitle: context.chatTitle ?? '',
      ok: !failure,
      requestBytes,
      responseBytes: Buffer.byteLength(text, 'utf8'),
      latencyMs,
      usage,
      error: failure ?? '',
    };
    if (this.accountStillCurrent(account)) {
      try {
        this.store.recordUsage(call);
      } catch (error) {
        this.log('warn', `记录用量失败：${error?.message ?? error}`);
      }
    } else {
      this.noteAccountDiscard('模型用量记录');
    }
    if (this.config.debug.verbose) {
      this.log(
        'debug',
        `模型调用 ${provider}/${model} 用时 ${latencyMs}ms｜请求 ${requestBytes} 字节｜输入 ${call.usage?.inputTokens ?? '?'} / 输出 ${call.usage?.outputTokens ?? '?'} tokens｜结束 ${finishKind || '-'}`,
      );
    }

    if (failure) throw new Error(failure);
    const cleaned = plainChatText(text);
    if (!cleaned) throw new Error('模型没有返回内容');
    return cleaned;
  }

  /**
   * The single generation entry point for every feature (chat reply, 演练, 定时任务).
   *
   * Two transports behind one door:
   * - 会话模式（默认）：消息投进这个 QQ 会话对应的 DSH agent 会话，整条链路跑在会话里，
   *   这样才能用账号路由、工具和联网搜索，并且带会话记忆。
   * - 直连模式：直接调 llm.stream，只带上下文窗口，没有任何工具。图片、会话不可用、
   *   会话回合失败都会走这条兜底。
   *
   * `input` 是交给会话的用户消息文本（默认由 speaker/body 拼），`prompt` 是直连模式用的
   * 完整提示词；两个 transport 各自拿到自己需要的那份，调用方不必关心细节。
   */
  async generate({ key, system, prompt, input = '', candidates = [], images = [], chatTitle = '', speaker = '', body = '', preferDirect = false }) {
    const account = this.accountContext();
    const context = { chatKey: key, chatTitle, images, account };
    const session = this.getSessionChat ? this.getSessionChat() : null;
    if (!preferDirect && session && images.length === 0 && String(input || '').trim()) {
      let text = String(input).trim();
      const route = this.resolveModel();
      const startedAt = Date.now();
      const result = await session.ask(key, text, {
        timeoutMs: this.config.agent?.timeoutMs ?? 120000,
        provider: route.provider,
        model: route.model,
        persona: system,
        systemPrompt: this.config?.persona?.systemPrompt ?? '',
        stickerIds: candidates.map((item) => item.hash),
      });
      const latencyMs = Date.now() - startedAt;
      if (result.ok && result.text) {
        // 会话回合拿不到 token 用量，但耗时/字节仍然值得记账，否则用量卡片永远是空的。
        if (this.accountStillCurrent(account)) {
          try {
            this.store.recordUsage({
              provider: route.provider,
              model: route.model,
              chatKey: key,
              chatTitle,
              ok: true,
              requestBytes: Buffer.byteLength(text, 'utf8'),
              responseBytes: Buffer.byteLength(result.text, 'utf8'),
              latencyMs,
              usage: null,
              error: '',
            });
          } catch (error) {
            this.log('warn', `记录用量失败：${error?.message ?? error}`);
          }
        } else {
          this.noteAccountDiscard('模型用量记录');
        }
        if (this.config.debug.verbose) {
          this.log('debug', `会话回合完成（${result.turns} 轮，${latencyMs}ms）：${result.session}`);
        }
        return { text: result.text, via: 'session', session: result.session, ms: latencyMs };
      }
      this.log('warn', `会话回合没走通（${result.error || '没有输出'}），本次回退到直连模型`);
    }
    const text = await this.complete(system, prompt, context);
    return { text, via: 'direct' };
  }

  /* -------------------------------- actions ------------------------------- */

  /**
   * Append one line to the per-chat transcript.
   *
   * Wrapped because tests construct the engine with a minimal fake store; a store without a
   * transcript simply means "don't archive", never a crash mid-reply.
   */
  appendTranscript(chatKey, entry) {
    if (typeof this.store?.appendChatLog !== 'function') return '';
    return this.store.appendChatLog(chatKey, entry);
  }

  /**
   * Map a message sender to a stable identity.
   *
   * A group message only carries the display name the sender uses right now, so the name is the
   * lookup key and the QQ number is the identity. The first time a name shows up in a chat the
   * driver reads that sender's QQ number off the profile card (~0.8 s, background click); after
   * that the binding is cached, and a rename simply rebinds the same QQ number with the old name
   * kept as an alias, so the log can say `新名字(#号, 原名 旧名字)`.
   */
  async identifySender(msg) {
    const nick = String(msg?.nickname ?? '').trim();
    if (!nick) return { name: '未知', uin: '', renamedFrom: '', fresh: false };
    const key = String(msg?.chatKey ?? '');
    const rawId = String(msg?.userId ?? '').trim();
    const has = (fn) => typeof this.store?.[fn] === 'function';
    const cached = has('uinFor') ? this.store.uinFor(key, nick) : '';
    if (cached && !(has('nameIsAmbiguous') && this.store.nameIsAmbiguous(key, nick))) {
      if (has('touchPerson')) this.store.touchPerson(cached, { chatKey: key });
      this.backfillOnce(key, nick, cached);
      return { name: nick, uin: cached, renamedFrom: '', fresh: false };
    }
    if (!this.client?.connected || typeof this.client.whois !== 'function') {
      return { name: nick, uin: cached, renamedFrom: '', fresh: false };
    }
    if (String(msg?.chatType ?? '') === 'private') {
      // A private chat has exactly one counterpart and the peer's avatar carries no name to
      // click, so the profile-card route can never resolve it. Use the chat name plus any
      // numeric id the transport already knows, and never pay a click (or cache a miss) here.
      const uin = cached || rawId;
      if (uin && has('bindPerson')) {
        try {
          if (!cached) this.store.bindPerson({ chatKey: key, name: nick, uin, nickname: nick });
          this.backfillTranscript(key, nick, uin);
        } catch {}
      }
      return { name: nick, uin, renamedFrom: '', fresh: false };
    }
    if (has('whoisBlocked') && this.store.whoisBlocked(key, nick)) {
      // QQ refused to open the card for this name recently: don't pay the click again yet.
      return { name: nick, uin: cached, renamedFrom: '', fresh: false };
    }
    const bound = this.chatIdentityFromKey(key);
    const whoTarget = bound?.target || String(msg?.target ?? '');
    const whoChatType = bound?.chatType || String(msg?.chatType ?? '');
    try {
      // The profile card must belong to a sender row of THIS chat; the driver re-checks the chat
      // before clicking and again when the card opens (audit A20).
      const who = await this.client.whois(nick, { y: Number(msg?.y) || 0, target: whoTarget, chatType: whoChatType });
      const bound = has('bindPerson') ? this.store.bindPerson({
        chatKey: key,
        name: nick,
        uin: who?.uin ?? '',
        nickname: who?.nickname ?? '',
      }) : null;
      if (bound) {
        if (has('clearWhoisMiss')) this.store.clearWhoisMiss(key);
        const renamed = bound.renamedFrom ? `（原名「${bound.renamedFrom}」）` : '';
        const backfill = this.backfillTranscript(key, nick, bound.uin);
        this.log('debug', `识别发送人「${nick}」→ #${bound.uin}${renamed}，${who?.ms ?? 0}ms${backfill}`);
        return { name: nick, uin: bound.uin, renamedFrom: bound.renamedFrom, fresh: true };
      }
    } catch (error) {
      const why = String(error?.message ?? error);
      // A chat/window switch during the click is not evidence about this nickname: do not cool
      // down or cache a miss for it.
      const contextChanged =
        ['target_mismatch', 'context_changed', 'window_changed', 'chat_kind_unknown', 'account_mismatch'].includes(String(error?.code ?? '')) ||
        /会话已切换|会话已变化|窗口已变化|账号已切换|与目标.*不一致/.test(why);
      if (contextChanged) {
        this.log('debug', `识别发送人「${nick}」时会话已变化，本次不记失败：${why}`);
        return { name: nick, uin: cached, renamedFrom: '', fresh: false };
      }
      // "No avatar for that name" only means their row is not on screen right now; anything else
      // (card refused to open, no QQ number on it) is a real failure worth a longer cool-down.
      const transient = /没找到|没有「/.test(why);
      const ttlMs = transient ? 60_000 : 10 * 60_000;
      if (has('noteWhoisMiss')) this.store.noteWhoisMiss(key, nick, { ttlMs });
      this.log('debug', `识别发送人「${nick}」失败：${why}（${transient ? '1 分钟' : '10 分钟'}内不再重试）`);
    }
    return { name: nick, uin: cached, renamedFrom: '', fresh: false };
  }

  /** Identify one sender at a time: two background clicks at once would fight over the panel. */
  identifySerially(msg) {
    if (this.switching) return Promise.resolve({ name: String(msg?.nickname ?? '').trim() || '未知', uin: '', renamedFrom: '', fresh: false });
    const run = () => this.identifySender(msg);
    const next = (this.identifyChain ?? Promise.resolve()).then(run, run);
    this.identifyChain = next.catch(() => {});
    return next;
  }

  /**
   * Manual `/whois`: read the profile card, bind the sender and backfill the transcript, but only if
   * the account folder is still the one this request started under. The profile card can take a few
   * seconds; a switch in that window must not write the old account's identity into the new account.
   */
  async whoisForChat({ name = '', chatKey = '', timeoutMs = 3000, y = 0, account = null } = {}) {
    const whoName = String(name ?? '').trim();
    if (!whoName) return { ok: false, code: 'bad_request', error: '没有指定发送人名字' };
    if (typeof this.client?.whois !== 'function') return { ok: false, code: 'no_transport', error: 'QQ 未连接' };
    const origin = account ?? this.accountContext();
    if (!this.accountStillCurrent(origin)) {
      this.noteAccountDiscard('发送人识别（whois）');
      return { ok: false, code: 'account_changed', stale: true, error: '账号已切换，本次识别结果已丢弃' };
    }
    const key = String(chatKey ?? '').trim();
    const who = await this.client.whois(whoName, {
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : 3000,
      y: Number(y) || 0,
    });
    if (!this.accountStillCurrent(origin)) {
      this.noteAccountDiscard('发送人识别（whois）');
      return { ok: false, code: 'account_changed', stale: true, error: '账号已切换，本次识别结果已丢弃' };
    }
    const bound = typeof this.store?.bindPerson === 'function'
      ? this.store.bindPerson({ chatKey: key, name: whoName, uin: who?.uin ?? '', nickname: who?.nickname ?? '' })
      : null;
    // 手动解析一次，也顺手把这一份聊天记录里的历史行补齐。
    const backfill = this.backfillTranscript(key, whoName, who?.uin ?? '');
    return { ok: true, who, bound, backfill };
  }

  /**
   * 刚拿到一个「名字 → QQ 号」时，把这一份聊天记录里对应的历史行补齐：
   * 空 uin 的填号，号码已对上但名字还是旧的改成新名字。同名冲突时不填，并在群里说一声。
   */
  backfillTranscript(chatKey, name, uin) {
    // 记忆系统关掉时不做身份回填（那是改写历史记录，属于记忆侧写操作）。
    if (this.config?.memory?.enabled === false) return '';
    const target = String(name ?? '').trim();
    const id = String(uin ?? '').trim();
    if (!target || !id) return '';
    const has = (fn) => typeof this.store?.[fn] === 'function';
    if (has('nameIsAmbiguous') && this.store.nameIsAmbiguous(chatKey, target)) {
      this.notifyNameConflict(chatKey, target);
      return '，同名冲突：这次不回填历史记录';
    }
    if (!has('backfillIdentity')) return '';
    const done = this.store.backfillIdentity(chatKey, { name: target, uin: id });
    if (!done?.changed) return '';
    return `，回填 ${done.filledUin} 行 uin、改名 ${done.renamed} 行`;
  }

  /** 同名不同人是 QQ 那边的事，插件不猜；但要让群里的人知道这一名字暂时认不准。 */
  notifyNameConflict(chatKey, name) {
    const stamp = `${chatKey}|${name}`;
    const noticed = this.conflictNoticed ?? (this.conflictNoticed = new Map());
    const now = Date.now();
    if (now - Number(noticed.get(stamp) ?? 0) < 60 * 60_000) return;
    noticed.set(stamp, now);
    this.log('warn', `同名冲突：「${name}」对应多个 QQ 号，这次不回填历史记录（${chatKey}）`);
    const status = this.client?.status?.() ?? {};
    if (String(status.chatKind) !== 'group' || !status.chat || !this.client?.sendText) return;
    const text = `群里有两个都叫「${name}」的，我分不清谁是谁，这个名字我暂时不记账了`;
    const origin = this.accountContext();
    const epoch = this.channelEpoch;
    // Same binding/guard as every other send: the live window must still be this group.
    Promise.resolve()
      .then(async () => {
        if (!this.accountStillCurrent(origin) || epoch !== this.channelEpoch) {
          this.noteAccountDiscard('同名提示');
          return;
        }
        const guard = await this.resolveSendGuard(chatKey, { chatType: 'group' });
        if (!guard.ok) return;
        if (!this.accountStillCurrent(origin) || epoch !== this.channelEpoch) {
          this.noteAccountDiscard('同名提示');
          return;
        }
        return this.sendTextGuarded({ chatKey, target: guard.target, chatType: 'group', text, epoch });
      })
      .then((outcome) => {
        if (outcome && outcome.delivery === 'not_sent') this.log('warn', `同名提示没发出去：${outcome.error}`);
      })
      .catch(() => {});
  }

  /** 缓存命中时也补一次（同一份记录同一个人只补一次，避免每条消息都重读文件）。 */
  backfillOnce(chatKey, name, uin) {
    const stamp = `${chatKey}|${uin}|${name}`;
    const seen = this.backfilled ?? (this.backfilled = new Set());
    if (seen.has(stamp)) return;
    seen.add(stamp);
    const note = this.backfillTranscript(chatKey, name, uin);
    if (note) this.log('debug', `回填历史记录「${name}」→ #${uin}${note}`);
  }

  /** 维护用：把当前会话里所有已知的人的旧记录一次性补齐（不点资料卡）。 */
  backfillKnown(chatKey) {
    const has = (fn) => typeof this.store?.[fn] === 'function';
    if (!has('backfillIdentity')) return { ok: false, error: '当前存储不支持回填' };
    const people = has('peopleList') ? this.store.peopleList() : [];
    let filledUin = 0;
    let renamed = 0;
    const details = [];
    for (const person of people) {
      const uin = String(person?.uin ?? '').trim();
      const name = String(person?.name ?? '').trim();
      if (!uin || !name) continue;
      if (has('nameIsAmbiguous') && this.store.nameIsAmbiguous(chatKey, name)) {
        details.push({ name, uin, skipped: '同名冲突' });
        continue;
      }
      const done = this.store.backfillIdentity(chatKey, { name, uin });
      filledUin += Number(done?.filledUin) ?? 0;
      renamed += Number(done?.renamed) ?? 0;
      if (done?.changed) details.push({ name, uin, filledUin: done.filledUin, renamed: done.renamed });
    }
    if (filledUin || renamed) this.log('info', `回填历史记录（${chatKey}）：填号 ${filledUin} 行、改名 ${renamed} 行`);
    return { ok: true, chatKey, filledUin, renamed, details };
  }

  /** 维护用：按转写里的名字重建历史轮次的 speakers（老版本记的是会话名）。 */
  rebuildSpeakers(chatKey) {
    if (typeof this.store?.rebuildEpisodeSpeakers !== 'function') {
      return { ok: false, error: '当前存储不支持重建在场人' };
    }
    const done = this.store.rebuildEpisodeSpeakers(chatKey);
    if (done?.updated) this.log('info', `重建在场人（${chatKey}）：改了 ${done.updated} 轮`);
    return { ...done, chatKey };
  }

  async handleMessage(msg) {
    if (this.switching) return { skipped: true, switching: true, reason: '账号切换中，旧连接的消息不再处理' };
    const epoch = this.channelEpoch;
    this._inflightInbound += 1;
    try {
      return await this.handleMessageForEpoch(msg, epoch);
    } finally {
      this._inflightInbound = Math.max(0, this._inflightInbound - 1);
    }
  }

  async handleMessageForEpoch(msg, epoch) {
    const chat = this.chatState(msg.chatKey);
    const ident = await this.identifySerially(msg);
    if (this.switching || epoch !== this.channelEpoch) {
      return { skipped: true, switching: true, reason: '账号已切换，旧消息不再处理' };
    }
    const idLabel = ident.uin ? `${ident.name}(#${ident.uin})` : `${ident.name}(#?)`;
    // 轮次开着的时候，说话的人进「在场」一栏（进目录，模型挑轮次时有线索）。
    if (chat.episodeOpen) this.noteEpisodeSpeaker(msg.chatKey, ident.name);
    chat.messages.push({ ...msg, fromSelf: false, uin: ident.uin || '', senderLabel: idLabel });
    if (chat.messages.length > HISTORY_CAP) chat.messages.splice(0, chat.messages.length - HISTORY_CAP);
    chat.lastMessageAt = Date.now();
    this.store.bumpStat('received');
    this.store.touchChat(msg.chatKey, {
      received: (this.store.state.chats[msg.chatKey]?.received ?? 0) + 1,
      lastMessageAt: Date.now(),
      title: msg.target || (msg.chatType === 'group' ? `群 ${msg.groupId}` : msg.nickname),
    });
    this.appendTranscript(msg.chatKey, {
      ts: Date.now(),
      at: new Date().toISOString(),
      chat: msg.chatKey,
      chatType: msg.chatType ?? '',
      target: msg.target || (msg.chatType === 'group' ? `群 ${msg.groupId}` : ''),
      dir: 'in',
      name: ident.name,
      uin: ident.uin || '',
      renamedFrom: ident.renamedFrom || '',
      kind: msg.kind ?? 'text',
      text: String(msg.text ?? ''),
      quote: normalizeQuote(msg.quote),
      episode: chat.episode || 0,
      episodeAt: chat.episodeAt || 0,
    });

    chat.seq = (chat.seq ?? 0) + 1;
    msg.seq = chat.seq;
    // Every message that reaches the engine is logged, whether or not it gets an answer —
    // otherwise "the bot went quiet" is indistinguishable from "the message never arrived".
    const body = msg.text ? truncate(msg.text, 120) : '（非文本消息）';
    const renamedTag = ident.renamedFrom ? `，原名 ${ident.renamedFrom}` : '';
    const line = `${idLabel}${renamedTag}：${body}`;
    // 安静关键词只在长回合进行中生效：这一轮正聊着，有人直接叫你闭嘴，就当场上嘴、
    // 结束这一轮并安静一段时间。空闲时发来的「安静/闭嘴」只是普通消息，不触发安静期。
    const turnOpen = this.busy.has(msg.chatKey) || Boolean(this.live.get(msg.chatKey)?.open);
    if (turnOpen) {
      const muteWord = this.muteHit(msg.text);
      if (muteWord) {
        const muted = await this.muteChat(msg.chatKey, muteWord);
        const minutes = Math.round(Number(muted.ms ?? 300_000) / 60000);
        this.log('msg', `${line}｜被叫安静：命中「${muteWord}」，${minutes} 分钟内不插话`, {
          chat: msg.chatKey,
          reason: '被叫安静',
          muted: true,
          keyword: muteWord,
          uin: ident.uin || '',
        });
        return { reply: false, muted: true, reason: `被叫安静（命中「${muteWord}」）`, ...muted };
      }
    }
    // 这一轮还开着时，新消息只进收件箱：不判关键词/冷却/额度，也不重复唤醒，
    // 只丢进收件箱由 qq_wait_for_messages 取走（D5）。以前这里还会记额度、抢唤醒，导致一轮里
    // 被同一个人反复叫醒、额度被聊掉。
    if (turnOpen) {
      const quote = normalizeQuote(msg.quote);
      // 先把「收」写进日志，再去看图。看图要等宿主读取图片/调用视觉模型，
      // 如果等完再写，多条消息的日志会按看图耗时倒序，和群聊/收件箱 seq 对不上。
      this.log('msg', `${line}｜轮次进行中，只进收件箱`, { chat: msg.chatKey, reason: '轮次进行中', inbox: true, uin: ident.uin || '', image: Boolean(msg.kind === 'image' || quote?.kind === 'image') });
      const note = await this.inboundImageNote(msg);
      const quoteImageNote = quote ? await this.inboundQuoteImageNote(msg) : '';
      const rawText = String(msg.text ?? '');
      this.noteInbound(msg.chatKey, {
        seq: msg.seq,
        name: ident.name,
        uin: ident.uin || '',
        // Plain images keep the old inline "画面：" text. A quoted message is
        // rendered by waitInTurn() from raw text + quote + imageNote instead.
        text: quote ? rawText : (note ? `${rawText} 画面：${note}`.trim() : rawText),
        quote,
        quoteImageNote,
        at: Date.now(),
        kind: msg.kind ?? 'text',
        imageNote: note,
      });
      return { reply: false, queued: true, inbox: true, reason: '轮次进行中' };
    }
    const decision = this.decide(msg, { state: chat });
    if (!decision.reply) {
      this.log('msg', `${line}｜未回复：${decision.reason}`, { chat: msg.chatKey, reason: decision.reason, skipped: true, uin: ident.uin || '' });
      return decision;
    }
    // 唤醒了不等于立刻开口：攒一个自然停顿（被叫到时很短），同一波消息只判断一次。
    // 这一轮还开着、对方只补了一句话：把停顿往后挪，等他说完再一起回，
    // 不要另起一轮（会打断正在等的那一轮），也不要在日志里说「这句不接」。
    if (decision.absorb) {
      this.queueWave(msg, { ...decision, reason: chat.lastWakeReason || decision.reason });
      this.log('msg', `${line}｜等这句说完一起回`, { chat: msg.chatKey, reason: decision.reason, queued: true, uin: ident.uin || '' });
      return { ...decision, queued: true };
    }
    this.queueWave(msg, decision);
    this.log('msg', `${line}｜已唤醒：${decision.reason}`, { chat: msg.chatKey, reason: decision.reason, queued: true, uin: ident.uin || '' });
    return { ...decision, queued: true };
  }

  /* ----------------------------- participation ---------------------------- */

  /**
   * 收件箱：一轮对话还没结束时又来的消息先放这里，由会话里的 `qq_wait_for_messages` 取走。
   * 这样 turn 不必「问一句、答一句」地开合，模型可以一边听一边决定什么时候开口。
   */
  noteInbound(chatKey, entry) {
    const list = this.inbox.get(chatKey) ?? [];
    list.push(entry);
    // 图片/引用图要先异步识别，多条消息完成 noteInbound 的先后不一定等于到消息顺序。
    // 一律按入站 seq 排好，模型在 qq_wait_for_messages 里看到的才是真实群聊顺序。
    const seqOf = (value) => (Number.isFinite(Number(value?.seq)) ? Number(value.seq) : Number.POSITIVE_INFINITY);
    list.sort((a, b) => {
      const diff = seqOf(a) - seqOf(b);
      return Number.isFinite(diff) ? diff : 0;
    });
    if (list.length > 30) list.splice(0, list.length - 30);
    this.inbox.set(chatKey, list);
    for (const poke of [...(this.waiters.get(chatKey) ?? [])]) poke();
  }

  takeInbox(chatKey) {
    const list = this.inbox.get(chatKey) ?? [];
    this.inbox.set(chatKey, []);
    return list;
  }

  /**
   * 等群/私聊安静下来（或超时），把这段时间的新消息一起交给模型。
   *
   * 语义对齐 QQ-bridge 二代的等待工具：先等新消息，等到之后再按 quietMs 等静默；
   * minNew 满足且静默够久就返回，超时也返回（timedOut=true），让模型自己决定说不说。
   */
  waitForMessages(chatKey, { timeoutMs = 60_000, quietMs, minNew = 1 } = {}) {
    const chat = this.chatState(chatKey);
    const started = Date.now();
    const timeout = Math.min(Math.max(200, Number(timeoutMs) || 300_000), 600_000);
    const quiet = Math.min(Math.max(0, Number.isFinite(Number(quietMs)) ? Number(quietMs) : this.config.talk.observeMs), 120_000);
    const need = Math.max(0, Math.min(20, Math.round(Number(minNew) || 0)));
    return new Promise((resolve) => {
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        clearInterval(ticker);
        clearTimeout(deadline);
        this.waiters.get(chatKey)?.delete(poke);
        if (this.waiters.get(chatKey)?.size === 0) this.waiters.delete(chatKey);
        const messages = this.takeInbox(chatKey);
        // 至少要从「开始等」这一刻起安静够久：否则模型生成耗时超过 quiet 时，
        // 积压的旧消息会让等待瞬间返回，模型误以为对方说完了。
        const silence = Date.now() - Math.max(Number(chat.lastMessageAt ?? 0) || 0, started);
        const live = this.live.get(chatKey);
        const exit = live?.open ? live.exitRequest : null;
        resolve({
          ok: true,
          messages,
          quiet: silence >= quiet,
          timedOut,
          waitedMs: Date.now() - started,
          hint: exit
            ? `插件请求你现在退场（${exit.reason}）：请调用 qq_sleep({reason:${JSON.stringify(String(exit.reason))}})`
            : (timedOut ? '这段时间群里没人再说话' : ''),
          exitRequested: exit ? exit.reason : '',
        });
      };
      const poke = () => {
        if (done) return;
        const liveNow = this.live.get(chatKey);
        if (liveNow?.open && liveNow.exitRequest) return finish(true);
        const count = (this.inbox.get(chatKey) ?? []).length;
        if (count < need) return;
        const silence = Date.now() - Math.max(Number(chat.lastMessageAt ?? 0) || 0, started);
        if (silence >= quiet) finish(false);
      };
      const ticker = setInterval(poke, 250);
      ticker.unref?.();
      const deadline = setTimeout(() => finish(true), timeout);
      deadline.unref?.();
      const set = this.waiters.get(chatKey) ?? new Set();
      set.add(poke);
      this.waiters.set(chatKey, set);
      // 条件本来就满足时立刻返回，不要白等一个 tick。
      poke();
    });
  }

  /* ---------------------------- live turn (long) --------------------------- */

  /** 长回合状态：一个 turn 里的发言次数、观望次数、是否已退场。 */
  liveState(chatKey) {
    let live = this.live.get(chatKey);
    if (!live) {
      live = { open: false, startedAt: 0, said: 0, reason: '', slept: false, waits: 0, observations: 0, quietAtSeq: -1 };
      this.live.set(chatKey, live);
    }
    return live;
  }

  /** 只读的回合快照（给 /state 排障用）：没有回合时返回 null。 */
  turnSnapshot(chatKey = this.currentChatKey) {
    const key = String(chatKey ?? '');
    if (!key) return null;
    const live = this.live.get(key);
    if (!live?.open) return null;
    return {
      chatKey: key,
      startedAt: live.startedAt,
      said: live.said ?? 0,
      waits: live.waits ?? 0,
      observations: Math.max(0, Number(live.observations) || 0),
      observationLimit: this.observationLimit(),
      slept: Boolean(live.slept),
    };
  }

  /** 收件箱里还没被取走的消息条数。 */
  unreadCount(chatKey) {
    const chat = this.chatState(chatKey);
    return Math.max(0, (chat.seq ?? 0) - (chat.readThrough ?? 0));
  }

  /* -------------------------------- muting -------------------------------- */

  /** 命中「安静关键词」返回那个词，否则空串。 */
  muteHit(text) {
    const words = this.config.talk?.muteKeywords ?? [];
    const value = String(text ?? '').toLowerCase();
    if (!value || !words.length) return '';
    return words.find((word) => word && value.includes(String(word).toLowerCase())) ?? '';
  }

  /**
   * 安静：被人叫闭嘴时当场收声 —— 结束这一轮、清掉攒了一半的话，
   * 并且在一段时间内（默认 5 分钟）不再被任何消息唤醒。
   */
  async muteChat(chatKey, keyword = '', { ms } = {}) {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, error: '当前没有打开的会话' };
    const cfg = this.config.talk;
    const span = Math.min(Math.max(10_000, Number(ms ?? cfg.muteMs) || 300_000), 3_600_000);
    const until = Date.now() + span;
    const chat = this.chatState(key);
    const live = this.liveState(key);
    chat.mutedUntil = until;
    chat.phase = 'sleep';
    chat.rounds = 0;
    chat.sleepUntil = Math.max(Number(chat.sleepUntil) || 0, until);
    // 攒了一半的停顿、待发的消息、还没读的收件箱都作废：安静期间不该再往外冒话。
    const timer = this.burstTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.burstTimers.delete(key);
    }
    this.pendingMsg.delete(key);
    this.inbox.set(key, []);
    live.muted = true;
    this.closeEpisode(key, '被叫安静', 'interrupt');
    // 正在等的模型并不知道自己被叫停了：先试着取消，再 poke 一下等待，让它尽快收尾。
    for (const poke of [...(this.waiters.get(key) ?? [])]) poke();
    const abort = await this.abortTurn(key);
    this.log('info', `${key} 安静 ${Math.round(span / 60000)} 分钟（命中「${keyword || '安静关键词'}」）`, {
      chat: key,
      mutedUntil: until,
      keyword: keyword || '',
      abort: abort?.abort ?? '',
    });
    return { ok: true, chatKey: key, mutedUntil: until, ms: span, keyword: keyword || '', abort };
  }

  /** 尽力取消正在进行的回合（宿主 API 没有公开 cancel，只能按形状试）。 */
  async abortTurn(chatKey) {
    if (!this.session || typeof this.session.abort !== 'function') return { abort: 'unsupported' };
    try {
      const result = await this.session.abort(chatKey);
      return { abort: result?.via ?? (result?.ok ? 'ok' : (result?.error ?? 'no-op')) };
    } catch (error) {
      return { abort: `failed: ${error?.message ?? error}` };
    }
  }

  /** 是否还有回合在跑或开着（数据迁移、关键设置保存前的闸门）。 */
  hasOpenTurns() {
    if (this.busy.size > 0 || this.activeTurn || this._inflightInbound > 0) return true;
    for (const live of this.live.values()) if (live?.open) return true;
    return false;
  }

  /**
   * 请正在聊的回合尽快退场：置 `live.exitRequest`，`qq_wait_for_messages` 会立刻返回并提示
   * 调 `qq_sleep`，`qq_sleep` 对带 exitRequest 的回合免观察。返回被通知的回合数。
   */
  requestExit(reason = '插件维护') {
    let asked = 0;
    for (const live of this.live.values()) {
      if (!live?.open) continue;
      live.exitRequest = { reason, at: Date.now() };
      asked += 1;
    }
    for (const set of this.waiters.values()) for (const poke of [...set]) poke();
    return asked;
  }

  /**
   * 唤醒包：turn 开头注入的状态块，只带**这一轮才会变化**的现场信息。
   *
   * 身份、说话规则、等待/退场、表情包原则这些固定文字放在会话头（system prompt，
   * 见 `lib/session.js` 的 `FIXED_RULES`），不再每轮重复，前缀缓存因此更稳定。
   */
  wakePacket(chatKey, msg, imageNote = '', quoteImageNote = '') {
    if (typeof quoteImageNote !== 'string') quoteImageNote = '';
    const chat = this.chatState(chatKey);
    const group = String(chatKey).startsWith('g:');
    const title = group ? `群「${String(chatKey).slice(2)}」` : `和「${String(chatKey).slice(2)}」的私聊`;
    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const quoteOptions = this.quoteOptions(chatKey);
    const speakers = [...new Set((chat.messages || []).slice(-12).map((m) => (m.fromSelf ? '我' : m.nickname || '对方')))];
    const tail = (chat.messages || []).slice(-6).map((m) => {
      const who = m.fromSelf ? '我' : `${m.nickname || '对方'}#${m.uin || '?'}`;
      return `${who}：${withQuote(String(m.text ?? '').slice(0, 120), m.quote, {
        ...quoteOptions,
        replyKind: m.kind ?? 'text',
        replySpeaker: m.fromSelf ? (this.config?.persona?.name ?? '') : (m.nickname ?? ''),
        replySelf: Boolean(m.fromSelf),
      })}`;
    });
    const phase = chat.phase === 'engage' ? '参与中' : chat.phase === 'observe' ? '观望中' : '沉睡刚被叫醒';
    const hasQuote = Boolean(normalizeQuote(msg.quote));
    const lines = [
      `【唤醒】${hhmm} · ${title}`,
      `【为什么醒】${chat.lastWakeReason || '有人跟你说话'}`,
      `【刚才这条】${msg.nickname || '对方'}(${msg.userId || '?'})：${withQuote(String(msg.text ?? '（非文本消息）').slice(0, 200), msg.quote, {
        ...quoteOptions,
        imageNote: String(imageNote ?? ''),
        quoteImageNote,
        replyKind: msg.kind ?? 'text',
        replySpeaker: msg.nickname || '对方',
        replySelf: msg.self === true,
      })}`,
      `【状态】${phase}；未读 ${this.unreadCount(chatKey)} 条；这一轮你已经说了 ${this.liveState(chatKey).said} 条`,
      `【在场】${speakers.join('、') || '就你们两个'}`,
      imageNote && !hasQuote ? `【对方发的图】${imageNote}\n（这是对方发的图片/照片，不是表情包：可以自然地聊聊画面里有什么。）` : '',
      tail.length
        ? `【${group ? '群里最近' : '最近'}几条】\n（最近 6 条的切片，给你接话用；它不是你的全部记忆——记忆是本会话里之前的每一轮对话，被问「你还记得什么 / 能不能看见之前的消息」时按会话历史回答，别拿切片当全部。）\n${tail.join('\n')}`
        : '',
    ].filter(Boolean);
    return lines.join('\n');
  }

  /* ------------------------------ send safety ------------------------------ */

  /**
   * A chatKey ("g:<title>" / "p:<title>") is the binding for a reply: the target comes from this
   * binding, never from whichever chat happens to be open now. The old path used
   * `status.chat`, so if the user switched chats while the model was thinking, the reply for
   * group A was typed into group B (audit A01).
   */
  chatIdentityFromKey(chatKey) {
    const key = String(chatKey ?? '');
    const match = /^([gp]):([\s\S]+)$/.exec(key);
    if (!match) return null;
    return { key, chatType: match[1] === 'g' ? 'group' : 'private', target: match[2].trim() };
  }

  /** Same rule the driver uses: group headers may carry a " (12)" member count. */
  sameChatTitle(a, b) {
    const left = String(a ?? '').trim();
    const right = String(b ?? '').trim();
    if (!left || !right) return false;
    if (left === right) return true;
    const strip = (value) => value.replace(/\s*\(\d+\)$/u, '');
    return strip(left) === strip(right);
  }

  /**
   * Verify that the live QQ window still shows the chat this turn/task was bound to and that its
   * type is known and matches. The cached status is only the first gate; the driver re-checks the
   * real window right before typing. When in doubt we refuse instead of sending (A01/A19).
   */
  sendTargetGuard(chatKey, { target = '', chatType = '', status = null } = {}) {
    if (this.switching) return { ok: false, code: 'account_switching', error: '账号切换中，暂不发送' };
    const bound = this.chatIdentityFromKey(chatKey);
    const wantedTarget = String(bound?.target || target || '').trim();
    const wantedType = bound?.chatType || chatType || '';
    if (target && bound && String(target).trim() !== bound.target) {
      return { ok: false, code: 'target_conflict', error: `目标「${target}」与会话绑定「${bound.target}」不一致，已取消发送` };
    }
    if (chatType && bound && chatType !== bound.chatType) {
      return { ok: false, code: 'target_conflict', error: `发送类型「${chatType}」与会话绑定「${bound.chatType}」不一致，已取消发送` };
    }
    if (!wantedTarget) return { ok: false, code: 'target_missing', error: '不知道要发到哪个会话（这条消息没有绑定聊天目标）' };
    let live = status;
    if (!live) {
      try {
        live = this.client?.status?.() ?? {};
      } catch {
        live = {};
      }
    }
    if (this.client && this.client.connected === false) return { ok: false, code: 'not_connected', error: 'QQNT 未连接，无法发送' };
    const liveChat = String(live.chat ?? '').trim();
    if (!liveChat) return { ok: false, code: 'no_chat', error: 'QQ 窗口里当前没有打开的会话，无法确认发送目标' };
    if (!this.sameChatTitle(liveChat, wantedTarget)) {
      return {
        ok: false,
        code: 'target_mismatch',
        error: `QQ 当前打开的是「${liveChat}」，与要发的「${wantedTarget}」不一致，已取消发送（请回到目标会话）`,
        liveChat,
      };
    }
    const liveKind = String(live.chatKind || live.chatType || '').trim().toLowerCase();
    if (liveKind === 'unknown' || (liveKind && liveKind !== 'group' && liveKind !== 'private')) {
      return { ok: false, code: 'chat_kind_unknown', error: `无法识别会话「${liveChat}」是群聊还是私聊，为防发错已取消发送` };
    }
    if (liveKind && wantedType && liveKind !== wantedType) {
      return {
        ok: false,
        code: 'chat_kind_mismatch',
        error: `会话「${liveChat}」的类型是 ${liveKind}，与目标类型 ${wantedType} 不一致，已取消发送`,
      };
    }
    return { ok: true, target: wantedTarget, chatType: wantedType || liveKind || '', status: live };
  }

  /**
   * Fold any transport result (new structured outcome, old `{ok:true}`, or a thrown error) into one
   * explicit outcome. Only a proven `not_sent` is retryable; everything ambiguous is `uncertain` so
   * a committed message is never sent twice because verification failed (audit A16).
   */
  normalizeSendOutcome(value, error, { target = '', text = '' } = {}) {
    let status = {};
    try {
      status = this.client?.status?.() ?? {};
    } catch {
      status = {};
    }
    const base = { target: String(target ?? ''), text: String(text ?? ''), chat: String(status.chat ?? '') };
    if (error) {
      const message = String(error?.message ?? error);
      const declared = String(error?.delivery ?? '');
      const committed = declared === 'uncertain' || declared === 'sent' || error?.submitted === true;
      const definitelyNotSent =
        error?.retryable === true ||
        error?.notSent === true ||
        declared === 'not_sent' ||
        /未运行|未连接|没有打开的会话|不一致|为空|缺少目标|不知道怎么发|未发送/.test(message);
      const delivery = committed ? 'uncertain' : definitelyNotSent ? 'not_sent' : 'uncertain';
      const committedResult = delivery !== 'not_sent';
      return {
        ok: committedResult,
        sent: committedResult,
        submitted: committedResult,
        delivery,
        confirmed: null,
        encodeReplaced: error?.encodeReplaced === true,
        inputVerified: false,
        typed: '',
        expected: '',
        original: base.text,
        target: base.target,
        chat: base.chat,
        chatKind: String(status.chatKind ?? ''),
        self: String(status.self ?? ''),
        error: message,
        code: String(error?.code ?? (delivery === 'not_sent' ? 'send_refused' : 'send_unknown')),
        retryable: delivery === 'not_sent',
        warnings: [],
        raw: null,
      };
    }
    if (value == null) {
      // Legacy/test transports that just resolve on success.
      return {
        ok: true,
        sent: true,
        submitted: true,
        delivery: 'sent',
        confirmed: null,
        encodeReplaced: false,
        inputVerified: true,
        typed: '',
        expected: base.text,
        original: base.text,
        target: base.target,
        chat: base.chat,
        chatKind: String(status.chatKind ?? ''),
        self: String(status.self ?? ''),
        error: '',
        code: '',
        retryable: false,
        warnings: [],
        raw: null,
      };
    }
    if (value instanceof Error) return this.normalizeSendOutcome(null, value, { target, text });
    const v = typeof value === 'object' ? value : { ok: Boolean(value) };
    const rawDelivery = String(v.delivery ?? '').toLowerCase();
    let delivery;
    if (rawDelivery === 'sent' || rawDelivery === 'uncertain' || rawDelivery === 'not_sent') delivery = rawDelivery;
    else if (v.ok === false || v.sent === false) delivery = v.submitted === true ? 'uncertain' : 'not_sent';
    else if (v.uncertain === true || (v.submitted === true && v.confirmed === false && v.ok !== true)) delivery = 'uncertain';
    else delivery = 'sent';
    if (v.ok === false && delivery === 'sent') delivery = 'uncertain';
    const committed = delivery !== 'not_sent';
    return {
      ok: committed,
      sent: committed,
      submitted: committed,
      delivery,
      confirmed: v.confirmed === true ? true : v.confirmed === false ? false : null,
      encodeReplaced: v.encodeReplaced === true,
      inputVerified: v.inputVerified === true,
      typed: String(v.typed ?? ''),
      expected: String(v.expected ?? ''),
      original: String(v.original ?? base.text),
      target: String(v.target || base.target),
      chat: String(v.chat || base.chat),
      chatKind: String(v.chatKind ?? status.chatKind ?? ''),
      self: String(v.self ?? status.self ?? ''),
      error: String(v.error ?? ''),
      code: String(v.code ?? ''),
      retryable: delivery === 'not_sent' && v.retryable !== false,
      warnings: Array.isArray(v.warnings) ? v.warnings.map(String).filter(Boolean) : [],
      raw: v,
    };
  }

  /** A refused/stale outcome for a send that was dropped before it reached the old channel. */
  staleSendOutcome({ target = '', text = '', error = '账号已切换，消息未发送' } = {}) {
    return {
      ...this.normalizeSendOutcome(
        { ok: false, delivery: 'not_sent', error, code: 'channel_changed', retryable: false },
        null,
        { target, text },
      ),
      stale: true,
      retryable: false,
    };
  }

  /**
   * Guard for a send, with one refresh when the cached state is stale. A poll can lag behind a
   * manual chat switch, so a cached mismatch is re-checked once against the driver's live state
   * before giving up. The driver still re-verifies the real window before typing.
   */
  async resolveSendGuard(chatKey, { target = '', chatType = '', allowRefresh = true } = {}) {
    const first = this.sendTargetGuard(chatKey, { target, chatType });
    if (first.ok || !allowRefresh || this.switching) return first;
    if (!['target_mismatch', 'no_chat', 'chat_kind_unknown', 'chat_kind_mismatch'].includes(first.code)) return first;
    if (typeof this.client?.refreshState !== 'function') return first;
    try {
      await this.client.refreshState();
    } catch {
      return first;
    }
    const again = this.sendTargetGuard(chatKey, { target, chatType });
    return again.ok ? again : first;
  }

  /**
   * The single guarded text-send path. Everything that types into QQ goes through here:
   * qq_say, scheduled tasks, the manual /send route and the name-conflict notice.
   */
  async sendTextGuarded({ chatKey = '', target = '', chatType = '', text, options = {}, epoch = null } = {}) {
    const body = String(text ?? '');
    const account = this.accountContext();
    const startEpoch = Number.isFinite(Number(epoch)) ? Number(epoch) : this.channelEpoch;
    if (!this.accountStillCurrent(account) || startEpoch !== this.channelEpoch) {
      this.noteAccountDiscard('发送请求');
      return this.staleSendOutcome({ target: String(target || ''), text: body });
    }
    const before = await this.resolveSendGuard(chatKey, { target, chatType });
    if (!before.ok) {
      return this.normalizeSendOutcome({ ok: false, delivery: 'not_sent', error: before.error, code: before.code, target: String(target || ''), retryable: true }, null, {
        target: String(target || ''),
        text: body,
      });
    }
    if (!this.client?.sendText) {
      return this.normalizeSendOutcome({ ok: false, delivery: 'not_sent', error: '发送通道不可用', code: 'no_transport', retryable: false }, null, {
        target: before.target,
        text: body,
      });
    }
    if (!this.accountStillCurrent(account) || startEpoch !== this.channelEpoch) {
      this.noteAccountDiscard('发送请求');
      return this.staleSendOutcome({ target: before.target || String(target || ''), text: body });
    }
    const kind = before.chatType || (String(chatKey).startsWith('p:') ? 'private' : 'group');
    let raw = null;
    let thrown = null;
    try {
      raw = await this.client.sendText(kind, before.target, body, { ...options, chatKey, expectEpoch: startEpoch });
    } catch (error) {
      thrown = error;
    }
    let outcome = this.normalizeSendOutcome(raw, thrown, { target: before.target, text: body });
    if (!this.accountStillCurrent(account) || startEpoch !== this.channelEpoch) {
      // The account/channel changed while we waited: the result belongs to the old channel and must
      // not be recorded on the new one. A committed send happened on the old link.
      this.noteAccountDiscard('发送结果');
      const committed = outcome.delivery !== 'not_sent';
      outcome = {
        ...outcome,
        stale: true,
        ok: committed,
        sent: committed,
        submitted: committed,
        delivery: committed ? 'uncertain' : 'not_sent',
        confirmed: null,
        retryable: false,
        code: 'channel_changed',
        error: committed ? '消息已提交，但账号在等待期间切换，无法确认结果；请勿重复发送' : '账号已切换，消息未发送',
        warnings: [...(outcome.warnings ?? []), ...(committed ? ['账号切换发生在发送提交之后'] : [])],
      };
    }
    return outcome;
  }

  /** Same three-valued fold for sticker clicks. */
  normalizeStickerOutcome(raw, thrown, { target = '' } = {}) {
    if (thrown) {
      const message = String(thrown?.message ?? thrown);
      const declared = String(thrown?.delivery ?? '');
      const committed = declared === 'uncertain' || declared === 'sent' || thrown?.clicked === true || thrown?.submitted === true;
      const definitelyNotSent =
        thrown?.retryable === true || thrown?.notSent === true || declared === 'not_sent' || /未运行|未连接|没有打开的会话|不一致|缺少|未发送/.test(message);
      const delivery = committed ? 'uncertain' : definitelyNotSent ? 'not_sent' : 'uncertain';
      return { delivery, clicked: committed, error: message, code: String(thrown?.code ?? ''), retryable: delivery === 'not_sent' };
    }
    if (raw == null) return { delivery: 'sent', clicked: true, error: '', code: '', retryable: false };
    const r = typeof raw === 'object' ? raw : { ok: Boolean(raw) };
    const rawDelivery = String(r.delivery ?? '').toLowerCase();
    const clicked = r.clicked === true || r.ok === true || r.submitted === true;
    let delivery;
    if (rawDelivery === 'sent' || rawDelivery === 'uncertain' || rawDelivery === 'not_sent') delivery = rawDelivery;
    else if (r.ok === false || r.clicked === false) delivery = r.submitted === true ? 'uncertain' : 'not_sent';
    else if (r.uncertain === true) delivery = 'uncertain';
    else delivery = 'sent';
    if (delivery === 'not_sent' && clicked) delivery = 'uncertain';
    return {
      delivery,
      clicked,
      error: String(r.error ?? ''),
      code: String(r.code ?? ''),
      retryable: delivery === 'not_sent' && r.retryable !== false,
    };
  }

  /** 用 qq_say 发言：默认一条；真需要补充时一次多条，按间隔逐条发出。 */
  async sayInTurn({ messages = [], gapMs = 1200 } = {}, chatKey = '') {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, error: '当前没有打开的会话', delivery: 'not_sent', retryable: true };
    if (this.switching) return { ok: false, error: '账号切换中，请先 qq_sleep 退场', delivery: 'not_sent', retryable: true };
    const epoch = this.channelEpoch;
    if (this.liveState(key).muted) {
      return { ok: false, muted: true, error: '刚被叫安静了，这一轮不再说话' };
    }
    // 「我插不上，这轮就不出声了」这种旁白不是发言，宁可少发一句也别把旁白发进群里。
    // 先把 messages 摊平（JSON 字符串/嵌套数组都拆回纯文本），再逐条过滤旁白。
    const cleaned = [];
    // 严格先行：看起来像 JSON 的参数必须解析出文字，解析不了就整轮不发（模型重发），
    // 免得把 `["…"]]` 这种残壳原样发进群里（2026-12-12 02:53 的真实事故）。
    const parsed = parseMessageList(messages);
    if (!parsed.ok) {
      this.log('warn', `qq_say 的 messages 参数无法解析（${parsed.error}），这一轮不发送`);
      return { ok: false, error: parsed.error, delivery: 'not_sent', retryable: true };
    }
    for (const item of parsed.texts) {
      for (const line of sayMessageParts(item)) {
        if (isSpectatorNote(line)) {
          this.log('debug', `要说的内容其实是旁白（${line.slice(0, 16)}…），跳过`);
          continue;
        }
        cleaned.push(line);
      }
    }
    // 一次 qq_say 最多带几条（设置页「一次发言最多几条」），只限单次发言，不结束轮次。
    const perSay = Math.max(1, Math.min(8, Number(this.config.talk.perSay ?? this.config.talk.maxRounds) || 3));
    const list = cleaned.slice(0, perSay);
    if (!list.length) return { ok: true, count: 0, sent: [], error: '' };
    if (!this.client) return { ok: false, error: '未连接 QQ', delivery: 'not_sent', retryable: true };
    const chat = this.chatState(key);
    const live = this.liveState(key);
    // The target is bound to THIS chat's key. Never take status.chat as the target: if the user
    // switched chats while the model was thinking, that would send group A's reply into group B.
    const bound = this.chatIdentityFromKey(key);
    const chatType = bound?.chatType || (String(key).startsWith('g:') ? 'group' : 'private');
    const target = bound?.target || String(chat.title ?? '');
    if (!target) return { ok: false, error: '不知道发到哪个会话（这条消息没有绑定聊天目标）', delivery: 'not_sent', retryable: true };
    const gap = Math.min(Math.max(0, Number(gapMs) || 0), 10_000);
    const sent = [];
    const warnings = [];
    let delivery = 'sent';
    let confirmedAll = true;
    let confirmedKnown = false;
    for (const [index, part] of list.entries()) {
      if (index > 0 && gap) await sleep(gap);
      if (this.switching || epoch !== this.channelEpoch) {
        return {
          ok: sent.length > 0,
          count: sent.length,
          sent,
          error: '账号已切换，终止发送',
          code: 'channel_changed',
          delivery: sent.length > 0 ? delivery : 'not_sent',
          uncertain: delivery === 'uncertain',
          retryable: false,
          warnings,
          chat: target,
        };
      }
      const outcome = await this.sendTextGuarded({ chatKey: key, target, chatType, text: part, epoch });
      if (outcome.draftCleared) warnings.push(`第 ${index + 1} 条发送前已自动清空 QQ 输入框里的旧草稿`);
      if (outcome.stale) {
        // Account switched while this send was in flight. Never write an old-channel result into
        // the new account's state; report it for the (dying) old turn only.
        const committed = outcome.delivery !== 'not_sent';
        if (committed) sent.push(part);
        return {
          ok: committed,
          count: sent.length,
          sent,
          error: outcome.error,
          code: outcome.code || 'channel_changed',
          delivery: committed ? 'uncertain' : 'not_sent',
          uncertain: committed,
          retryable: false,
          stale: true,
          warnings,
          chat: target,
        };
      }
      if (outcome.delivery === 'not_sent') {
        this.store.bumpStat('errors');
        this.log('error', `发送失败：${outcome.error}`);
        return {
          ok: sent.length > 0,
          count: sent.length,
          sent,
          error: outcome.error,
          code: outcome.code,
          delivery: sent.length > 0 ? delivery : 'not_sent',
          uncertain: delivery === 'uncertain',
          retryable: sent.length === 0 ? outcome.retryable : false,
          warnings,
          chat: target,
          chatType,
          target,
        };
      }
      sent.push(part);
      this.deliverStats(key, chat, { chatType, target, text: part, reason: live.reason || '工具发言' });
      live.said += 1;
      // 成功发言即恢复清白的入戏状态：之前“看了消息但没接”的观望不再用来换取退场。
      live.observations = 0;
      live.quietAtSeq = -1;
      chat.lastReplyAt = Date.now();
      if (chat.phase !== 'engage') {
        chat.phase = 'engage';
        chat.rounds = Math.min((chat.rounds ?? 0) + 1, this.config.talk.maxRounds);
        chat.engageUntil = Date.now() + this.config.talk.engageWindowMs;
      }
      for (const warning of outcome.warnings ?? []) {
        if (warning && !warnings.includes(warning)) warnings.push(warning);
      }
      if (outcome.encodeReplaced && !warnings.some((line) => line.includes('GBK'))) {
        warnings.push(`第 ${index + 1} 条含 GBK 无法表示的字符，已按编码后的实际文本发出`);
      }
      if (outcome.confirmed === false) {
        confirmedAll = false;
        confirmedKnown = true;
      } else if (outcome.confirmed === true) {
        confirmedKnown = true;
      }
      if (outcome.delivery === 'uncertain') {
        // Committed but unverifiable: stop here rather than sending more parts on top of a message
        // we cannot account for. The caller is told not to resend (audit A16).
        delivery = 'uncertain';
        if (index < list.length - 1) warnings.push('这一条已提交但无法确认，后面的内容没有继续发；请勿重复发送');
        break;
      }
      // deliverStats() already writes the [reply] line (with reason), so don't log a second one.
    }
    const result = {
      ok: sent.length > 0,
      count: sent.length,
      sent,
      delivery,
      uncertain: delivery === 'uncertain',
      retryable: false,
      chat: target,
      chatType,
      target,
      warnings,
    };
    if (confirmedKnown) result.confirmed = confirmedAll;
    if (delivery === 'uncertain') {
      result.error = '消息已提交但无法确认送达；请勿重复发送';
    }
    return result;
  }

  /**
   * 等待：先等新消息，再等安静下来。
   *
   * 返回结构对齐 QQ-bridge：arrived / quiet / speakerLikelyDone / lastMessageUnfinished /
   * timeout / waitedMs / newMessages / readThroughSeq / unreadCount。
   */
  async waitInTurn({ purpose = 'messages', timeoutMs, quietMs, minNew = 1 } = {}, chatKey = '') {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, error: '当前没有打开的会话' };
    const cfg = this.config.talk;
    const mode = purpose === 'reply' ? 'reply' : 'messages';
    const budget = Math.min(Math.max(1_000, Number(timeoutMs) || 60_000), 600_000);
    const quiet = Math.min(Math.max(0, Number(quietMs) || (mode === 'reply' ? 10_000 : cfg.observeMs)), 120_000);
    const live = this.liveState(key);
    const observationLimit = this.observationLimit();
    if (live.muted) {
      // 安静期内不再等：让模型尽快收尾，别在这里干耗到超时。
      const chatNow = this.chatState(key);
      return {
        ok: true,
        muted: true,
        purpose: mode,
        arrived: false,
        quiet: true,
        speakerLikelyDone: true,
        lastMessageUnfinished: false,
        timedOut: false,
        waitedMs: 0,
        newMessages: [],
        readThroughSeq: chatNow.readThrough ?? 0,
        unreadCount: 0,
        observationCount: Math.max(0, Number(live.observations) || 0),
        observationLimit,
        sleepReady: false,
        hint: '刚被叫安静了：别再等、也别再说话，直接结束本轮（不用再调用 qq_sleep）。',
      };
    }
    live.waits += 1;
    const started = Date.now();
    const result = await this.waitForMessages(key, { timeoutMs: budget, quietMs: quiet, minNew });
    const chat = this.chatState(key);
    const messages = Array.isArray(result.messages) ? result.messages : [];
    if (messages.length) {
      const lastSeq = Math.max(...messages.map((m) => Number(m.seq) || 0));
      chat.readThrough = Math.max(chat.readThrough ?? 0, lastSeq || 0);
      live.observations = Math.max(0, Number(live.observations) || 0) + 1;
      live.quietAtSeq = -1;
    } else if (result.timedOut) {
      // 这次等满了超时仍没人说话：允许退场；之后若来了新消息，chat.seq 会让它失效。
      live.quietAtSeq = Number(chat.seq ?? 0);
    }
    const last = messages[messages.length - 1] ?? null;
    const lastText = String(last?.text ?? '').trim();
    const unfinished = Boolean(lastText) && /[，,、…\.]{1}$|？\?$|吗$|呢$|吧$/.test(lastText) && lastText.length > 3;
    const silent = Date.now() - (chat.lastMessageAt ?? 0);
    const gate = this.sleepGate(key, live, chat);
    const quoteOptions = this.quoteOptions(key);
    const newMessages = messages.map((m) => {
      const quote = normalizeQuote(m.quote);
      const text = quote
        ? withQuote(String(m.text ?? ''), quote, {
          ...quoteOptions,
          imageNote: String(m.imageNote ?? ''),
          quoteImageNote: String(m.quoteImageNote ?? ''),
          replyKind: m.kind ?? 'text',
          replySpeaker: m.name ?? '',
          replySelf: false,
        })
        : String(m.text ?? '');
      return {
        seq: Number(m.seq) || 0,
        name: m.name ?? '',
        uin: m.uin ?? '',
        text,
        quote,
        at: m.at ?? 0,
        picture: Boolean(m.imageNote || m.quoteImageNote),
      };
    });
    return {
      ok: true,
      purpose: mode,
      arrived: messages.length > 0,
      quiet: silent >= quiet,
      speakerLikelyDone: messages.length > 0 && silent >= quiet,
      lastMessageUnfinished: unfinished,
      timedOut: Boolean(result.timedOut),
      waitedMs: Date.now() - started,
      newMessages,
      readThroughSeq: chat.readThrough ?? 0,
      unreadCount: this.unreadCount(key),
      observationCount: gate.observations,
      observationLimit: gate.limit,
      sleepReady: gate.ready,
      exitRequested: result.exitRequested || '',
      hint: result.exitRequested
        ? `插件请求你现在退场（${result.exitRequested}）：请调用 qq_sleep({reason:${JSON.stringify(String(result.exitRequested))}})`
        : messages.length === 0
          ? (gate.ready ? '这期间没人说话，可以退场（qq_sleep）。' : '没人说话。')
          : `${silent >= quiet ? '看起来对方说完了，可以接话。' : '可能还没说完，先别急着接。'}${messages.some((m) => m.imageNote || m.quoteImageNote) ? '（有图片：普通图片的画面描述写在 text 的「画面：」后面；引用图在「引用原文里的图」或「这条回复里的图」段，可以结合上下文回应。）' : ''}${gate.ready ? '如果判断不接话，可以 qq_sleep 退场。' : `如果判断不接话，不要结束本轮，继续 qq_wait_for_messages；当前已观望 ${gate.observations}/${gate.limit} 次，成功发言会清零。`}`,
    };
  }

  /**
   * 对方是不是明确说了要结束对话（晚安/睡了/拜拜/不聊了…）。
   * 只认这一轮里真人发的、最后几条入站消息，避免拿很久以前的话免掉观察。
   */
  farewellSeen(chatKey, live) {
    const chat = this.chatState(chatKey);
    const since = Number(live?.startedAt ?? 0) || 0;
    const rows = Array.isArray(chat.messages) ? chat.messages : [];
    let checked = 0;
    for (let index = rows.length - 1; index >= 0 && checked < 6; index -= 1) {
      const row = rows[index];
      if (!row || row.fromSelf) continue;
      if (since && Number(row.receivedAt ?? 0) && Number(row.receivedAt) < since) break;
      checked += 1;
      const hit = saysGoodnight(row.text);
      if (hit) return hit;
    }
    return '';
  }

  /** 不接话观望上限：沿用设置页原来的“连续没接话”数值，现在只在同一次长回合里计数。 */
  observationLimit() {
    const value = Number(this.config?.talk?.noActionLimit ?? 3);
    return Math.max(1, Math.round(Number.isFinite(value) ? value : 3));
  }

  /**
   * 退场门控：
   * - 同一长回合里，看到消息却判断不接，每次成功 wait 累计一次；达到上限可睡。
   * - 或一次 wait 超时仍没新消息（记下当时 seq；来了新消息就失效）。
   * - 晚安/拜拜、插件请求退场仍可免等。成功发言后观测清零由 sayInTurn 负责。
   */
  sleepGate(chatKey, live = this.liveState(chatKey), chat = this.chatState(chatKey)) {
    const limit = this.observationLimit();
    const observations = Math.max(0, Number(live.observations) || 0);
    const quiet = Number(live.quietAtSeq) >= 0 && Number(live.quietAtSeq) === Number(chat.seq ?? 0);
    const farewell = this.farewellSeen(chatKey, live);
    const exitRequested = Boolean(live.exitRequest);
    const byObservations = observations >= limit;
    return {
      observations,
      limit,
      quiet,
      farewell,
      exitRequested,
      byObservations,
      ready: byObservations || quiet || Boolean(farewell) || exitRequested,
    };
  }

  /** 退场：观望次数够了、或等到一次空超时（以及晚安/请求退场）才允许，成功则写已读游标并进入沉睡。 */
  async sleepInTurn({ reason = '' } = {}, chatKey = '') {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, error: '当前没有打开的会话' };
    const chat = this.chatState(key);
    const live = this.liveState(key);
    const gate = this.sleepGate(key, live, chat);
    if (!gate.ready) {
      return {
        ok: false,
        needObserve: true,
        observationCount: gate.observations,
        observationLimit: gate.limit,
        sleepReady: false,
        error: `还不能退场：还没观察够（已观望 ${gate.observations}/${gate.limit} 次）。如果看到消息但判断不接，请继续 qq_wait_for_messages，累计 ${gate.limit} 次后可退场；或等一次超时仍没人说话。成功发言后观望次数会清零（对方明确说晚安/拜拜时可以免等）`,
      };
    }
    if (!gate.byObservations && !gate.quiet) {
      if (gate.farewell) this.log('debug', `${key} 对方说了「${gate.farewell}」，不用等观察就退场`);
      else if (gate.exitRequested) this.log('debug', `${key} 收到插件退场请求，不用等观察就退场`);
    }
    live.slept = true;
    live.observations = 0;
    live.quietAtSeq = -1;
    live.exitRequest = null;
    chat.phase = 'sleep';
    chat.rounds = 0;
    chat.sleepUntil = this.nextSleepUntil();
    chat.readThrough = chat.seq ?? 0;
    this.closeEpisode(key, reason || '退场', 'sleep');
    this.log('info', `${key} 退场休息（${reason || '模型自己决定'}），已读 seq ${chat.readThrough}`);
    return { ok: true, sleeping: true, readThroughSeq: chat.readThrough, sleepUntil: chat.sleepUntil };
  }

    /* ------------------------------- episodes ------------------------------- */

  /**
   * 一轮 = 一次「唤醒 → 说到静默」。开口那一刻定号：这期间进出的消息都挂在同一轮上，
   * 10 轮窗口和旧对话检索都以它为单位。
   */
  startEpisode(chatKey) {
    const chat = this.chatState(chatKey);
    const number = typeof this.store?.bumpEpisode === 'function'
      ? this.store.bumpEpisode(chatKey)
      : (chat.episode ?? 0) + 1;
    chat.episode = number;
    chat.episodeAt = Date.now();
    chat.episodeReplies = 0;
    chat.episodeSpeakers = [];
    chat.episodeOpen = true;
    // 叫醒它的那个人也算「在场」，否则轮次目录里只剩机器人自己。
    const waker = String(this.pendingMsg.get(chatKey)?.nickname ?? chat.lastPeer ?? '').trim();
    if (waker) chat.episodeSpeakers.push(waker);
    if (typeof this.store?.patchEpisode === 'function') {
      this.store.patchEpisode(chatKey, number, { wakeAt: chat.episodeAt, replies: 0, speakers: [...chat.episodeSpeakers] });
    }
    this.log('debug', `${chatKey} 第 ${number} 轮开始`);
    return number;
  }

  /** 记录这一轮说出去的一句；说话人默认是机器人自己。 */
  noteEpisodeReply(chatKey, who = '') {
    const chat = this.chatState(chatKey);
    if (!chat.episodeOpen || !chat.episode) return;
    chat.episodeReplies = (chat.episodeReplies ?? 0) + 1;
    const speaker = String(who || '').trim() || String(this.config?.persona?.name ?? '').trim() || '我';
    if (!chat.episodeSpeakers.includes(speaker)) chat.episodeSpeakers.push(speaker);
    // 目录边聊边更新：等静默再写的话，中途查 /history 会以为是空的。
    if (typeof this.store?.patchEpisode === 'function') {
      this.store.patchEpisode(chatKey, chat.episode, {
        replies: chat.episodeReplies,
        speakers: [...new Set(chat.episodeSpeakers)],
      });
    }
  }

  /** 这一轮里谁说过话（不只是机器人发言）：进目录的「在场」一栏。 */
  noteEpisodeSpeaker(chatKey, who) {
    const chat = this.chatState(chatKey);
    if (!chat.episodeOpen || !chat.episode) return;
    const speaker = String(who ?? '').trim();
    if (!speaker || chat.episodeSpeakers.includes(speaker)) return;
    chat.episodeSpeakers.push(speaker);
    if (typeof this.store?.patchEpisode === 'function') {
      this.store.patchEpisode(chatKey, chat.episode, { speakers: [...new Set(chat.episodeSpeakers)] });
    }
  }

  /**
   * 一轮收尾。
   *
   * ending 区分「完整 / 被打断」：只有模型自己调 qq_sleep 退场才是 'sleep'（唯一完整的收尾）；
   * 说了话但没退场、插件在静默后补收是 'silence'；重启/异常/2.5 小时兜底是 'interrupt'；
   * 醒了没说话是 'no-reply'。检索时非 sleep 的轮次会标「未正常退场」。
   */
  closeEpisode(chatKey, reason = '静默', ending = 'silence') {
    const chat = this.chatState(chatKey);
    if (!chat.episode || !chat.episodeOpen) return null;
    chat.episodeOpen = false;
    // 回合已经结束，上一轮留下的退场请求不能再影响下一次等待。
    const live = this.live.get(chatKey);
    if (live) live.exitRequest = null;
    if (typeof this.store?.patchEpisode !== 'function') return null;
    const meta = this.store.patchEpisode(chatKey, chat.episode, {
      sleepAt: Date.now(),
      reason,
      ending,
      replies: chat.episodeReplies ?? 0,
      speakers: [...new Set(chat.episodeSpeakers ?? [])],
      empty: (chat.episodeReplies ?? 0) === 0,
    });
    if (ending !== 'sleep') this.log('warn', `${chatKey} 第 ${chat.episode} 轮没有正常退场（${ending}）`);
    this.log('debug', `${chatKey} 第 ${chat.episode} 轮结束（${reason}，${chat.episodeReplies ?? 0} 句）`);
    // 轻量记忆：这一轮收尾后给它写一句摘要。异步做，绝不挡回合，也不走 QQ 会话。
    this.scheduleSummary(chatKey, chat.episode);
    return meta;
  }

  /** 摘要相关的配置（都带默认值，老配置不会炸）。 */
  summaryConfig() {
    const memory = this.config?.memory ?? {};
    return {
      enabled: memory.enabled !== false,
      maxChars: Math.round(clamp(memory.summaryMaxChars ?? 150, 60, 200)),
      minReplies: Math.round(clamp(memory.summaryMinReplies ?? 1, 0, 20)),
      maxRows: Math.round(clamp(memory.summaryMaxRows ?? 60, 10, 200)),
      maxPerHour: Math.round(clamp(memory.summaryMaxPerHour ?? 20, 0, 200)),
      backfill: Math.round(clamp(memory.summaryBackfill ?? 2, 0, 10)),
    };
  }

  /** 收尾之后异步补摘要：先补刚结束这一轮，再顺手补两轮历史空白。 */
  scheduleSummary(chatKey, episode, account = null) {
    const cfg = this.summaryConfig();
    if (!cfg.enabled || !episode) return;
    const origin = account ?? this.accountContext();
    const timer = setTimeout(() => {
      this.summaryTimers?.delete(timer);
      if (!this.accountStillCurrent(origin)) {
        this.noteAccountDiscard(`轮次摘要（${chatKey} 第 ${episode} 轮）`);
        return;
      }
      this.summarizeEpisode(chatKey, episode, origin)
        .catch((error) => this.log('warn', `轮次摘要失败：${error?.message ?? error}`))
        .then(() => {
          if (!this.accountStillCurrent(origin)) {
            this.noteAccountDiscard(`历史摘要回填（${chatKey}）`);
            return null;
          }
          return this.backfillBlankSummaries(chatKey, cfg.backfill, origin);
        })
        .catch((error) => this.log('warn', `补历史摘要失败：${error?.message ?? error}`));
    }, 0);
    timer.unref?.();
    this.summaryTimers ??= new Set();
    this.summaryTimers.add(timer);
  }

  /** 给某一轮写摘要：直连模型（不进 QQ 会话），失败只记日志。 */
  async summarizeEpisode(chatKey, episode, account = null) {
    const cfg = this.summaryConfig();
    const number = Number(episode);
    if (!cfg.enabled || !Number.isFinite(number) || number <= 0) return null;
    if (typeof this.store?.episodeText !== 'function' || typeof this.store?.patchEpisode !== 'function') return null;
    const origin = account ?? this.accountContext();
    if (!this.accountStillCurrent(origin)) {
      this.noteAccountDiscard(`轮次摘要（${chatKey} 第 ${number} 轮）`);
      return null;
    }
    this.summaryInFlight ??= new Set();
    // Include the account snapshot in the in-flight key: an old-account summary that is still
    // waiting on the model must not block the new account's summary for the same chat/episode.
    const slot = `${origin.dir}|${origin.epoch}|${chatKey}|${number}`;
    if (this.summaryInFlight.has(slot)) return null;
    const current = (this.store.episodeList(chatKey, { last: 200 }) || []).find((item) => item.episode === number);
    if (current?.summary) return null;
    const rows = this.store.episodeText(chatKey, { from: number, to: number }) || [];
    if (!rows.length) return null;
    const replies = Number(current?.replies ?? rows.filter((row) => row.dir === 'out').length) || 0;
    if (replies < cfg.minReplies) return null;
    // 每小时的摘要次数上限：长轮 + 回填时别把额度打光。
    this.summaryTimes ??= [];
    const cutoff = Date.now() - 3_600_000;
    this.summaryTimes = this.summaryTimes.filter((at) => at > cutoff);
    if (this.summaryTimes.length >= cfg.maxPerHour) {
      this.log('debug', `这一小时已经写过 ${this.summaryTimes.length} 段摘要，先不写了`);
      return null;
    }
    this.summaryInFlight.add(slot);
    try {
      const quoteOptions = this.quoteOptions(chatKey);
      const lines = rows.slice(-cfg.maxRows).map((row) => {
        const who = row.dir === 'out' ? (this.config.persona?.name || '我') : (row.name || '某人');
        return `${who}：${withQuote(plainChatText(row.text ?? ''), row.quote, {
          ...quoteOptions,
          replyKind: row.kind ?? 'text',
          replySpeaker: row.dir === 'out' ? (this.config.persona?.name || '我') : (row.name || ''),
          replySelf: row.dir === 'out',
        })}`;
      });
      const body = lines.join('\n').slice(0, 3000);
      const system =
        '你在帮一个 QQ 聊天机器人整理「刚才这一轮」的记忆。只输出一个 JSON 对象，不要解释。\n' +
        '格式：{"summary":"……"}\n' +
        `要求：中文，尽量 100 字以内；有重要信息（人名、数字、约定、待办）可以适当延长，但绝对不超过 ${cfg.maxChars} 字；只写发生了什么和自己说了什么，别评价、别编造。`;
      const raw = await this.complete(system, `这一轮的聊天记录（每行一句）：\n${body}`, { chatKey, account: origin });
      if (!this.accountStillCurrent(origin)) {
        this.noteAccountDiscard(`轮次摘要（${chatKey} 第 ${number} 轮）`);
        return null;
      }
      const text = plainChatText(raw ?? '').trim();
      if (!text) {
        this.store.patchEpisode(chatKey, number, { summaryError: '模型没有返回内容', summaryAt: Date.now() });
        return null;
      }
      const parsed = extractSummaryJson(text);
      let summary = String(parsed ?? '').replace(/\s+/g, ' ').trim();
      if (!summary) {
        this.store.patchEpisode(chatKey, number, { summaryError: '模型没有返回可解析的摘要', summaryAt: Date.now() });
        return null;
      }
      const truncated = summary.length > cfg.maxChars;
      if (truncated) summary = `${summary.slice(0, cfg.maxChars - 1)}…`;
      this.summaryTimes.push(Date.now());
      const model = this.resolveModel();
      const meta = this.store.patchEpisode(chatKey, number, {
        summary,
        summaryAt: Date.now(),
        summaryModel: `${model?.provider ?? ''}/${model?.model ?? ''}`.replace(/^\/|\/$/g, ''),
        summaryTruncated: truncated,
        summaryRows: rows.length,
        summaryError: '',
      });
      this.log('info', `第 ${number} 轮摘要：${summary}（${summary.length} 字）`);
      return meta;
    } catch (error) {
      if (this.accountStillCurrent(origin)) {
        try {
          this.store.patchEpisode(chatKey, number, { summaryError: String(error?.message ?? error).slice(0, 200), summaryAt: Date.now() });
        } catch {
          /* 索引写不进去也不该影响聊天 */
        }
        this.log('warn', `第 ${number} 轮摘要失败：${error?.message ?? error}`);
      } else {
        this.noteAccountDiscard(`轮次摘要（${chatKey} 第 ${number} 轮）`);
      }
      return null;
    } finally {
      this.summaryInFlight.delete(slot);
    }
  }

  /** 回填历史空白摘要：默认补 N 轮（用户要求 2 轮），跳过空轮。 */
  async backfillBlankSummaries(chatKey, limit = 2, account = null) {
    const origin = account ?? this.accountContext();
    const cfg = this.summaryConfig();
    const count = Math.round(clamp(limit ?? cfg.backfill, 0, 10));
    if (!this.accountStillCurrent(origin)) {
      this.noteAccountDiscard(`历史摘要回填（${chatKey}）`);
      return { ok: false, filled: 0, episodes: [], code: 'account_changed', error: '账号已切换，摘要回填已丢弃' };
    }
    if (!cfg.enabled || count <= 0) return { ok: true, filled: 0, episodes: [] };
    if (typeof this.store?.episodeList !== 'function') return { ok: false, filled: 0, error: '当前存储没有轮次索引' };
    const blanks = (this.store.episodeList(chatKey, { last: 200 }) || [])
      .filter((item) => !item.summary && !item.empty && Number(item.replies ?? 0) >= cfg.minReplies)
      // 先补最近的空白轮：模型回忆时最常问的是「刚才/最近」，老轮次慢慢来。
      .slice(-count);
    const filled = [];
    for (const item of blanks) {
      if (!this.accountStillCurrent(origin)) {
        this.noteAccountDiscard(`历史摘要回填（${chatKey}）`);
        return { ok: false, filled: filled.length, episodes: filled, code: 'account_changed', error: '账号已切换，摘要回填已丢弃' };
      }
      const meta = await this.summarizeEpisode(chatKey, item.episode, origin);
      if (!this.accountStillCurrent(origin)) {
        this.noteAccountDiscard(`历史摘要回填（${chatKey}）`);
        return { ok: false, filled: filled.length, episodes: filled, code: 'account_changed', error: '账号已切换，摘要回填已丢弃' };
      }
      if (meta?.summary) filled.push({ episode: item.episode, summary: meta.summary });
    }
    if (filled.length) this.log('info', `补了 ${filled.length} 轮历史摘要（第 ${filled.map((item) => item.episode).join('、')} 轮）`);
    return { ok: true, filled: filled.length, episodes: filled };
  }

  /**
   * 重启后清理「上一进程没来得及收尾」的轮次：没有 sleepAt 且已经过了静默时长的，
   * 统一按中断收尾，免得 10 轮窗口里混进永远开着的空轮。
   */
  closeStaleEpisodes(now = Date.now()) {
    // 由 20 秒的心跳调用，但一分钟查一次就够（每次都要读几个索引文件）。
    if (now - (this.lastStaleCheck ?? 0) < 60_000) return 0;
    this.lastStaleCheck = now;
    const counts = this.store?.state?.episodes;
    if (!counts || typeof this.store?.episodeList !== 'function') return 0;
    const quietMs = this.config.talk.preSleepWaitMs;
    let closed = 0;
    for (const chatKey of Object.keys(counts)) {
      const episodes = this.store.episodeList(chatKey, { last: 3 });
      for (const item of episodes) {
        if (item.sleepAt) continue;
        const age = now - (Number(item.wakeAt) || 0);
        if (age < quietMs) continue;
        this.store.patchEpisode(chatKey, item.episode, {
          sleepAt: now,
          reason: '中断',
          replies: item.replies ?? 0,
          empty: (item.replies ?? 0) === 0,
        });
        closed += 1;
      }
    }
    if (closed) this.log('debug', `收尾了 ${closed} 个上次没结束的轮次`);
    return closed;
  }

  /** 最近 N 轮（只算真的开口过的），给窗口注入和检索工具用。 */
  recentEpisodes(chatKey, last = 10) {
    if (typeof this.store?.episodeList !== 'function') return [];
    return this.store.episodeList(chatKey, { last: last * 3 }).filter((item) => !item.empty).slice(-last);
  }

  /** 某几轮的完整原文（旧对话回查）。 */
  historyEpisodes({ chatKey, from, to } = {}) {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, episodes: [], error: '没有指定会话' };
    if (typeof this.store?.episodeText !== 'function') return { ok: false, episodes: [], rows: [], error: '当前存储没有轮次索引' };
    const rows = this.store.episodeText(key, { from, to });
    return { ok: true, chatKey: key, count: rows.length, rows };
  }

  /** 关键词检索旧对话。 */
  historySearch({ chatKey, query = '', limit = 8 } = {}) {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, hits: [], error: '没有指定会话' };
    if (typeof this.store?.searchChatLog !== 'function') return { ok: false, hits: [], error: '当前存储没有聊天记录检索' };
    const hits = this.store.searchChatLog(key, { query, limit: Math.min(Math.max(Number(limit) || 8, 1), 30) });
    // 命中项带上它所在那一轮的摘要：搜索只匹配原文，但摘要能帮你快速判断「是不是这段」。
    if (hits.length && typeof this.store?.episodeList === 'function') {
      const index = new Map(
        (this.store.episodeList(key, { last: 200 }) || []).map((item) => [Number(item.episode), item.summary ?? '']),
      );
      for (const hit of hits) hit.summary = index.get(Number(hit.episode)) ?? '';
    }
    return { ok: true, chatKey: key, count: hits.length, hits };
  }

  /**
   * 轮次目录：每轮的时间、谁在场、说了几句。
   *
   * 只有「最近 N 轮」的话，聊天一长模型就永远看不到最早的对话，所以带上了往前翻的能力：
   * `before` 取这个轮次号之前的 N 轮，`from`/`to` 取区间（`from: 1` 就是从最开始看）。
   */
  historyIndex({ chatKey, last = 10, before, from, to } = {}) {
    const key = chatKey || this.currentChatKey || '';
    if (!key) return { ok: false, episodes: [], error: '没有指定会话' };
    if (typeof this.store?.episodeList !== 'function') return { ok: false, episodes: [], error: '当前存储没有轮次索引' };
    const size = Math.min(Math.max(Number(last) || 10, 1), 50);
    const episodes = this.store.episodeList(key, { last: size, before, from, to });
    // 让模型知道「一共有多少轮、这次看到的是哪一段」，否则它没法判断还有没有更早的。
    const all = this.store.episodeList(key, { last: 0 }) || [];
    const total = all.length;
    const first = total ? Number(all[0].episode) : 0;
    const latest = total ? Number(all[total - 1].episode) : 0;
    return { ok: true, chatKey: key, count: episodes.length, total, first, latest, episodes };
  }

  /** 收到消息后的「观望」：重置停顿计时，等到没人再说话才做一次参与判断。 */
  queueWave(msg, decision = {}) {
    if (this.switching) return;
    const key = msg.chatKey;
    const chat = this.chatState(key);
    const cfg = this.config.talk;
    const now = Date.now();
    // 已经在轮次里：对方是在接着跟你说话，不需要再等「一波结束」，短停顿就接上。
    const inRound = chat.phase === 'engage' && now < chat.engageUntil;
    if (!inRound) {
      chat.phase = 'observe';
      chat.rounds = 0;
    }
    // @、引用、名字、关键词等「一定醒」的直接唤醒不占频率名额，与设置页文案一致。
    if (!decision.direct) this.noteWake(chat, now, cfg);
    chat.sleepUntil = 0;
    chat.lastWakeReason = decision.reason ?? '';
    this.pendingMsg.set(key, msg);
    // 已经在轮次里（刚说完、对方接着聊）→ 短停顿；补一句话（absorb）仍按正常的观察时长，
    // 免得把「等他说完」变成「抢话」。
    const continuing = Boolean(decision.engaged);
    const delay = inRound || continuing ? 800 : decision.direct ? cfg.onMentionObserveMs : cfg.observeMs;
    const previous = this.burstTimers.get(key);
    if (previous) clearTimeout(previous);
    const handle = setTimeout(() => {
      this.burstTimers.delete(key);
      this.engage(key).catch((error) => this.log('error', `判断要不要接话失败：${error?.message ?? error}`));
    }, delay);
    if (typeof handle.unref === 'function') handle.unref();
    this.burstTimers.set(key, handle);
  }

  /** 停顿到点：叫模型判断接不接话（叫它时顺便回复），接了就开一个轮次窗口。 */
  async engage(chatKey) {
    if (this.switching) return null;
    const epoch = this.channelEpoch;
    const cfg = this.config.talk;
    const chat = this.chatState(chatKey);
    const msg = this.pendingMsg.get(chatKey);
    this.pendingMsg.delete(chatKey);
    if (!msg || this.stopped) return null;

    const reason = chat.lastWakeReason || '参与聊天';
    const direct = cfg.atMention && (
      msg.atSelf || quoteIsSelf(msg.quote, { selfName: this.config.persona?.name ?? '' }) || /@|关键词|名字|引用/.test(reason)
    );
    const before = chat.lastReplyAt;
    // 轮次在长回合结束后开：说到了话就进 engage（只用于「刚聊完的人接着说话」窗口），没说话就收掉这一轮。
    this.log('debug', `${chatKey} 停顿后判断是否接话（${reason}）`);
    // 长回合：模型在这个 turn 里用 qq_say 发言、qq_wait_for_messages 听、qq_sleep 退场。
    await this.startTurn(chatKey, msg, { reason, direct });
    if (this.switching || epoch !== this.channelEpoch) return null;
    const spoke = chat.lastReplyAt > before;
    const live = this.liveState(chatKey);
    if (live.slept || live.muted) {
      // qq_sleep / 被叫安静已经负责收尾并设好沉睡阶段；不能再按“没接话”覆盖回 observe/engage。
      this.log('debug', `${chatKey} 长回合已退场或安静，保留沉睡状态`);
    } else if (spoke) {
      chat.phase = 'engage';
      chat.engageUntil = Date.now() + cfg.engageWindowMs;
      chat.noAction = 0;
      this.log('debug', `${chatKey} 进入会话，窗口 ${Math.round(cfg.engageWindowMs / 1000)}s`);
    } else {
      // 叫醒了却没开口：这一轮不占窗口，直接收掉（记录里标 empty，检索时跳过）。
      this.closeEpisode(chatKey, '没接话', 'no-reply');
      chat.phase = 'observe';
    }
    return spoke;
  }

  /**
   * 开一个长回合：把唤醒包投进会话，等模型自己用工具收发，直到它退场或超时。
   *
   * 和旧路径的区别：旧路径是「问一句 → 生成一次 → turn 结束统一发」；
   * 这里是「醒 → 用 qq_say 说 → qq_wait_for_messages 听 → 再说 → qq_sleep 退场」，
   * 一个 turn 覆盖整段对话：没有时间上限，只由模型调 qq_sleep 退场（另有一个硬性安全上限防死循环）。
   */
  async startTurn(chatKey, msg, { reason = '', direct = false, images: presetImages = null, note = '' } = {}) {
    if (this.switching) return { skipped: true, switching: true, reason: '账号切换中' };
    const chat = this.chatState(chatKey);
    // 同一时刻只允许一个长回合（跨会话也算）：别处来的新消息先排队，等这个回合退场后再判。
    if (this.activeTurn) {
      this.log('debug', `${chatKey} 已有会话在进行（${this.activeTurn.chatKey}），这条先排队`);
      return { joined: true };
    }
    if (this.busy.has(chatKey)) {
      this.log('debug', `${chatKey} 已经在长回合里，这条消息进收件箱`);
      return { joined: true };
    }
    const live = this.liveState(chatKey);
    // 回合从触发它的那条入站消息到达时开始；否则“晚安/拜拜”等本轮消息的 receivedAt 会早于 startedAt，被误判成上一轮。
    const wakeReceivedAt = Number(msg?.receivedAt);
    Object.assign(live, { open: true, startedAt: Number.isFinite(wakeReceivedAt) && wakeReceivedAt > 0 ? wakeReceivedAt : Date.now(), said: 0, reason, observations: 0, quietAtSeq: -1, slept: false, waits: 0, stickerSent: false, stickerCount: 0, muted: false, exitRequest: null });
    // 安静期间不该被叫醒：muteChat() 已经把 phase 改成 sleep，这里再兜一层，
    // 免得「安静」和「刚起来的回合」撞在一起又发一条。
    if (chat.mutedUntil && Date.now() < chat.mutedUntil) {
      this.log('debug', `${chatKey} 还在安静期（${Math.ceil((chat.mutedUntil - Date.now()) / 60000)} 分钟），这一轮不开`);
      live.open = false;
      return { skipped: true, muted: true };
    }
    // 这一轮是在跟谁说话：记下来，对方紧接着回复时才算「同一个对话」。
    chat.lastPeer = String(msg?.nickname ?? '') || chat.title || '';
    this.busy.add(chatKey);
    this.activeTurn = { chatKey, startedAt: Date.now() };
    this.currentChatKey = chatKey;
    const epoch = this.channelEpoch;
    const session = (() => { try { return this.getSessionChat?.() ?? null; } catch { return null; } })();
    const started = Date.now();
    const route = this.resolveModel();
    try {
      if (!session || typeof session.ask !== 'function') throw new Error('没有会话层');
      // 会话只吃文本：带图的消息先用直连模型看一眼，把描述写进唤醒包。
      // presetImages 给自检用（直接给附件引用，跳过截屏）。
      const imageNote = Array.isArray(presetImages) && presetImages.length
        ? await this.describeImages(presetImages)
        : await this.inboundImageNote(msg);
      const quoteImageNote = await this.inboundQuoteImageNote(msg);
      const packet = this.wakePacket(chatKey, msg, imageNote, quoteImageNote)
        // 「主动找话题」这类没有真人消息的唤醒，需要额外说明为什么醒。
        + (note ? `\n\n【这次为什么醒】${note}` : '');
      this.log('debug', `${chatKey} 唤醒（${reason}），进入长回合（只由 qq_sleep 结束）`);
      const result = await session.ask(chatKey, packet, {
        provider: route.provider,
        model: route.model,
        persona: this.config?.persona?.prompt ?? '',
        systemPrompt: this.config?.persona?.systemPrompt ?? '',
        packetAt: started,
      });
      if (this.switching || epoch !== this.channelEpoch) return { ok: false, switching: true, reason: '账号切换中，旧回合停止收尾' };
      if (result?.stale) {
        // 唤醒包没投出去（上一回合还占着，或等空闲等到包都过期了）：不发言，
        // 隔两秒用当时最新的一条消息重新唤醒，重新生成一个新鲜的包。
        const latest = this.pendingMsg.get(chatKey) || msg;
        this.log('warn', `${chatKey} ${result.error}；2 秒后用最新消息重新唤醒`);
        const retry = setTimeout(() => {
          if (this.stopped || this.switching || epoch !== this.channelEpoch) return;
          this.queueWave(latest, { reason: '上一次唤醒已过期，重新唤醒' });
        }, 2_000);
        retry.unref?.();
        return { ok: false, stale: true, ms: Date.now() - started };
      }
      if (!live.said && !live.slept) {
        // 没调 qq_say 就是「这一轮不说话」——**绝不**把模型最后那段文本当发言发出去。
        // 兜底直发曾经把「我插不上，这轮就不出声了」「这轮不接话。」这类自我判断发进群里
        // （2.6.6 的真实事故），换多少正则都堵不干净：文本输出和发言本来就是两件事。
        const raw = String(result?.text ?? '').trim();
        if (raw) {
          this.log('debug', `${chatKey} 模型只写了文本、没调 qq_say，这一轮不发：${raw.slice(0, 30).replace(/\s+/g, ' ')}`);
        }
        this.closeEpisode(chatKey, '没接话', 'no-reply');
      }
      this.log('info', `${chatKey} 长回合结束：说了 ${live.said} 次${live.slept ? '，已退场' : ''}，${Math.round((Date.now() - started) / 1000)}s`);
      return { ok: Boolean(result?.ok), said: live.said, slept: live.slept, ms: Date.now() - started, session: result?.session };
    } catch (error) {
      // 唯一约定：只在长回合里由模型调用 qq_say 才算发言。回合自己失败就这一轮不说话，
      // **不再**回退到「把模型文本直接发出去」——那条老路正是错发旁白与自我判断的来源。
      this.log('warn', `${chatKey} 长回合失败（${error?.message ?? error}）：这一轮不说话`);
      return { ok: false, error: String(error?.message ?? error) };
    } finally {
      // 账号切换后 resetRuntime() 已换了时代；旧回合的 finally 不能再清掉新账号上的同名聊天。
      if (epoch === this.channelEpoch) {
        live.open = false;
        this.busy.delete(chatKey);
        if (this.activeTurn?.chatKey === chatKey) this.activeTurn = null;
        if (!chat.lastReplyAt && !live.slept) this.closeEpisode(chatKey, '没接话', 'no-reply');
      }
    }
  }

  nextSleepUntil(now = Date.now()) {
    const cfg = this.config.talk;
    if (!cfg.sleepMaxMs) return 0;
    const min = Math.max(0, cfg.sleepMinMs);
    const max = Math.max(min, cfg.sleepMaxMs);
    return now + min + Math.floor(Math.random() * (max - min + 1));
  }

  /** 每 20 秒扫一遍：群里 5 分钟（私聊 2 分钟）没人说话就进入沉睡。 */
  tickChats(now = Date.now()) {
    if (this.switching) return;
    const cfg = this.config.talk;
    for (const [key, chat] of this.chats) {
      const quietMs = key.startsWith('g:') ? cfg.preSleepWaitMs : cfg.privateQuietMs;
      const idle = now - (chat.lastMessageAt || 0);
      // 已经睡着的会话也可能还有一轮没收尾（比如被叫醒后只是闲聊了几句）。
      if (chat.phase === 'sleep') {
        if (chat.episodeOpen && chat.lastMessageAt && idle >= quietMs) this.closeEpisode(key, '静默');
        continue;
      }
      const silence = now - (chat.lastMessageAt || 0);
      if (chat.lastMessageAt && silence >= quietMs) {
        chat.phase = 'sleep';
        chat.rounds = 0;
        chat.sleepUntil = this.nextSleepUntil(now);
        this.closeEpisode(key, '静默');
        this.log('debug', `${key} 安静 ${Math.round(silence / 1000)}s，进入沉睡`);
      }
    }
    this.closeStaleEpisodes(now);
  }

  dispose() {
    for (const timer of this.burstTimers.values()) clearTimeout(timer);
    this.burstTimers.clear();
    this.pendingMsg.clear();
    for (const set of this.waiters.values()) for (const poke of [...set]) poke();
    this.waiters.clear();
    this.inbox.clear();
    this.live.clear();
  }

  /* -------------------------------- stickers ------------------------------- */

  /** Local retrieval: score the enabled library against the tail of the conversation. */
  stickerCandidates(chat, limit = this.config.sticker?.maxCandidates ?? 8) {
    const items = (this.store?.listStickers?.() ?? []).filter((item) => item.enabled !== false && item.fp);
    if (items.length === 0) return [];
    const context = (chat?.messages ?? [])
      .slice(-6)
      .map((entry) => String(entry.text ?? ''))
      .join(' ')
      .toLowerCase();
    const now = Date.now();
    const scored = items.map((item) => {
      let score = 0;
      const words = [item.title, item.mood, ...(item.tags ?? []), ...(item.contexts ?? []), item.desc].filter(Boolean);
      for (const word of words) {
        const token = String(word).toLowerCase();
        if (token.length >= 2 && context.includes(token)) score += 6;
        for (const piece of token.split(/[，,、。；;/\s]+/)) {
          if (piece.length >= 2 && context.includes(piece)) score += 3;
        }
      }
      if (item.lastUsedAt) {
        const age = now - Number(item.lastUsedAt);
        if (age < 600_000) score -= 20;
        else if (age < 3600_000) score -= 6;
      }
      score -= Math.min(6, Number(item.uses) || 0);
      score += Math.random() * 2; // ties break differently each time, so it does not loop on one pick
      return { item, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, limit)).map((entry) => entry.item);
  }

  /** Keyword search over the library, for the `qq_sticker_list` tool. */
  stickerSearch(query, limit = 6) {
    const items = (this.store?.listStickers?.() ?? []).filter((item) => item.enabled !== false && item.fp);
    if (items.length === 0) return [];
    const tokens = String(query ?? '')
      .toLowerCase()
      .split(/[\s,，、;；/]+/)
      .filter((token) => token.length >= 1);
    const now = Date.now();
    const scored = items.map((item) => {
      let score = 0;
      const words = [item.title, item.panelTitle, item.mood, item.desc, ...(item.tags ?? []), ...(item.contexts ?? [])]
        .filter(Boolean)
        .map((word) => String(word).toLowerCase());
      for (const token of tokens) {
        for (const word of words) {
          if (word.includes(token)) score += 5;
        }
      }
      if (item.lastUsedAt) {
        const age = now - Number(item.lastUsedAt);
        if (age < 600_000) score -= 20;
        else if (age < 3600_000) score -= 6;
      }
      score -= Math.min(6, Number(item.uses) || 0);
      score += Math.random();
      return { item, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, limit)).map((entry) => entry.item);
  }

  /** Short library entry as the tool returns it (the long `contexts` list stays out). */
  stickerBrief(item) {
    return {
      id: item.hash,
      title: item.title || item.hash,
      desc: item.desc || '',
      mood: item.mood || '',
      tags: (item.tags ?? []).slice(0, 4),
    };
  }

  /**
   * Body of the `qq_sticker_list` tool.
   * @returns {{total: number, items: Array<object>, note?: string}}
   */
  stickerToolList({ query = '', limit = 6 } = {}) {
    const all = (this.store?.listStickers?.() ?? []).filter((item) => item.enabled !== false && item.fp);
    if (all.length === 0) return { total: 0, items: [], note: '表情库是空的，先让用户在设置页点「同步收藏表情」。' };
    if (!this.config.sticker?.enabled) return { total: all.length, items: [], note: '发表情包总开关关着，现在不发。' };
    const count = Math.max(1, Math.min(12, Math.round(Number(limit) || 6)));
    const picked = this.stickerSearch(query, count);
    return { total: all.length, items: picked.map((item) => this.stickerBrief(item)), query: String(query ?? '') };
  }

  /**
   * Body of the `qq_sticker_send` tool: sends one library sticker into the chat being answered.
   * @returns {Promise<{ok: boolean, title?: string, error?: string}>}
   */
  async stickerToolSend({ id = '', title = '' } = {}) {
    const key = this.currentChatKey;
    if (!key) return { ok: false, error: '当前没有正在回复的 QQ 会话，先等有人说话' };
    if (!this.config.sticker?.enabled) return { ok: false, error: '发表情包总开关关着' };
    const live = this.liveState(key);
    // 一轮的额度按张数算：长回合能聊十几分钟，只给一张等于整晚不发表情（2026-11-27 实测 37 句里只发了 1 张）。
    const perTurn = Math.max(1, Math.min(8, Math.round(Number(this.config.sticker?.maxPerTurn) || 3)));
    if ((live.stickerCount ?? 0) >= perTurn) return { ok: false, error: `这一轮已经发过 ${perTurn} 张了，够了，别连着发` };
    const items = (this.store?.listStickers?.() ?? []).filter((item) => item.enabled !== false && item.fp);
    const wanted = String(id ?? '').trim().toLowerCase();
    let sticker = wanted ? items.find((item) => String(item.hash).toLowerCase() === wanted) : null;
    if (!sticker && wanted) sticker = items.find((item) => String(item.hash).toLowerCase().startsWith(wanted)) ?? null;
    if (!sticker && title) sticker = items.find((item) => String(item.title ?? '') === String(title)) ?? null;
    if (!sticker) return { ok: false, error: `表情库里没有这张表情（id=${id || title || '空'}），先用 qq_sticker_list 查一下` };
    const details = {};
    const sent = await this.sendSticker(key, sticker, { dryRun: this.config.debug?.dryRun === true, details });
    this.turnStickerSent = this.turnStickerSent || sent;
    if (sent) {
      live.stickerSent = true;
      live.stickerCount = (live.stickerCount ?? 0) + 1;
    }
    if (!sent) {
      return {
        ok: false,
        error: details.error || '发送失败，看日志里的「发送表情失败」',
        code: String(details.code ?? ''),
        retryable: details.retryable !== false,
      };
    }
    const uncertain = details.delivery === 'uncertain';
    const result = { ok: true, title: sticker.title || sticker.hash, id: sticker.hash, delivery: details.delivery || 'sent', uncertain };
    if (uncertain) result.warning = details.warning || details.error || '已点击发送，但无法确认是否送达；请勿重复发送';
    return result;
  }

  /**
   * Body of the `qq_sticker_collect` tool: 把对方刚发来的一张图/表情收进自己的表情库。
   * 走 QQ 右键菜单「添加到表情」（InvokePattern 点击），随后**以「我的收藏」面板为准**判定成功：
   * QQ 把收藏图写到磁盘是懒的（实测能晚好几分钟），所以不等文件，直接扫面板并与库比对。
   * 手动补收时（没有进行中的回合）回退到「QQ 窗口当前打开的会话」。
   */
  async stickerToolCollect({ messageId = '', preferClick = true, index = 0, force = false } = {}) {
    const key = this.currentChatKey || this.activeChatKey?.() || '';
    if (!key) return { ok: false, error: '当前没有正在回复的 QQ 会话，先等有人说话' };
    if (!this.client?.collectSticker) return { ok: false, error: 'QQNT 驱动没连上，先连上再收藏' };
    const chat = this.chatState(key);
    const bound = this.chatIdentityFromKey(key);
    const chatTarget = bound?.target || String(chat.title ?? '');
    const chatKind = bound?.chatType || '';
    const now = Date.now();
    /* force 只给调试路由用（body.force），模型永远拿不到：跳过失败冷却，方便连续试不同图。 */
    if (!force && chat.collectBlockedUntil && now < chat.collectBlockedUntil) {
      const wait = Math.ceil((chat.collectBlockedUntil - now) / 1000);
      return { ok: false, error: `收藏先缓一缓（${wait} 秒后再试）：${chat.collectBlockedReason || '上次没成功'}` };
    }
    let rows = (chat.messages ?? []).filter((entry) => !entry.fromSelf && entry.kind === 'image');
    /* 手动补收 / 刚重载：内存里还没有历史行，直接向驱动要一屏，按 dir 过滤掉自己发的。 */
    if (!rows.length) {
      try {
        const timeline = await this.client.readTimeline?.({ limit: 30, target: chatTarget, chatType: chatKind });
        rows = (timeline?.items ?? []).filter(
          (entry) => entry.kind === 'image' && entry.dir !== 'out' && Number(entry.y) > 0,
        );
      } catch {
        /* 读不到就按「没看到图」处理，跟原来的行为一致 */
      }
    }
    const wanted = String(messageId ?? '').trim();
    /* index：从最新的图往回数（0=最新，1=上一张），调试/补收时用，避免只能收最新那条。 */
    const at = Math.max(0, Math.min(rows.length - 1, Number(index) || 0));
    const target = wanted
      ? rows.find((entry) => String(entry.messageId ?? '') === wanted)
      : rows[rows.length - 1 - at];
    if (!target) return { ok: false, error: '最近没看到可以收藏的图/表情' };
    let result;
    try {
      /* 成功与否以「我的收藏」面板为准：QQ 把收藏文件写到磁盘是懒的（实测能晚好几分钟），
       * 所以这里只等几秒确认菜单确实被点到，然后立刻扫面板比对。 */
      result = await this.client.collectSticker({
        rowY: Number(target.y) || 0,
        dir: this.store?.stickerDir?.() ?? '',
        waitMs: 4_000,
        preferClick: Boolean(preferClick),
        target: chatTarget,
        chatType: chatKind,
      });
    } catch (error) {
      const code = String(error?.code ?? '');
      if (['target_mismatch', 'context_changed', 'window_changed', 'chat_kind_unknown', 'account_mismatch'].includes(code) || /会话已切换|会话已变化|窗口已变化|账号已切换/.test(String(error?.message ?? ''))) {
        this.log('info', `收藏表情取消：${key}（${error?.message ?? code}）`);
        return { ok: false, error: `收藏失败：${error?.message ?? error}`, code: code || 'context_changed', retryable: true };
      }
      return { ok: false, error: `收藏失败：${error?.message ?? error}` };
    }
    const reason = String(result?.reason ?? '');
    // The chat/window changed while the menu was being opened: nothing was collected from this
    // row. Do not put a failure cool-down on the chat for that (audit A20).
    if (
      ['target_mismatch', 'context_changed', 'window_changed', 'chat_kind_unknown', 'account_mismatch'].includes(String(result?.code ?? '')) ||
      /会话已切换|会话已变化|窗口已变化|账号已切换/.test(reason)
    ) {
      this.log('info', `收藏表情取消：${key}（${reason || result?.code}）`);
      return { ok: false, error: reason || '会话已切换，已取消收藏', code: String(result?.code ?? 'context_changed'), retryable: true };
    }
    /* 「菜单点到了，但没等到文件」是预期中的正常情况（QQ 写盘慢，或这张本来就在收藏里），
     * 只有「菜单里没有这一项」「没定位到图」「窗口」这类才是真失败——那时面板扫描没有意义。 */
    const invoked = result?.added === true || !/没有「|没定位到|没有找到|窗口|没生效/.test(reason);
    if (!invoked) {
      /* 失败分档：菜单里没有这一项 → 10 分钟；定位不到图 → 60 秒；其它 → 2 分钟。
       * 这不是「限额」，是防止模型对着同一张图反复重试；成功路径没有任何次数/间隔限制。 */
      const blockMs = /没有「/.test(reason) ? 600_000 : 60_000;
      chat.collectBlockedUntil = Date.now() + blockMs;
      chat.collectBlockedReason = reason;
      this.log('info', `收藏表情失败：${key}（${reason}，${result?.elapsedMs ?? 0}ms）`);
      return { ok: false, error: reason || '没能点到「添加到表情」' };
    }
    /* 按哈希 + 指纹双重比对：面板条目学会含义后会从 panel:<key> 变成 md5，
     * 只比哈希会把「同一张表情换了个哈希」误当成新收藏。 */
    const beforeItems = this.store.listStickers() ?? [];
    const beforeHashes = new Set(beforeItems.map((entry) => entry.hash));
    const beforeFps = new Set(beforeItems.map((entry) => entry.fp).filter(Boolean));
    let synced = null;
    try {
      synced = await syncStickerLibrary({
        client: this.client,
        store: this.store,
        log: (level, text) => this.log(level, text),
      });
    } catch (error) {
      this.log('warn', `收藏后同步表情库失败：${error?.message ?? error}`);
    }
    const items = this.store.listStickers() ?? [];
    /* 新增的那条就是这一轮收藏进去的（面板按收藏时间排，新条目在前面）。
     * 指纹相同就不算新增——那是同一张表情换了哈希（面板条目 → 磁盘原图）。 */
    const added = items.filter(
      (entry) => !beforeHashes.has(entry.hash) && (!entry.fp || !beforeFps.has(entry.fp)),
    );
    if (!added.length && result?.added !== true) {
      /* 判据是「我的收藏」面板：面板没多出一张，要么这张本来就在收藏里，要么 QQ 没响应。
       * 两种情况对模型都是「别再对着同一张图反复点」，所以文案要把两种可能都说出来。 */
      const why = '点了「添加到表情」，但「我的收藏」里没有新增（这张可能本来就在收藏里；如果你确定没收过它，就是 QQ 这次没响应）';
      chat.collectBlockedUntil = Date.now() + 60_000;
      chat.collectBlockedReason = why;
      this.log('info', `收藏表情没进「我的收藏」：${key}（${result?.elapsedMs ?? 0}ms）`);
      return { ok: false, error: why };
    }
    chat.collectBlockedUntil = 0;
    chat.collectBlockedReason = '';
    const item = added[0] ?? items.find((entry) => entry.hash === result?.hash) ?? null;
    this.log('info', `收藏了一张表情「${item?.title ?? result?.hash}」（面板 ${synced?.panel ?? '?'} 张，${result?.elapsedMs ?? 0}ms）`, { chat: key });
    return {
      ok: true,
      hash: item?.hash ?? result?.hash ?? '',
      title: item?.title ?? '',
      desc: item?.desc ?? '',
      panel: synced?.panel ?? 0,
      elapsedMs: result?.elapsedMs ?? 0,
      via: result?.via ?? '',
      clickVerified: result?.clickVerified === true,
      inLibrary: Boolean(item),
      needsDesc: item ? !item.desc : true,
    };
  }

  /** Splits `[[sticker: id]]` off the model output and resolves it against the candidates. */
  extractSticker(answer, candidates) {
    const text = String(answer ?? '');
    const match = text.match(/\[\[sticker:\s*([0-9a-z]+)\s*\]\]/i);
    if (!match) return { text: text.trim(), sticker: null };
    const id = match[1].toLowerCase();
    const sticker = candidates.find((item) => item.hash === id) ?? null;
    return { text: text.replace(match[0], '').trim(), sticker };
  }

  /**
   * Send one sticker through the same guard as text. Returns true when the click was committed
   * (including "committed but unconfirmed" — never replay that) and false only when the driver
   * proved nothing was clicked. `details` receives the structured outcome for callers that report
   * it to the model.
   */
  async sendSticker(chatKey, sticker, { dryRun = false, details = null, epoch = null } = {}) {
    const info = details && typeof details === 'object' ? details : {};
    const refuse = (code, error, extra = {}) => {
      Object.assign(info, { delivery: 'not_sent', clicked: false, confirmed: null, error, code, retryable: true, warnings: [], ...extra });
      return false;
    };
    if (!sticker) return false;
    if (dryRun) {
      this.log("sticker", `（演练）会发一张表情「${sticker.title || sticker.hash}」`, { chat: chatKey, dryRun: true });
      return false;
    }
    const bound = this.chatIdentityFromKey(chatKey);
    const target = bound?.target || String(this.chatState(chatKey)?.title ?? '');
    const chatType = bound?.chatType || (String(chatKey).startsWith('p:') ? 'private' : 'group');
    if (!this.client?.sendSticker) {
      this.log("warn", "表情发送不可用（驱动未连接）");
      return refuse('no_transport', '表情发送不可用（驱动未连接）', { retryable: false });
    }
    const origin = this.accountContext();
    const startEpoch = Number.isFinite(Number(epoch)) ? Number(epoch) : this.channelEpoch;
    if (this.switching) return refuse('account_switching', '账号切换中，暂不发送');
    if (!this.accountContextValid(origin) || startEpoch !== this.channelEpoch) {
      this.noteAccountDiscard('表情发送');
      return refuse('channel_changed', '账号已切换，表情未发送', { retryable: false });
    }
    const guard = await this.resolveSendGuard(chatKey, { target, chatType });
    if (!guard.ok) {
      this.log('warn', `表情「${sticker.title || sticker.hash}」没发：${guard.error}`);
      return refuse(guard.code, guard.error);
    }
    if (!this.accountStillCurrent(origin) || startEpoch !== this.channelEpoch) {
      this.noteAccountDiscard('表情发送');
      return refuse('channel_changed', '账号已切换，表情未发送', { retryable: false });
    }
    const title = sticker.title || sticker.hash;
    const payload = { hash: sticker.hash, title: sticker.title, fp: sticker.fp, target: guard.target, chatType: guard.chatType || chatType };
    const before = await this.pictureCount(chatKey);
    let outcome = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let raw = null;
      let thrown = null;
      try {
        raw = await this.client.sendSticker(payload);
      } catch (error) {
        thrown = error;
      }
      outcome = this.normalizeStickerOutcome(raw, thrown, { target: guard.target });
      if (outcome.delivery !== 'not_sent') break;
      // Only a proven "the panel was never clicked" may be retried once. An uncertain click must
      // never be replayed: the sticker may already be in the chat (audit A16).
      if (attempt === 0 && outcome.retryable) {
        this.log('warn', `表情「${title}」第一次点击失败：${outcome.error}，重试一次`);
        continue;
      }
      break;
    }
    const baseOutcome = outcome ?? { delivery: 'not_sent', clicked: false, error: '发送表情失败', code: '', retryable: false };
    if (baseOutcome.delivery === 'not_sent') {
      this.store.bumpStat('errors');
      this.log('error', `发送表情失败：${baseOutcome.error}`);
      Object.assign(info, {
        delivery: 'not_sent',
        clicked: baseOutcome.clicked === true,
        confirmed: null,
        error: baseOutcome.error,
        code: baseOutcome.code,
        retryable: baseOutcome.retryable !== false,
        warnings: [],
      });
      return false;
    }
    if (!this.accountStillCurrent(origin) || startEpoch !== this.channelEpoch) {
      // Account switched while clicking: do not record this on the new account's state. The click
      // happened on the old channel; report uncertain so the caller never replays it.
      this.noteAccountDiscard('表情发送状态');
      Object.assign(info, {
        delivery: 'uncertain',
        clicked: true,
        confirmed: null,
        error: '账号在发送表情期间切换，无法确认结果；请勿重复发送',
        code: 'channel_changed',
        retryable: false,
        warnings: ['账号切换发生在表情点击之后'],
      });
      return true;
    }
    // Click confirmed (or possibly confirmed): the picture may just render late. Wait; never re-click.
    const visible = await this.waitPictureCount(before, 6000, chatKey);
    let delivery = baseOutcome.delivery;
    let confirmed = null;
    let errorText = '';
    let code = baseOutcome.code;
    if (visible === true) {
      delivery = 'sent';
      confirmed = true;
    } else if (visible === 'changed') {
      delivery = 'uncertain';
      confirmed = false;
      errorText = '等待确认时聊天窗口发生变化，无法确认表情是否发出；请勿重复发送';
      code = 'context_changed';
    } else if (visible === 'unknown') {
      confirmed = null;
      if (delivery === 'uncertain') errorText = baseOutcome.error || '表情已点击但无法确认是否发出；请勿重复发送';
    } else {
      delivery = 'uncertain';
      confirmed = false;
      errorText = baseOutcome.error || '表情已点击发送，但 6 秒内没在聊天记录里看到（可能渲染慢）；不再重发';
      code = code || 'not_confirmed';
    }
    if (!this.accountStillCurrent(origin) || startEpoch !== this.channelEpoch) {
      this.noteAccountDiscard('表情发送状态');
      Object.assign(info, {
        delivery: 'uncertain',
        clicked: true,
        confirmed: null,
        error: '账号在确认表情送达期间切换，无法确认结果；请勿重复发送',
        code: 'channel_changed',
        retryable: false,
        warnings: ['账号切换发生在表情确认之后'],
      });
      return true;
    }
    this.store.noteStickerSent(sticker.hash);
    this.store.noteStickerChat(chatKey);
    this.store.bumpStat('stickers');
    if (visible === true) this.log('sticker', `发了一张表情「${title}」`, { chat: chatKey });
    else if (visible === 'unknown') this.log('sticker', `发了一张表情「${title}」（聊天记录暂无法核验）`, { chat: chatKey });
    else this.log('warn', `表情「${title}」已点击发送，但 6 秒内没在聊天记录里看到（可能渲染慢）；不再重发`, { chat: chatKey });
    const warnings = [];
    let warningText = '';
    if (delivery === 'uncertain') {
      warningText = /请勿重复发送/.test(errorText) ? errorText : `${errorText || '表情可能已发出，但无法确认'}；请勿重复发送`;
      warnings.push(warningText);
    }
    Object.assign(info, { delivery, clicked: true, confirmed, error: errorText || warningText, warning: warningText, code: delivery === 'uncertain' ? code : baseOutcome.code, retryable: false, warnings });
    return true;
  }

  /** 聊天记录里「图和表情」的条数，用来确认表情真的发出去了。-2 = 会话/连接已变化。 */
  async pictureCount(chatKey = '') {
    try {
      if (!this.client?.readTimeline) return -1;
      const options = { limit: 40 };
      const bound = this.chatIdentityFromKey(chatKey);
      if (bound?.target) {
        options.target = bound.target;
        options.chatType = bound.chatType;
      }
      const { items } = await this.client.readTimeline(options);
      return items.filter((item) => item && item.self && (item.kind === 'image' || item.kind === 'face' || item.rect)).length;
    } catch (error) {
      const code = String(error?.code ?? '');
      if (['target_mismatch', 'context_changed', 'target_changed', 'link_changed', 'no_chat'].includes(code)) return -2;
      if (/会话.*(变化|切换|不一致)|窗口.*(变化|切换)/.test(String(error?.message ?? ''))) return -2;
      return -1;
    }
  }

  /**
   * 等聊天记录里多出一张「我发的图/表情」。
   * true=看到；false=超时没看到；'unknown'=通道不支持核验；'changed'=等待期间会话/窗口变了。
   */
  async waitPictureCount(before, timeoutMs = 3000, chatKey = '') {
    if (before === -2) return 'changed';
    if (before < 0) return 'unknown';
    const deadline = Date.now() + Math.max(600, timeoutMs);
    while (Date.now() < deadline) {
      const now = await this.pictureCount(chatKey);
      if (now === -2) return 'changed';
      if (now < 0) return 'unknown';
      if (now > before) return true;
      await sleep(300);
    }
    return false;
  }

  /**
   * 唯一的发送出口：文本按句拆条、条间随机停顿，最后补一张表情。
   * 聊天回复、定时任务、自检都走这里——统计、聊天历史和日志只有一份实现。
   */
  async deliver({
    chatKey,
    chat,
    chatType,
    target,
    groupId = '',
    parts = [],
    sticker = null,
    atUserId = '',
    reason = '',
    dryRun = false,
    extraStat = '',
    countRound = true,
    epoch = null,
    account = null,
  }) {
    if (dryRun) {
      const plan = [...parts, sticker ? `+ 表情「${sticker.title || sticker.hash}」` : ''].filter(Boolean).join(' ');
      this.log('reply', `（演练）${plan}`, { chat: chatKey, dryRun: true, reason });
      return { sent: 0, drilled: true };
    }
    if (!this.client) {
      this.log('error', '尚未连接 QQ 后端，无法发送');
      return { sent: 0, error: '未连接 QQ' };
    }
    const origin = account ?? this.accountContext();
    if (!this.accountStillCurrent(origin) || (Number.isFinite(Number(epoch)) && Number(epoch) !== this.channelEpoch)) {
      this.noteAccountDiscard('定时任务发送');
      return { sent: 0, sticker: false, delivery: 'not_sent', uncertain: false, error: '账号已切换，任务已丢弃', code: 'account_changed' };
    }
    const startEpoch = Number.isFinite(Number(epoch)) ? Number(epoch) : this.channelEpoch;
    let sent = 0;
    const warnings = [];
    let delivery = 'sent';
    let errorText = '';
    let errorCode = '';
    let confirmedAll = true;
    let confirmedKnown = false;
    // 真要开口了才开一轮；空回复（[SKIP]）和只发一张表情也不单独占轮次边界。
    const speaks = parts.length > 0 || Boolean(sticker);
    if (speaks && !this.chatState(chatKey).episodeOpen) this.startEpisode(chatKey);
    for (const [index, part] of parts.entries()) {
      const outcome = await this.sendTextGuarded({
        chatKey,
        target: target || '',
        chatType,
        text: part,
        options: { at: atUserId && index === 0 ? atUserId : undefined },
        epoch: startEpoch,
      });
      if (outcome.stale) {
        // Old-channel result while the account switched: do not record it on the new account.
        delivery = outcome.delivery === 'not_sent' && sent === 0 ? 'not_sent' : 'uncertain';
        if (!errorText) {
          errorText = outcome.error || '账号切换期间发送，结果不再属于当前账号';
          errorCode = outcome.code || 'channel_changed';
        }
        break;
      }
      if (!this.accountStillCurrent(origin)) {
        // The result raced with an account switch between sendTextGuarded resolving and this write.
        this.noteAccountDiscard('定时任务发送结果');
        delivery = outcome.delivery === 'not_sent' && sent === 0 ? 'not_sent' : 'uncertain';
        if (!errorText) {
          errorText = '账号已切换，发送结果未记入新账号';
          errorCode = 'channel_changed';
        }
        break;
      }
      if (outcome.delivery === 'not_sent') {
        this.store.bumpStat('errors');
        this.log('error', `发送失败：${outcome.error}`);
        if (!errorText) {
          errorText = outcome.error;
          errorCode = outcome.code;
        }
        if (sent === 0) delivery = 'not_sent';
        break;
      }
      sent += 1;
      if (extraStat) this.store.bumpStat(extraStat);
      if (chat) this.deliverStats(chatKey, chat, { chatType, target, groupId, text: part, reason, countRound });
      for (const warning of outcome.warnings ?? []) {
        if (warning && !warnings.includes(warning)) warnings.push(warning);
      }
      if (outcome.encodeReplaced && !warnings.some((line) => line.includes('GBK'))) {
        warnings.push(`第 ${index + 1} 条含 GBK 无法表示的字符，已按编码后的实际文本发出`);
      }
      if (outcome.confirmed === false) {
        confirmedAll = false;
        confirmedKnown = true;
      } else if (outcome.confirmed === true) {
        confirmedKnown = true;
      }
      if (outcome.delivery === 'uncertain') {
        delivery = 'uncertain';
        if (!errorText) {
          errorText = outcome.error || '消息已提交但无法确认送达；请勿重复发送';
          errorCode = outcome.code || 'send_uncertain';
        }
        break;
      }
    }
    let stickerDelivery = '';
    if (sticker) {
      const details = {};
      const clicked = await this.sendSticker(chatKey, sticker, { details, epoch: startEpoch });
      stickerDelivery = details.delivery || (clicked ? 'sent' : 'not_sent');
      for (const warning of details.warnings ?? []) {
        if (warning && !warnings.includes(warning)) warnings.push(warning);
      }
      if (details.delivery === 'uncertain') {
        delivery = 'uncertain';
        if (!errorText) {
          errorText = details.error || '表情已点击发送但无法确认是否送达；请勿重复发送';
          errorCode = details.code || 'sticker_uncertain';
        }
      } else if (!clicked && sent === 0) {
        delivery = 'not_sent';
        if (!errorText) {
          errorText = details.error || '表情发送失败';
          errorCode = details.code || 'sticker_failed';
        }
      }
    }
    const result = { sent, sticker: Boolean(sticker), delivery, uncertain: delivery === 'uncertain' };
    if (warnings.length) result.warnings = warnings;
    if (errorText) result.error = errorText;
    if (errorCode) result.code = errorCode;
    if (confirmedKnown) result.confirmed = confirmedAll;
    if (stickerDelivery) result.stickerDelivery = stickerDelivery;
    return result;
  }

  /**
   * Feed a synthetic message through the pipeline; never sends when dryRun.
   *
   * Defaults follow whatever chat QQ has open (the test chat when nothing is open),
   * so a self-test never invents a session for a fake group.
   */
  async simulate({ text, nickname = '测试群友', userId = '10001', chatType = '', groupId = '', images = [] }) {
    const status = this.client?.status?.() ?? {};
    const open = String(status.chat || this.config.qqnt?.testChat || '测试会话');
    const openKind = status.chatKind === 'private' || status.mode === 'test' ? 'private' : 'group';
    const type = chatType === 'group' || chatType === 'private' ? chatType : openKind;
    const group = type === 'group' ? String(groupId || open) : '';
    const target = type === 'group' ? group : String(userId === '10001' ? open : userId);
    const key = type === 'group' ? `g:${group}` : `p:${target}`;
    const chat = this.chatState(key);
    const msg = {
      chatKey: key,
      chatType: type,
      groupId: group,
      userId: String(userId),
      nickname: String(nickname),
      text: String(text ?? ''),
      target,
      messageId: '',
      atSelf: type === 'private',
      replyId: '',
      receivedAt: Date.now(),
      self: this.store.state.bot.selfId,
    };
    chat.messages.push({ ...msg, fromSelf: false });
    chat.lastMessageAt = Date.now();
    const decision = this.decide(msg, { state: chat });
    const result = { decision, simulated: true };
    if (!decision.reply) return result;
    // Mirror the live path so 演练 shows exactly what would be sent. Sticker choice is the
    // model: it decides through the sticker tools now; no gate and no per-turn sticker text.
    this.currentChatKey = key;
    this.turnStickerSent = false;
    const system = this.buildSystemPrompt(msg);
    const prompt = this.buildUserPrompt(chat, msg);
    try {
      const { text: raw } = await this.generate({
        key: msg.chatKey,
        system,
        prompt,
        input: `${msg.nickname}：${msg.text || '（非文本消息）'}`,
        candidates: [],
        images: Array.isArray(images) ? images : [],
        chatTitle: msg.target || (msg.chatType === 'group' ? `群 ${msg.groupId}` : msg.nickname),
        // 演练只该「看」，不该「碰」：会话路径上挂着 qq_say / 表情工具，模型一旦调了
        // 就会真的发到 QQ（设置页与文档都承诺干跑不发）。所以演练固定走直连模型，
        // 既不注册会话工具，也不会把动作变成真实消息。
        preferDirect: true,
      });
      const parsed = this.extractSticker(raw, []);
      result.answer = parsed.text;
      // 演练只回答「会不会接、会说什么」。真正的发送（含发几条）只发生在长回合里，
      // 由模型调 qq_say 决定；这里固定走直连模型（见上面的 preferDirect），没有工具可用。
      if (this.turnStickerSent) result.sticker = { viaTool: true };
    } catch (error) {
      result.error = error?.message ?? String(error);
    }
    return result;
  }

  /** Send one message straight to a chat, bypassing the auto-reply policy. */
  async say({ chatType = 'group', target, text, at, replyId, account = null }) {
    if (!this.client) throw new Error('尚未连接 QQ 后端');
    const body = String(text ?? '').trim();
    if (!body) throw new Error('消息内容为空');
    const kind = chatType === 'private' ? 'private' : 'group';
    const wanted = String(target ?? '').trim();
    if (!wanted) throw new Error('缺少目标会话');
    const chatKey = `${kind === 'group' ? 'g' : 'p'}:${wanted}`;
    const chat = this.chatState(chatKey);
    if (this.switching) throw new Error('账号切换中，暂不发送');
    const origin = account ?? this.accountContext();
    if (!this.accountStillCurrent(origin)) {
      this.noteAccountDiscard('手动发送请求');
      throw Object.assign(new Error('账号已切换，消息未发送'), { code: 'channel_changed', delivery: 'not_sent' });
    }
    const epoch = this.channelEpoch;
    const guard = await this.resolveSendGuard(chatKey, { target: wanted, chatType: kind });
    if (!guard.ok) {
      const live = (() => {
        try {
          return this.client.status?.() ?? {};
        } catch {
          return {};
        }
      })();
      const where = live.chat ? `当前打开的会话是「${live.chat}」` : 'QQ 里没有打开的会话';
      // 手动发送没有会话行可点，只能按 QQ 里显示的会话名核对；不要为了“能发”去猜目标。
      throw new Error(`${guard.error}（${where}；手动发送按 QQ 里显示的会话名称核对，不会自动切会话）`);
    }
    if (!this.accountStillCurrent(origin) || epoch !== this.channelEpoch) {
      this.noteAccountDiscard('手动发送请求');
      throw Object.assign(new Error('账号已切换，消息未发送'), { code: 'channel_changed', delivery: 'not_sent' });
    }
    const outcome = await this.sendTextGuarded({ chatKey, target: wanted, chatType: kind, text: body, options: { at, replyId }, epoch });
    if (outcome.stale) {
      // Account switched while the manual send was in flight: do not record it on the new account.
      if (outcome.delivery === 'not_sent') {
        throw Object.assign(new Error(outcome.error || '账号切换，消息未发出'), { code: outcome.code, delivery: 'not_sent' });
      }
      return {
        ok: true,
        sent: true,
        delivery: 'uncertain',
        uncertain: true,
        confirmed: null,
        warnings: outcome.warnings ?? [],
        target: wanted,
        chat: '',
        error: outcome.error || '发送期间账号已切换，无法确认结果；请勿重复发送',
      };
    }
    if (outcome.delivery === 'not_sent') {
      throw Object.assign(new Error(outcome.error || '发送失败'), { code: outcome.code, delivery: 'not_sent' });
    }
    if (!this.accountStillCurrent(origin) || epoch !== this.channelEpoch) {
      this.noteAccountDiscard('手动发送结果');
      return {
        ok: true,
        sent: true,
        delivery: 'uncertain',
        uncertain: true,
        confirmed: null,
        warnings: outcome.warnings ?? [],
        target: wanted,
        chat: '',
        error: '发送后账号已切换，结果未记入新账号；请勿重复发送',
      };
    }
    if (outcome.delivery === 'uncertain') this.log('warn', `手动发送到「${wanted}」结果不确定：${outcome.error || outcome.code}`);
    this.deliverStats(chatKey, chat, { chatType: kind, target: wanted, groupId: kind === 'group' ? wanted : '', text: body, reason: '手动发送' });
    return {
      ok: true,
      sent: true,
      delivery: outcome.delivery,
      uncertain: outcome.delivery === 'uncertain',
      confirmed: outcome.confirmed ?? null,
      warnings: outcome.warnings ?? [],
      target: wanted,
      chat: outcome.chat || wanted,
      error: outcome.error || '',
    };
  }

  /**
   * 记录一条已发出去的消息（历史 + 统计 + 日志 + 转写），发送通道无关。
   * 自动回复、定时任务、手动发送都走这里，聊天记录才是完整的。
   */
  deliverStats(chatKey, chat, { chatType, target = '', groupId = '', text, reason = '', countRound = true }) {
    this.store.bumpStat('sent');
    chat.messages.push({
      chatKey,
      chatType,
      groupId,
      userId: this.store.state.bot?.selfId ?? '',
      nickname: this.config.persona.name,
      text,
      receivedAt: Date.now(),
      fromSelf: true,
    });
    // 说话就归到某一轮：手动发送没有唤醒流程，也要在轮次里留下痕迹。
    if (!chat.episodeOpen) this.startEpisode(chatKey);
    // 记下「我最后开口的时间」，decide() 用它判断对方是不是在接着跟我聊。
    chat.lastSelfAt = Date.now();
    if (countRound) this.noteEpisodeReply(chatKey, this.config?.persona?.name ?? '');
    else this.noteEpisodeSpeaker(chatKey, this.config?.persona?.name ?? '');
    this.appendTranscript(chatKey, {
      ts: Date.now(),
      at: new Date().toISOString(),
      chat: chatKey,
      chatType: chatType ?? '',
      target: target || '',
      dir: 'out',
      name: this.config.persona?.name || '鱼鱼',
      kind: 'text',
      text: String(text ?? ''),
      reason: reason || '',
      episode: chat.episode || 0,
      episodeAt: chat.episodeAt || 0,
    });
    this.store.saveState();
    this.log('reply', text, { chat: chatKey, reason });
  }

  /* ---------------------------- scheduled tasks --------------------------- */

  /** 任务内容里出现这些词，就说明它要当日天气（不需要额外开关）。 */
  taskWantsWeather(task) {
    if (task.weather === true) return true;
    const text = String(task.prompt ?? '');
    return /天气|气温|温度|预报|下雨|下雪|降雨|降雪|几度|多少度|穿什么|带伞|要不要带伞|冷不冷|热不热/.test(text);
  }

  /** 任务内容里出现这些词，就说明它要带一张表情包。 */
  taskWantsSticker(task) {
    if (task.sticker === true) return true;
    const text = String(task.prompt ?? '');
    return /表情|表情包|斗图|发张图|发个图|配个图|配张图/.test(text);
  }
  /**
   * 任务内容里写的「指定表情」：支持「表情：摸鱼」「发个小狗表情」「配张开心的表情包」这类写法。
   * 没写指定就返回空串，交给语境挑选。
   */
  taskStickerQuery(task) {
    const text = String(task.prompt ?? "");
    const patterns = [
      /表情包?\s*[:：]\s*[「『"']?([^，,。；;、\n「」『』"']{1,20})/,
      /(?:发|配|来|带)(?:一张|一个|张|个)?\s*[「『"']?([^，,。；;、\n「」『』"']{1,14})[」』"']?(?:的)?\s*(?:表情|表情包)/,
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (!match) continue;
      const raw = String(match[1] ?? "").trim();
      const cleaned = raw.replace(/^(一张|一个|张|个)/, "").replace(/(表情包|表情|图片|图)$/, "").replace(/的$/, "").trim();
      if (cleaned && !/^(表情|表情包|图|图片|一张|一个|张|个)$/.test(cleaned)) return cleaned;
    }
    return "";
  }

  /**
   * 任务挑表情：写了指定词就按「标题完全一致 → 标题前缀 → 标题/标签包含」的确定顺序挑，
   * 不再走带随机数的打分，避免同一次任务每次挑到不同的图。
   * 没写指定（或指定没匹配到）时按语境挑，但避开最近 30 分钟已经发过的。
   */
  stickerPickForTask(query, chat) {
    const items = (this.store?.listStickers?.() ?? []).filter((item) => item.enabled !== false && item.fp);
    const norm = (value) => String(value ?? "").trim().toLowerCase();
    const keyword = norm(query);
    if (keyword) {
      const byHash = items.find((item) => norm(item.hash) === keyword);
      if (byHash) return { sticker: byHash, reused: false, fellBack: false };
      const exact = items.find((item) => norm(item.title) === keyword);
      if (exact) return { sticker: exact, reused: false, fellBack: false };
      const prefix = items
        .filter((item) => norm(item.title).startsWith(keyword))
        .sort((a, b) => String(a.title ?? "").length - String(b.title ?? "").length);
      if (prefix[0]) return { sticker: prefix[0], reused: false, fellBack: false };
      const fuzzy = items
        .filter((item) => norm(item.title).includes(keyword) || (item.tags ?? []).some((tag) => norm(tag) === keyword))
        .sort((a, b) => String(a.title ?? "").length - String(b.title ?? "").length);
      if (fuzzy[0]) return { sticker: fuzzy[0], reused: false, fellBack: false };
    }
    // 没写指定或指定没匹配到：按语境挑，避开最近用过的。
    const recentWindow = 30 * 60_000;
    const now = Date.now();
    const fresh = (item) => !item.lastUsedAt || now - Number(item.lastUsedAt) > recentWindow;
    const candidates = this.stickerCandidates(chat, 8);
    const first = candidates.find(fresh);
    return {
      sticker: first ?? candidates[0] ?? null,
      reused: !first && Boolean(candidates[0]),
      fellBack: Boolean(keyword),
    };
  }

  /** 任务内容里出现这些词，就说明它要当天的热点/资讯。 */
  taskWantsNews(task) {
    const text = String(task.prompt ?? '');
    return /热点|热搜|热门|新闻|资讯|头条|新鲜事|大新闻|发生了啥|发生了什么|今日事/.test(text);
  }

  /** 任务内容里出现这些词，就说明它需要联网查一下（不限天气/资讯）。 */
  taskWantsLookup(task) {
    const text = String(task.prompt ?? '');
    return /搜索|搜一下|搜搜|查一下|查查|查询一下|最新|实时|行情|比分|股价|汇率|机票|门票/.test(text);
  }

  /**
   * 把任务内容翻成一句搜索词。
   *
   * 只有一条路：**任务内容就是搜索内容**。天气任务里写了城市就搜那个城市，
   * 资讯任务里写了「热点/新闻」就搜那个，不做任何按类型的模板拼接，也不掺地点。
   * 这里只做「去掉寒暄、去掉表情包要求、去掉括号备注」这类清洗，剩下的原样当查询词。
   */
  taskSearchQuery(task, { kind = 'lookup' } = {}) {
    const raw = String(task.prompt ?? '');
    const cleaned = raw
      .replace(/[（(][^）)]*[）)]/gu, ' ') // 括号里的补充说明先剔掉
      .replace(/[，。,\.]?\s*(再|然后|顺便)?\s*(发|来|配|带)[^，。；]*(表情|表情包|图)[^，。；]*/gu, ' ')
      .replace(/^(早上好|早安|上午好|中午好|下午好|晚上好|晚上|早上|上午|中午|下午|你好)[，,]?/u, ' ')
      .replace(/^(那么|然后|顺便|另外|帮我|帮忙|麻烦|请|你|给我)[，,]?/u, ' ')
      .replace(/(播报一下|播报|汇报一下|汇报|说一下|说说|讲一下|讲讲|报一下|讲讲|聊聊)[，,]?/gu, ' ')
      .replace(/(查一下|查查|查下|搜一下|搜搜|搜下|问好|打招呼|问候|带上|顺便|一起|帮我看看)/gu, ' ')
      .replace(/[，。；：、！？]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // 长指令型任务（「你是一个…请检索…要求 1. …」）不能整段当查询词：只取其中的主题词。
    // 主题词就是搜索内容本身（新闻 / 热点 / 资讯 / 天气 / 气温 …），不掺地名、不掺格式要求。
    const looksLikeInstruction = cleaned.length > 60 || /你是一个|请检索|要求[:：]|格式|第[一二三四五]条|逐条/u.test(cleaned);
    if (looksLikeInstruction) {
      const found = [...new Set(cleaned.match(/(时事新闻|热点新闻|新闻|资讯|热点|热搜|时事|财经|体育|科技|股票|汇率|比分|天气|气温|降水|预报)/gu) ?? [])];
      // 「热点」已经被「热点新闻」覆盖，就别重复塞进查询词。
      const topics = found
        .sort((a, b) => b.length - a.length)
        .filter((word, index, list) => list.slice(0, index).every((kept) => !kept.includes(word)));
      const joined = clipQuery(topics.join(' '));
      if (joined) return kind === 'weather' && !/天气|气温/.test(joined) ? clipQuery(`${joined} 天气`) : joined;
    }
    // 天气任务如果只写「提醒大家喝水」这种没有检索价值的内容，才补上必要的天气词。
    if (kind === 'weather' && !/天气|气温|降水|下雨|降雨/.test(cleaned)) {
      const parts = [cleaned, '天气', '气温'].filter(Boolean);
      if (!/降水|下雨|降雨/.test(cleaned)) parts.push('降水');
      return clipQuery(parts.join(' ').trim());
    }
    return clipQuery(cleaned) || clipQuery(raw);
  }

  /** 走 Harness 的 web 服务搜一次，结果压成可塞进提示词的文本。 */
  async webLookup(query, { maxResults = 5, llmProvider = '', force = false } = {}) {    const now = Date.now();
    if (!force && this.searchBrokenUntil && now < this.searchBrokenUntil) {
      return { ok: false, query, text: '', count: 0, error: '网络搜索暂时不可用（刚才鉴权失败）', skipped: true };
    }
    const web = (() => {
      try {
        return this.getWeb?.() ?? null;
      } catch {
        return null;
      }
    })();
    // 搜索源的鉴权方式跟着「服务的是哪条模型路由」走：DeepSeek 账号路由用登录态，API 路由才用 key。
    const resolved = this.resolveModel();
    const route = llmProvider || resolved?.provider || '';
    const result = await searchWeb(web, query, { maxResults, llmProvider: route });
    if (result.ok) {
      this.log('debug', `网络搜索「${query}」：${result.count} 条结果`);
      return result;
    }
    // 鉴权/端点类错误短时间内不会自愈，冷却 2 分钟（别让一次偶发失败把搜索关掉一上午）。
    if (/401|403|Authentication|Unauthorized|invalid/i.test(String(result.error ?? ''))) {
      this.searchBrokenUntil = now + 2 * 60_000;
    }
    const firstLine = String(result.error ?? '').split('\n')[0].slice(0, 200);
    this.log('warn', `网络搜索「${query}」失败：${firstLine}`);
    return { ...result, error: firstLine };
  }

  /**
   * 唯一的取数出口：联网搜索优先，天气再用结构化气象接口兜底。
   * 聊天、定时任务、调试接口都从这里取外部信息，避免同一种数据出现两条采集链路。
   */
  /** 当前该拿哪个聊天去借身份（聊天中就是当前会话，任务里由调用方传入）。 */
  activeChatKey() {
    if (this.currentChatKey) return this.currentChatKey;
    try {
      const status = this.client?.status?.();
      if (status?.chat) return `${status.chatKind === 'private' ? 'p' : 'g'}:${status.chat}`;
    } catch {
      /* 没连上就当作没有 */
    }
    return '';
  }

  async lookup({ kind = 'lookup', query, maxResults = 5, force = false, chatKey = '' } = {}) {
    // 借一个已有会话的身份去查：Harness 的搜索源在「有发起者会话且会话走账号路由」时才用登录态，
    // 否则退回（可能已失效的）API Key。定时任务没有发起者，所以这里只借用**已经存在**的会话；
    // 一个会话都还没有时（刚启动、这个聊天没聊过）搜索就按预期失败，由调用方如实上报。
    const chat = (() => {
      try {
        return this.getSessionChat?.() ?? null;
      } catch {
        return null;
      }
    })();
    const key = String(chatKey || this.activeChatKey() || '');
    const route = this.resolveModel();
    // 借身份：只复用已经存在的会话——会话是聊过天才有的，为了一次搜索凭空建一个 DSH 会话
    // 是副作用。先用这个聊天的；没有再借任意一个活着的。插件刚重载、还没有任何活 Agent 时，
    // 定时任务恰好要搜索：此时磁盘上往往已有这个聊天的会话，临时续用它借登录态（不是新建），
    // 否则会退回可能已失效的 API Key，任务播报就会报「接口不可用」（HTTP 401）。
    let reuse = Boolean(chat?.existingAgent?.(key)) || Boolean(chat?.anyAgent?.());
    let resumed = false;
    if (!reuse && key && typeof chat?.resumeForInitiator === 'function') {
      try {
        resumed = Boolean(await chat.resumeForInitiator(key));
      } catch {
        resumed = false;
      }
      reuse = resumed;
    }
    if (reuse) this.log('info', `联网搜索借用会话「${key || '任一在用会话'}」的登录态（${route.provider || '默认路由'}）${resumed ? '，来自磁盘续用' : ''}`);
    else if (!chat) this.log('info', '联网搜索没有会话层可用，按预期退回 API Key');
    else this.log('info', '联网搜索没有可借用的会话（磁盘上也没有登记过的会话，不为搜索新建），按预期退回 API Key');
    const doSearch = () => this.webLookup(query, { maxResults, force, llmProvider: route.provider || '' });
    const search = chat && typeof chat.withInitiator === 'function'
      ? await chat.withInitiator(doSearch, key)
      : await doSearch();
    const searchText = search?.ok ? search.text : '';
    return {
      search,
      query: search?.query ?? query ?? '',
      text: searchText,
      searchText,
      error: searchText ? '' : (search?.error || '没有查到内容'),
      source: searchText ? 'search' : '',
    };
  }

  /**
   * 聊天里的联网检索：和定时任务共用同一个 lookup() 出口，只有查询内容不同。
   * 模型从 `qq_search` 工具进来，拿到压缩后的结果自己整理成一句话再 qq_say。
   */
  async searchTool({ query = '', limit = 5 } = {}, chatKey = '') {
    const q = clipQuery(String(query ?? '').trim(), 80);
    if (!q) return { ok: false, query: '', text: '', error: '没有要查的内容' };
    const key = String(chatKey || this.currentChatKey || '');
    const found = await this.lookup({
      kind: 'lookup',
      query: q,
      maxResults: Math.max(1, Math.min(8, Number(limit) || 5)),
      force: true,
      chatKey: key,
    });
    const body = String(found.text ?? '').slice(0, 1800);
    this.log('debug', `联网查「${q}」：${body ? `${body.length} 字` : found.error || '没有结果'}`);
    return { ok: Boolean(body), query: q, text: body, error: body ? '' : found.error, source: found.source };
  }

  /** Why a scheduled task cannot run right now, or '' when it can. */
  taskBlocker(task, status) {
    if (!status?.running || !status?.chat) return 'QQ 未连接或没有打开的会话';
    const kind = String(status.chatKind ?? '').trim().toLowerCase();
    if (kind && kind !== 'group' && kind !== 'private') return `无法识别当前会话的类型（${kind}），先不发送`;
    const quiet = this.quietState();
    if (quiet.quiet) return `静默中：${quiet.reason}`;
    const billing = this.billingState();
    if (this.config.quiet.peak.enabled && billing.peak) return `高峰时段不发言：${billing.reason}`;
    if (this.config.debug.dryRun) return '';
    return '';
  }

  /**
   * 任务提示词：只放任务内容本身与工具/数据注入。
   *
   * 定时任务的格式、语气、条数完全由任务内容决定；插件不再追加「只发一条」
   * 「整条消息预算」「口语化/不要 Markdown」这类会和任务要求打架的规则。
   */
  taskPrompt(task, status, extra = {}) {
    const lines = [String(task.prompt ?? '')];
    if (extra.weatherText) {
      lines.push('', '【天气数据】', extra.weatherText);
    } else if (extra.weatherError) {
      lines.push('', `【天气数据获取失败：${extra.weatherError}】`);
    }
    if (extra.searchText) {
      lines.push(
        '',
        `我刚刚联网查了一下（关键词：「${extra.searchQuery || ''}」），下面是查到的最新信息：`,
        extra.searchText,
        extra.searchKind === 'weather'
          ? '请从上面的检索结果里提炼今天的天气（天气现象、气温、降水），写进要发的内容；检索结果里没提到的数字不要编。'
          : extra.searchKind === 'news'
            ? '请从上面的检索结果里挑 2–3 条当天最值得说的，概括进要发的内容，别罗列标题、别贴网址。'
            : '请结合上面的检索结果完成上面的任务要求，检索到的内容为准，不要自己补细节。',
      );
    } else if (extra.searchError) {
      lines.push(
        '',
        `这次联网查询没成功（${extra.searchError || '原因未知'}），不要编造查询结果；`,
        '任务要求里的信息如果拿不到，就如实说没查到。',
      );
    }
    if (extra.wantStickerHint) {
      lines.push('', '任务要求带表情包：正文写好后，表情会由插件自动补一张，你只写文字就行。');
    }
    return lines.join('\n');
  }

  /**
   * Run one scheduled task: let the model write a message that satisfies the task text, then send it
   * to the chat that is currently open (the plugin never switches chats).
   */
  async runTask(task, { runKey = '', manual = false, account = null } = {}) {
    const origin = account ?? this.accountContext();
    const taskLabel = task.label || task.time || task.id || '';
    const stale = () => !this.accountStillCurrent(origin);
    const discard = () => {
      this.noteAccountDiscard(`定时任务「${taskLabel}」`);
      return { ok: false, skipped: true, code: 'account_changed', error: '账号已切换，任务已丢弃' };
    };
    if (stale()) return discard();
    if (!this.client) throw new Error('尚未连接 QQ 后端');
    let status = this.client.status();
    const blocked = this.taskBlocker(task, status);
    if (blocked) {
      this.log('task', `定时任务「${task.label || task.time}」跳过：${blocked}`, { task: task.id, blocked: true });
      return { ok: false, skipped: true, error: blocked };
    }
    const chatType = status.chatKind === 'private' ? 'private' : 'group';
    const chatKey = `${chatType === 'group' ? 'g' : 'p'}:${status.chat}`;
    // The task is bound to the chat that was open when it started. If the user switches chats while
    // the model is writing, delivery refuses instead of posting into the new window (audit A01).
    const epoch = this.channelEpoch;

    // 天气 / 资讯 / 表情包：全部看任务内容里怎么写的，不需要额外开关。
    // 外部数据先问可选功能模块；模块没给（或报错）才退回联网搜索。
    const wantsWeather = this.taskWantsWeather(task);
    const wantsNews = this.taskWantsNews(task);
    const wantsLookup = this.taskWantsLookup(task);
    const wantsSticker = this.taskWantsSticker(task);

    // 可选功能（如天气）提供的结构化数据：优先于联网搜索，拿不到再退回搜索。
    let featureText = '';
    let featureError = '';
    if (wantsWeather && !featureText) {
      for (const feature of this.features?.list ?? []) {
        if (typeof feature.taskData !== 'function') continue;
        try {
          const data = await feature.taskData({ kind: 'weather', text: String(task.prompt ?? ''), task });
          if (data && (data.text || data.error)) {
            featureText = String(data.text ?? '');
            featureError = String(data.error ?? '');
            if (featureText) {
              this.log('info', `可选功能「${feature.id ?? '?'}」提供了天气数据，跳过联网搜索`);
            } else {
              this.log('warn', `可选功能「${feature.id ?? '?'}」取天气失败：${featureError}；改用联网搜索`);
            }
            break;
          }
        } catch (error) {
          featureError = String(error?.message ?? error);
        }
      }
    }
    if (stale()) return discard();

    let searchKind = '';
    let found = null;
    if (wantsWeather && !featureText) {
      searchKind = 'weather';
      found = await this.lookup({ kind: 'weather', query: this.taskSearchQuery(task, { kind: 'weather' }), maxResults: 5, chatKey });
    } else if (wantsNews) {
      searchKind = 'news';
      found = await this.lookup({ kind: 'news', query: this.taskSearchQuery(task, { kind: 'news' }), maxResults: 6, chatKey });
    } else if (wantsLookup) {
      searchKind = 'lookup';
      found = await this.lookup({ kind: 'lookup', query: this.taskSearchQuery(task, { kind: 'lookup' }), maxResults: 5, chatKey });
    }
    const searchText = found?.text ?? '';
    if (stale()) return discard();

    // 表情包：任务文本里提到就发一张。库为空或总开关关掉时只记日志，不阻塞正文。
    // 这里不再把候选塞进提示词（省上下文）：正文发完直接按语境挑一张发出去。
    let stickerReady = false;
    let stickerQuery = ""
    if (wantsSticker) {
      if (!this.config.sticker.enabled) {
        this.log('warn', `定时任务「${task.label || task.time}」要发表情包，但「发表情包」总开关是关的`);
      } else if (!this.stickerCandidates(this.chatState(chatKey), 1).length) {
        this.log('warn', `定时任务「${task.label || task.time}」要发表情包，但表情库是空的（先同步表情库）`);
      } else {
        stickerReady = true;
        stickerQuery = this.taskStickerQuery(task);
      }
    }

    // 定时任务不排聊天回合的队：chat 的会话锁可能被一个 30 分钟的长回合占着，
    // 任务直连模型就能准点发出，发完再让聊天自己接着说。
    const turnOpen = this.busy.has(chatKey) || Boolean(this.live.get(chatKey)?.open);
    if (turnOpen) this.log('task', `定时任务「${task.label || task.time}」插队执行（当前有聊天回合在跑，任务不排队）`, { task: task.id, priority: true });
    // 任务只带人设：格式、语气、条数全部交给任务内容。
    const system = String(this.config?.persona?.prompt ?? '');
    const prompt = this.taskPrompt(task, status, {
      searchText,
      searchQuery: found?.query ?? '',
      searchKind,
      searchError: searchText ? '' : found?.error ?? '',
      weatherText: featureText,
      weatherError: featureError,
      wantStickerHint: stickerReady,
    });
    // Same generation door as chat replies: a task is just a message we inject into the session.
    const { text: raw } = await this.generate({
      key: chatKey,
      system,
      prompt,
      input: `（定时任务）${prompt}`,
      candidates: [],
      chatTitle: status.chat,
      preferDirect: true,
    });
    if (stale()) return discard();

    const parsed = this.extractSticker(String(raw ?? '').trim(), []);
    const text = plainChatText(parsed.text).trim();
    const body = text;
    // 任务内容自己决定条数：按行拆成多条（每行一条），不做字数截断。
    const parts = String(body ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!parts.length && !stickerReady) {
      this.log('warn', `定时任务「${task.label || task.time}」没有生成内容，已跳过`, { task: task.id });
      return { ok: false, error: '没有生成内容' };
    }
    const chat = this.chatState(chatKey);
    const outcome = await this.deliver({
      chatKey,
      chat,
      chatType,
      target: status.chat,
      groupId: chatType === 'group' ? status.chat : '',
      parts,
      sticker: null,
      dryRun: this.config.debug.dryRun,
      extraStat: 'tasks',
      countRound: false,
      reason: `定时任务「${task.label || task.time}」`,
      epoch,
      account: origin,
    });
    if (stale()) return discard();
    let sticker = null;
    let stickerDetails = null;
    if (stickerReady && !this.config.debug.dryRun) {
      // 正文之后再补一张，按当前语境挑：任务里说「带个表情包」就该真的有表情。
      const choice = this.stickerPickForTask(stickerQuery, chat);
      sticker = choice.sticker;
      if (stickerQuery && choice.fellBack) {
        this.log("warn", `定时任务「${task.label || task.time}」指定的表情「${stickerQuery}」没找到，按语境挑了一张`);
      } else if (choice.reused) {
        this.log("sticker", "任务表情：库里的图最近都用过一轮，只能复用一张");
      }
      if (sticker) {
        stickerDetails = {};
        await this.sendSticker(chatKey, sticker, { details: stickerDetails, epoch });
      }
    }
    if (outcome.drilled) {
      this.log('task', `（演练）定时任务「${task.label || task.time}」会发送：${parts.join(' / ') || '（只有表情）'}${sticker ? ` + 表情「${sticker.title}」` : ''}`, { task: task.id, dryRun: true });
    } else if (outcome.sent > 0) {
      this.log('task', `定时任务「${task.label || task.time}」已发送 ${outcome.sent} 条：${parts.join(' / ')}`, { task: task.id, manual });
    }
    const stillCurrent = !stale();
    if (stillCurrent) {
      if (runKey) this.store.noteTaskRun(task.id, runKey);
      if (manual) this.store.noteTaskManual?.(task.id);
      this.store.saveState();
    } else {
      this.noteAccountDiscard(`定时任务「${taskLabel}」的运行记录`);
    }
    const stickerCommitted = Boolean(sticker) && stickerDetails?.delivery !== 'not_sent';
    const delivery = outcome.drilled
      ? 'not_sent'
      : outcome.uncertain || stickerDetails?.delivery === 'uncertain'
        ? 'uncertain'
        : outcome.sent > 0 || stickerCommitted
          ? 'sent'
          : 'not_sent';
    const warnings = [...(outcome.warnings ?? []), ...(stickerDetails?.warnings ?? [])].filter((line, index, list) => line && list.indexOf(line) === index);
    const errorText = outcome.error || stickerDetails?.error || '';
    const result = {
      ok: delivery !== 'not_sent',
      dryRun: Boolean(outcome.drilled),
      text,
      chat: status.chat,
      chatType,
      sticker: sticker ? { hash: sticker.hash, title: sticker.title } : null,
      delivery,
      uncertain: delivery === 'uncertain',
    };
    if (warnings.length) result.warnings = warnings;
    if (errorText) result.error = errorText;
    if (outcome.code || stickerDetails?.code) result.code = outcome.code || stickerDetails?.code;
    return result;
  }

  /** One tick of the scheduler: returns the tasks that were due and what happened with each. */

  /**
   * 作废「手动跑误占的槽位」。合法记账的 lastRunAt 就在该档计划时间附近（补跑窗口最多 1 小时），
   * 只有比计划时间早 90 分钟以上的记账才是旧版本手动跑留下的假记录。
   */
  dropBogusTaskClaim(task, now = new Date()) {
    const state = this.store.taskState(task.id);
    const claim = String(state.lastRunKey ?? '');
    if (!claim || !state.lastRunAt) return false;
    const [date, time] = claim.split('|');
    if (!date || !time) return false;
    const slotAt = new Date(`${date}T${time}:00`);
    if (Number.isNaN(slotAt.getTime())) return false;
    if (state.lastRunAt + 90 * 60_000 >= slotAt.getTime()) return false;
    this.store.clearTaskRun?.(task.id);
    this.log('task', `定时任务「${task.label || task.time}」的「${claim}」是手动跑误占的，已作废这一档`, { task: task.id, fixed: true });
    return true;
  }

  async runDueTasks(now = new Date()) {
    if (this.switching) return [];
    // 数据迁移期间别让定时任务往 state.json 里写东西。
    if (this.migrating) return [];
    const origin = this.accountContext();
    const stale = () => !this.accountStillCurrent(origin);
    const results = [];
    for (const task of this.config.tasks) {
      if (stale()) {
        this.noteAccountDiscard('定时任务调度');
        break;
      }
      // 旧版本的手动「现在发」会把当天未来那一档记成已执行（01:54 手跑抢掉 07:45）。
      // 这类记账的特征是 lastRunAt 明显早于该档的计划时间 —— 见到了就作废，让任务照常响。
      this.dropBogusTaskClaim(task, now);
      const lastRunKey = this.store.taskState(task.id).lastRunKey;
      const runKey = dueRunKey(task, now, lastRunKey);
      if (!runKey) continue;
      // 同一个任务已经在跑，就别让下一 tick 再开一份（上面的占坑是第一道，这里是第二道）。
      if (this.runningTasks?.has(task.id)) continue;
      // 15 分钟内刚手动发过，就不再自动补一条；但这一档要记成已执行，免得每分钟重试。
      const manualAt = Number(this.store.taskState(task.id).lastManualAt ?? 0);
      if (manualAt && now.getTime() - manualAt <= 15 * 60_000) {
        this.store.noteTaskRun(task.id, runKey);
        this.log('task', `定时任务「${task.label || task.time}」15 分钟内手动发过，这一档跳过`, { task: task.id, manual: true });
        continue;
      }
      // A blocked slot would otherwise retry (and log) every 20 s for the whole catch-up window:
      // say it once per slot, then stay quiet about this slot unless something changes.
      const blocked = this.taskBlocker(task, this.client?.status());
      this.blockedSlots ??= new Set();
      const slotKey = `${task.id}|${runKey}`;
      if (blocked) {
        if (!this.blockedSlots.has(slotKey)) {
          this.blockedSlots.add(slotKey);
          this.log('task', `定时任务「${task.label || task.time}」没能触发：${blocked}（一小时内会再试）`, { task: task.id, blocked: true });
        }
        continue;
      }
      this.blockedSlots.delete(slotKey);
      // 先占坑再跑：一次任务要几十秒（搜索 + 模型 + 逐条发），等跑完才记账的话
      // 下一个 20 秒 tick 会再跑一遍（11-28 20:00 播报了两遍就是这个）。
      this.store.claimTaskRun?.(task.id, runKey);
      this.runningTasks ??= new Set();
      this.runningTasks.add(task.id);
      try {
        const result = await this.runTask(task, { runKey, account: origin });
        results.push({ task: task.id, ...result });
        if (stale()) {
          this.noteAccountDiscard(`定时任务「${task.label || task.time}」的调度记录`);
          break;
        }
        if (result.ok && result.dryRun) this.store.noteTaskRun(task.id, runKey);
        // 没发出去（被挡、切不到会话、模型空回复）就放开坑位，补跑窗口内还能再来一次。
        if (!result.ok) this.store.clearTaskRun?.(task.id);
        if (!result.ok && !result.skipped) this.log('warn', `定时任务「${task.label || task.time}」失败：${result.error}`);
      } catch (error) {
        results.push({ task: task.id, ok: false, error: error?.message ?? String(error) });
        if (stale()) {
          this.noteAccountDiscard(`定时任务「${task.label || task.time}」的调度记录`);
          break;
        }
        this.store.clearTaskRun?.(task.id);
        this.log('error', `定时任务「${task.label || task.time}」异常：${error?.message ?? error}`);
      } finally {
        this.runningTasks.delete(task.id);
      }
      if (task.once) {
        // One-shot tasks retire themselves after the first attempt.
        const next = this.config.tasks.map((item) => (item.id === task.id ? { ...item, enabled: false } : item));
        this.store.config.tasks = next;
        this.store.saveConfig();
      }
    }
    return results;
  }

  /** The task list enriched with schedule info for the UI. */
  taskView(now = new Date()) {
    return this.config.tasks.map((task) => {
      const state = this.store.taskState(task.id);
      const due = dueRunKey(task, now, state.lastRunKey);
      return {
        ...task,
        lastRunAt: state.lastRunAt,
        lastRunKey: state.lastRunKey ?? '',
        runs: state.runs,
        due: Boolean(due),
        blocked: due ? this.taskBlocker(task, this.client?.status()) : '',
        nextRunAt: task.enabled ? nextRunAt(task, now) : 0,
      };
    });
  }

  /* ------------------------------- proactive ------------------------------ */

  startProactiveLoop() {
    this.stopProactiveLoop();
    if (!this.config.proactive.enabled) return;
    // A tick may be awaiting maybeProactive() when settings change. The generation check below
    // prevents that old tick from installing a timer with the previous min/max after it returns.
    this.proactiveEpoch = (this.proactiveEpoch || 0) + 1;
    const epoch = this.proactiveEpoch;
    const active = () => !this.stopped && this.proactiveEpoch === epoch && this.config.proactive.enabled;
    const tick = async () => {
      if (!active()) return;
      try {
        await this.maybeProactive();
      } catch (error) {
        if (active()) this.log('warn', `主动发言失败：${error?.message ?? error}`);
      }
      if (!active()) return;
      const cfg = this.config.proactive;
      const delay = randomBetween(cfg.checkMinMs, cfg.checkMaxMs);
      this.proactiveTimer = setTimeout(tick, delay);
      if (this.proactiveTimer?.unref) this.proactiveTimer.unref();
    };
    const first = randomBetween(this.config.proactive.checkMinMs, this.config.proactive.checkMaxMs);
    this.proactiveTimer = setTimeout(tick, first);
    if (this.proactiveTimer?.unref) this.proactiveTimer.unref();
  }

  stopProactiveLoop() {
    this.proactiveEpoch = (this.proactiveEpoch || 0) + 1;
    if (this.proactiveTimer) {
      clearTimeout(this.proactiveTimer);
      this.proactiveTimer = null;
    }
  }

  async maybeProactive() {
    if (this.switching) return null;
    const cfg = this.config.proactive;
    if (!cfg.enabled || !this.config.enabled || this.inQuietHours()) return;
    if (this.rateLimited()) return;
    const talk = this.config.talk;
    const now = Date.now();
    for (const [key, chat] of this.chats) {
      const quietFor = now - (chat.lastMessageAt || 0);
      if (quietFor < cfg.idleThresholdMs) continue;
      if (chat.messages.length === 0) continue;
      if (chat.mutedUntil && now < chat.mutedUntil) continue;
      const last = chat.messages[chat.messages.length - 1];
      const msg = {
        chatKey: key,
        chatType: last.chatType,
        // target 是 accessAllowed() 认的会话名，主动找话也必须带上，否则白名单形同虚设。
        target: chat.title || last.target || last.groupId || last.userId || '',
        groupId: last.groupId,
        userId: last.userId,
        nickname: last.nickname,
        text: last.text,
        atSelf: false,
        replyId: '',
        receivedAt: Date.now(),
        self: this.store.state.bot.selfId,
      };
      // 主动找话同样受会话白名单与唤醒频率约束（以前这两道闸门只挡真人消息）。
      const access = this.accessAllowed(msg);
      if (!access.ok) {
        this.log('debug', `主动找话跳过 ${key}：${access.reason}`);
        continue;
      }
      const wake = this.wakeLimitState(chat, now, talk);
      if (wake.blocked) {
        this.log('debug', `主动找话跳过 ${key}：唤醒太频繁（每 ${wake.minutes} 分钟最多 ${wake.limit} 次）`);
        continue;
      }
      if (Math.random() > cfg.probability) continue;
      this.noteWake(chat, now, talk);
      this.log('info', `主动发言：${key}`);
      // 走会话 + 工具这条路：想说话就 qq_say，不想说话什么都不做。
      // 走一次性生成再直发，会把「这次没有需要接的话，我就先不发了」这种旁白当正文发出去。
      await this.startTurn(key, msg, {
        reason: '主动找话题',
        note: '群里已经安静了一会儿：如果你想说话，就像群友随口起个头说一句（提一句之前的话题、吐槽一下时间、分享个小想法都行）；不想说话就什么都不做，直接结束本轮，也不要写「我不发了」这类说明。',
      });
      return;
    }
  }

  clearChats() {
    this.chats.clear();
  }
}
