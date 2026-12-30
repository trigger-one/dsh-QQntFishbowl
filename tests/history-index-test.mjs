/**
 * 轮次目录能往前翻、带日期、报总数（3.0.3）。
 *
 * 事故：群聊已经聊到第 110 轮，模型想找「最早的记忆」，调 `qq_history_index {last:50}` 只拿到
 * 第 61–110 轮 —— 索引只有「最近 N 轮」，最早的记录永远看不到，于是它回答「调不到更早的记录」。
 *
 * 这个测试盯四件事：
 *   1) store.episodeList 的翻页参数（before / from-to）真的生效；
 *   2) engine.historyIndex 报出 total / first / latest，模型才知道还有没有更早的；
 *   3) 工具 schema 里有 before / from-to（没有多余的 oldest），渲染里带日期和「想看更早的」提示；
 *   4) 渲染出来的表头写的是「共 N 轮」，而不是「最近 N 轮」。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BotStore } from '../lib/store.js';
import { ChatEngine } from '../lib/engine.js';
import { SessionChat } from '../lib/session.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel) => fs.readFileSync(path.join(here, '..', rel), 'utf8');

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-history-'));
const store = new BotStore(() => {}, { root: dir, dir });
const chatKey = 'g:测试群';

// 造 30 轮：每轮两条消息，时间从 2026-11-01 09:00 起、每轮隔 2 小时。
const base = Date.parse('2026-11-01T09:00:00+08:00');
const index = {};
const lines = [];
for (let episode = 1; episode <= 30; episode += 1) {
  const wakeAt = base + (episode - 1) * 2 * 3600_000;
  index[String(episode)] = {
    wakeAt,
    sleepAt: wakeAt + 60_000,
    replies: episode % 3,
    speakers: ['好友甲', '测试号'],
    reason: '被叫到',
    summary: `第 ${episode} 轮摘要`,
  };
  lines.push(JSON.stringify({ ts: wakeAt, dir: 'in', name: '好友甲', uin: '100000002', text: `第 ${episode} 轮的问题`, episode }));
  lines.push(JSON.stringify({ ts: wakeAt + 1000, dir: 'out', name: '测试号', uin: '', text: `第 ${episode} 轮的回答`, episode }));
}
fs.mkdirSync(path.join(dir, 'chats'), { recursive: true });
fs.writeFileSync(path.join(dir, 'chats', `${chatKey.replace(/[:\\/*?"<>|]+/g, '_')}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
fs.writeFileSync(
  path.join(dir, 'chats', `${chatKey.replace(/[:\\/*?"<>|]+/g, '_')}.idx.json`),
  JSON.stringify(index, null, 1),
  'utf8',
);

const nums = (list) => list.map((item) => Number(item.episode));

check('默认取最近 5 轮', JSON.stringify(nums(store.episodeList(chatKey, { last: 5 }))) === JSON.stringify([26, 27, 28, 29, 30]));
check('from=1 从头看 3 轮', JSON.stringify(nums(store.episodeList(chatKey, { from: 1, last: 3 }))) === JSON.stringify([1, 2, 3]));
check('before=26 取它之前的 3 轮', JSON.stringify(nums(store.episodeList(chatKey, { before: 26, last: 3 }))) === JSON.stringify([23, 24, 25]));
check('before 超过最早一轮时为空', store.episodeList(chatKey, { before: 1, last: 3 }).length === 0);
check('from/to 取区间', JSON.stringify(nums(store.episodeList(chatKey, { from: 4, to: 6, last: 10 }))) === JSON.stringify([4, 5, 6]));
check('last=0 取全部（用于数总数）', store.episodeList(chatKey, { last: 0 }).length === 30);
check('每轮带着摘要一起回来', store.episodeList(chatKey, { last: 1 })[0].summary === '第 30 轮摘要');

const engine = new ChatEngine({
  store,
  client: { status: () => ({ ok: true, connected: true, chat: '测试群' }), sendText: async () => ({ ok: true }) },
  getModel: () => ({ provider: 'p', model: 'm' }),
});

const page = engine.historyIndex({ chatKey, last: 5 });
check('historyIndex 报出总数', page.total === 30, `total=${page.total}`);
check('historyIndex 报出最早/最新编号', page.first === 1 && page.latest === 30, `first=${page.first} latest=${page.latest}`);
check('historyIndex 默认还是最近几轮', JSON.stringify(nums(page.episodes)) === JSON.stringify([26, 27, 28, 29, 30]));

const back = engine.historyIndex({ chatKey, last: 3, before: 26 });
check('historyIndex 支持 before 翻页', JSON.stringify(nums(back.episodes)) === JSON.stringify([23, 24, 25]));

const head = engine.historyIndex({ chatKey, from: 1, last: 3 });
check('historyIndex 支持 from=1 从头看', JSON.stringify(nums(head.episodes)) === JSON.stringify([1, 2, 3]));
check('翻到最早时 first 与第一条相同', Number(head.episodes[0].episode) === Number(head.first));

const sessionSource = source('lib/session.js');
check('schema 增加了 before 参数', /before:\s*\{\s*type:\s*'number'/.test(sessionSource));
check('schema 里没有多余的 oldest 参数', !/oldest:\s*\{/.test(sessionSource));
check('schema 增加了 from / to 参数', /from:\s*\{\s*type:\s*'number'/.test(sessionSource) && /to:\s*\{\s*type:\s*'number'/.test(sessionSource));
check('渲染带日期（stamp），不再只有 HH:MM', /stamp\(item\.wakeAt\)/.test(sessionSource));
check('渲染表头写「共 N 轮」', /共 \$\{total\} 轮/.test(sessionSource));
check('渲染给出 before 翻页提示', /想看更早的：再调一次，before=/.test(sessionSource));
check('渲染给出从头看的提示', /想从头看：from=1/.test(sessionSource));

const storeSource = source('lib/store.js');
check('store.episodeList 接受翻页参数', /episodeList\(chatKey, \{ last = 10, before, from, to \} = \{\}\)/.test(storeSource));

const engineSource = source('lib/engine.js');
check('historyIndex 返回 total/first/latest', /total, first, latest, episodes/.test(engineSource));

// 真正注册一次工具，把 render 拿出来跑：只做静态检查的话，文案拼错了测试也不会红。
const registered = [];
const fakeTools = { register: (def) => { registered.push(def); return () => {}; } };
const session = new SessionChat({
  getAgents: () => null,
  store,
  historyTools: {
    index: (args) => engine.historyIndex(args),
    episodes: (args) => engine.historyEpisodes(args),
    search: (args) => engine.historySearch(args),
  },
});
session.registerHistoryTools({ tools: fakeTools, effect: (fn) => fn() });
const indexTool = registered.find((def) => def.name === 'qq_history_index');
check('注册了 qq_history_index', Boolean(indexTool));

const renderText = (value) => {
  const blocks = indexTool.output.render({}, value) ?? [];
  return blocks.map((block) => String(block?.text ?? '')).join('\n');
};
const rendered = renderText(engine.historyIndex({ chatKey, last: 3 }));
check('渲染里有日期（MM-DD），不是只有时间', /\d{2}-\d{2} \d{2}:\d{2}/.test(rendered), rendered.split('\n')[1] ?? '');
check('渲染表头报总数与区间', rendered.includes('共 30 轮') && rendered.includes('第 28–30 轮'), rendered.split('\n')[0]);
check('渲染提示怎么往前翻', rendered.includes('before=28'), rendered);
const oldestRendered = renderText(engine.historyIndex({ chatKey, from: 1, last: 2 }));
check('翻到最早时不再提示 before / from=1', !oldestRendered.includes('before=') && !oldestRendered.includes('from=1'), oldestRendered);
check('翻到最早时仍提示怎么往后看', oldestRendered.includes('from=2'), oldestRendered);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const item of failures) console.log(` - ${item}`);
  process.exit(1);
}
