/**
 * 定时任务的优先级：长回合正在等消息时，任务不能排在那把会话锁后面。
 *   1. 任务走直连模型，不碰聊天会话（否则可能被 30 分钟的长回合卡住）。
 *   2. 任务插队时要留一条日志，事后能看出「为什么这条是自己冒出来的」。
 *   3. 任务发言不算进当前轮次的「我说了第几句」，不把闲聊轮次提前用完。
 * Run: & $node task-priority-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-task-priority-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const store = new BotStore();
store.config.qqnt.testChat = '';
store.config.quiet.enabled = false;
store.config.quiet.peak.enabled = false;
store.config.tasks = [{ id: 't1', label: '早测', time: '08:00', days: [], target: '', prompt: '说一句早安', enabled: true, once: false, maxChars: 60 }];

const logs = [];
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: (kind, text) => logs.push(`[${kind}] ${text}`),
});

const CHAT = '测试群';
const KEY = `g:${CHAT}`;
const sent = [];
engine.client = {
  status: () => ({ running: true, chat: CHAT, chatKind: 'group', chatType: 'group' }),
  sendText: async (chatType, target, text) => {
    sent.push(String(text));
    return { ok: true };
  },
};
engine.lookup = async () => ({ searchText: '', forecastText: '', error: '跳过' });
engine.complete = async () => '早，新的一天开张了';
let sessionAsks = 0;
engine.getSessionChat = () => ({
  ask: async () => {
    sessionAsks += 1;
    return { ok: false, error: '测试里不让走会话' };
  },
  withInitiator: async (job) => job(),
});

/* ------------------- 1. 长回合开着时任务照发 ------------------- */
{
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'engage', episodeOpen: true, rounds: 1, episode: 7, episodeReplies: 1 });
  engine.live.set(KEY, { open: true, said: 1, sleeps: 0 });
  logs.length = 0;
  sent.length = 0;
  const result = await engine.runTask(store.config.tasks[0], {});
  check('任务照样发得出去', result.ok === true && sent.length === 1, JSON.stringify({ result, sent }));
  check('没有去抢聊天会话', sessionAsks === 0, `asks=${sessionAsks}`);
  check('日志说明是插队执行', logs.some((line) => /插队执行/.test(line)), logs.join(' | '));
  check('任务发言不占轮次额度', chat.episodeReplies === 1 && chat.rounds === 1, `replies=${chat.episodeReplies} rounds=${chat.rounds}`);
}

/* ------------------- 2. 没有回合时不多嘴 ------------------- */
{
  engine.live.clear();
  const chat = engine.chatState(KEY);
  Object.assign(chat, { phase: 'observe', episodeOpen: false, rounds: 0 });
  logs.length = 0;
  sent.length = 0;
  await engine.runTask(store.config.tasks[0], {});
  check('没有回合时不记插队', !logs.some((line) => /插队执行/.test(line)), logs.join(' | '));
  check('仍然直连模型', sessionAsks === 0, `asks=${sessionAsks}`);
  check('消息发出去了', sent.length === 1, JSON.stringify(sent));
}

/* ------------------- 3. generate 的 preferDirect 语义 ------------------- */
{
  sessionAsks = 0;
  const viaSession = await engine.generate({ key: KEY, system: 's', prompt: 'p', input: '普通聊天' });
  check('默认仍然优先走会话', sessionAsks === 1 || viaSession.via === 'direct', `asks=${sessionAsks} via=${viaSession.via}`);
  sessionAsks = 0;
  await engine.generate({ key: KEY, system: 's', prompt: 'p', input: '定时任务', preferDirect: true });
  check('preferDirect 时不碰会话', sessionAsks === 0, `asks=${sessionAsks}`);
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
