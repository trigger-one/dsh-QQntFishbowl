/**
 * 唤醒频率上限：每 wakeWindowMinutes 分钟最多 maxWakePerWindow 次。
 * 验证配置归一化/滑窗判断/主动找话共用入口，以及直接唤醒不占名额。
 * Run: & $node wake-limit-test.mjs
 */
import fs from 'node:fs';
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig, sanitizeConfig } from '../lib/store.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

function makeStore(overrides = {}) {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  config.qqnt.testChat = '';
  config.quiet.enabled = false;
  config.quiet.peak.enabled = false;
  config.talk.keywords = [];
  config.talk.question = true;
  config.talk.wakeProbability = 0;
  config.talk.observeMs = 20;
  config.talk.onMentionObserveMs = 5;
  Object.assign(config.talk, overrides.talk ?? {});
  const entries = [];
  return {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {}, bot: { selfId: '' } },
    entries,
    get logSeq() {
      return entries.length;
    },
    addLog(kind, text, extra = {}) {
      entries.push({ seq: entries.length + 1, kind, text, ...extra });
      return entries[entries.length - 1];
    },
    bumpStat() {},
    touchChat() {},
    recordUsage() {},
    saveState() {},
    appendChatLog() {
      return '';
    },
  };
}

function makeEngine(store) {
  return new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (...args) => store.addLog(...args),
  });
}

const KEY = 'g:唤醒测试群';
const base = {
  chatKey: KEY,
  chatType: 'group',
  target: '唤醒测试群',
  groupId: '唤醒测试群',
  userId: '10001',
  nickname: '好友甲',
  atSelf: false,
  replyId: '',
  receivedAt: Date.now(),
};
const clearWave = (engine) => {
  const timer = engine.burstTimers.get(KEY);
  if (timer) clearTimeout(timer);
  engine.burstTimers.delete(KEY);
};

// 1) 新配置字段与边界
{
  const d = defaultConfig();
  check('默认频率为每 1 分钟最多 1 次', d.talk.wakeWindowMinutes === 1 && d.talk.maxWakePerWindow === 1, JSON.stringify({ minutes: d.talk.wakeWindowMinutes, limit: d.talk.maxWakePerWindow }));
  check('默认配置已移除旧的每分钟/每小时字段', !('maxWakePerMinute' in d.talk) && !('maxWakePerHour' in d.talk));

  const clean = sanitizeConfig({ talk: { wakeWindowMinutes: 12, maxWakePerWindow: 5 } });
  check('自定义 X 分钟 / Y 次可以保存', clean.talk.wakeWindowMinutes === 12 && clean.talk.maxWakePerWindow === 5, JSON.stringify({ minutes: clean.talk.wakeWindowMinutes, limit: clean.talk.maxWakePerWindow }));
  check('旧字段不污染新配置', !('maxWakePerMinute' in clean.talk) && !('maxWakePerHour' in clean.talk));

  const clamped = sanitizeConfig({ talk: { wakeWindowMinutes: 0, maxWakePerWindow: 9999 } });
  check('分钟数下限 1', clamped.talk.wakeWindowMinutes === 1, String(clamped.talk.wakeWindowMinutes));
  check('次数上限 600', clamped.talk.maxWakePerWindow === 600, String(clamped.talk.maxWakePerWindow));
  const clampedHigh = sanitizeConfig({ talk: { wakeWindowMinutes: 9999, maxWakePerWindow: 0 } });
  check('分钟数上限 1440、次数下限 1', clampedHigh.talk.wakeWindowMinutes === 1440 && clampedHigh.talk.maxWakePerWindow === 1, JSON.stringify(clampedHigh.talk));
}

// 2) 滑窗阈值：5 分钟内最多 2 次
{
  const store = makeStore({ talk: { wakeWindowMinutes: 5, maxWakePerWindow: 2 } });
  const engine = makeEngine(store);
  const chat = engine.chatState(KEY);
  const now = Date.now();
  chat.wakeTimes = [now - 60_000, now - 4 * 60_000];
  const blocked = engine.decide({ ...base, text: '今天吃啥？' }, { state: chat });
  check('5 分钟窗口内已有 2 次时拦截提问', blocked.reply === false && /每 5 分钟最多 2 次/.test(blocked.reason), JSON.stringify(blocked));

  chat.wakeTimes = [now - 4 * 60_000, now - 6 * 60_000];
  const allowed = engine.decide({ ...base, text: '今天吃啥？' }, { state: chat });
  check('滑窗外的旧记录不占名额', allowed.reply === true && allowed.reason === '群里有人提问', JSON.stringify(allowed));
  check('decide 的滑窗与配置一致', engine.wakeLimit().minutes === 5 && engine.wakeLimit().limit === 2, JSON.stringify(engine.wakeLimit()));
}

// 3) queueWave：普通唤醒会记录并裁剪到当前窗口；直接唤醒不占名额
{
  const store = makeStore({ talk: { wakeWindowMinutes: 5, maxWakePerWindow: 2 } });
  const engine = makeEngine(store);
  const chat = engine.chatState(KEY);
  const now = Date.now();
  const recent = now - 2 * 60_000;
  chat.wakeTimes = [now - 6 * 60_000, recent];
  engine.queueWave({ ...base, text: '今天吃啥？' }, { reason: '群里有人提问', direct: false });
  clearWave(engine);
  check('普通唤醒记录当前时间并清掉窗口外旧记录', chat.wakeTimes.length === 2 && chat.wakeTimes[0] === recent && chat.wakeTimes[1] >= now, JSON.stringify(chat.wakeTimes));

  chat.wakeTimes = [];
  engine.queueWave({ ...base, text: '@鱼鱼 在吗', atSelf: true }, { reason: '被 @ 了', direct: true });
  clearWave(engine);
  check('直接唤醒不写入 wakeTimes 占名额', chat.wakeTimes.length === 0, JSON.stringify(chat.wakeTimes));
}

// 4) 主动找话共用同一滑窗，不只认旧字段
{
  const store = makeStore({ talk: { wakeWindowMinutes: 10, maxWakePerWindow: 2 } });
  const engine = makeEngine(store);
  const chat = engine.chatState(KEY);
  const now = Date.now();
  chat.title = '唤醒测试群';
  chat.messages = [{ ...base, text: '随便聊聊', fromSelf: false, at: now - 20_000_000 }];
  chat.lastMessageAt = now - 20_000_000;
  chat.wakeTimes = [now - 60_000, now - 5 * 60_000];
  engine.config.proactive.enabled = true;
  engine.config.proactive.idleThresholdMs = 60_000;
  engine.config.proactive.probability = 1;
  let started = 0;
  engine.startTurn = async () => { started += 1; };
  await engine.maybeProactive();
  check('主动找话在自定义窗口满额时被拦截', started === 0, `started=${started}`);
  check('主动找话日志使用新窗口文案', store.entries.some((e) => e.text.includes('每 10 分钟最多 2 次')), store.entries.map((e) => e.text).join(' | '));

  chat.wakeTimes = [now - 11 * 60_000];
  await engine.maybeProactive();
  check('窗口内未满额时主动找话可放行', started === 1, `started=${started}`);
}

// 5) 不再引用旧配置字段 / 界面用单个输入行
{
  const root = new URL('../', import.meta.url);
  const engineSource = fs.readFileSync(new URL('lib/engine.js', root), 'utf8');
  const storeSource = fs.readFileSync(new URL('lib/store.js', root), 'utf8');
  const clientSource = fs.readFileSync(new URL('client.js', root), 'utf8');
  check('引擎不再读取 maxWakePerMinute / maxWakePerHour', !engineSource.includes('maxWakePerMinute') && !engineSource.includes('maxWakePerHour'));
  check('默认配置不再含旧限额字段', !storeSource.includes('maxWakePerMinute') && !storeSource.includes('maxWakePerHour'));
  check('设置页改为 X 分钟 / Y 次', clientSource.includes('wakeWindowMinutes') && clientSource.includes('maxWakePerWindow') && clientSource.includes("'分钟最多'"));
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
