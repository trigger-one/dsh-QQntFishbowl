/**
 * 轮次（episode）索引与旧对话检索的回归。
 * Run: & $node history-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-history-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const KEY = 'g:测试群';
const store = new BotStore();
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: () => {},
});

// 1) 一轮：开轮 → 说两句 → 静默收尾
const first = engine.startEpisode(KEY);
check('开一轮拿到轮次号', first === 1, `episode=${first}`);
engine.appendTranscript(KEY, { ts: Date.now(), dir: 'in', name: '好友甲', uin: '100000002', kind: 'text', text: '暗号是鲸鱼八号', episode: first, episodeAt: Date.now() });
engine.noteEpisodeSpeaker(KEY, '好友甲'); // 对方说话（没被回复也算在场）
engine.noteEpisodeSpeaker(KEY, '好友甲'); // 重复不该重复记
engine.noteEpisodeReply(KEY); // 不传人 = 机器人自己
engine.noteEpisodeReply(KEY, '群友丁');
const closed = engine.closeEpisode(KEY, '静默');
check('静默收尾写入结束时间', Boolean(closed?.sleepAt), JSON.stringify(closed));
check('记下说了几句', closed?.replies === 2, `replies=${closed?.replies}`);
check('在场人包含对方和我、不重复', JSON.stringify(closed?.speakers) === JSON.stringify(['好友甲', engine.config.persona.name, '群友丁']), JSON.stringify(closed?.speakers));
check('在场人不是会话名', !JSON.stringify(closed?.speakers ?? []).includes('测试群'), JSON.stringify(closed?.speakers));
check('开口过的轮不算空', closed?.empty === false, `empty=${closed?.empty}`);

// 2) 目录：能列出这一轮
const index = engine.historyIndex({ chatKey: KEY, last: 10 });
check('目录里有这一轮', index.count === 1 && index.episodes[0].episode === 1, JSON.stringify(index.episodes));
check('目录带唤醒时间', Number(index.episodes[0].wakeAt) > 0, JSON.stringify(index.episodes[0]));

// 3) 检索：关键词命中原文
const hit = engine.historySearch({ chatKey: KEY, query: '鲸鱼八号' });
check('关键词能搜到', hit.count === 1 && hit.hits[0].text.includes('鲸鱼八号'), JSON.stringify(hit.hits));
const miss = engine.historySearch({ chatKey: KEY, query: '不存在的话题' });
check('搜不到时返回空', miss.count === 0, JSON.stringify(miss.hits));

// 4) 取原文
const rows = engine.historyEpisodes({ chatKey: KEY, from: 1 });
check('能取回该轮原文', rows.count >= 1 && rows.rows.some((row) => row.text.includes('鲸鱼八号')), JSON.stringify(rows.rows));

// 5) 叫醒了没开口的轮：记 empty，不进最近窗口
const second = engine.startEpisode(KEY);
engine.closeEpisode(KEY, '没接话');
const recent = engine.recentEpisodes(KEY, 10);
check('空轮不进最近窗口', recent.length === 1 && recent[0].episode === 1, JSON.stringify(recent.map((item) => item.episode)));
check('轮次号继续递增', second === 2, `second=${second}`);

// 6) 重启后轮次号接着数（不重号）
const reopened = new BotStore();
const engine2 = new ChatEngine({ store: reopened, getLlm: () => null, getDefaultSelection: () => null, log: () => {} });
const third = engine2.startEpisode(KEY);
check('重载后轮次号接着走', third === 3, `third=${third}`);

// 7) 索引文件真的落在磁盘上
const idxFile = store.episodeIndexFile(KEY);
check('索引文件存在', fs.existsSync(idxFile), idxFile);
check('转写文件存在', fs.existsSync(store.chatLogFile(KEY)), store.chatLogFile(KEY));

engine.dispose();
engine2.dispose();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
