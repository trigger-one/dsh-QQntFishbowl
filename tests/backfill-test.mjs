/**
 * 历史回填：拿到新的「名字 → QQ 号」后，把这一份聊天记录里的旧行补齐。
 * Run: & $node backfill-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-backfill-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
  }
};

const KEY = 'g:示例群';
const rows = [
  { at: '2026-11-23T17:48:30.884Z', dir: 'in', name: '好友甲', uin: '', text: '笑死', episode: 0 },
  { at: '2026-11-23T17:50:00.000Z', dir: 'in', name: '群友丙', uin: '', text: '我这边也下雨', episode: 1 },
  { at: '2026-11-23T17:51:00.000Z', dir: 'out', name: '测试号', uin: '', text: '下雨了', episode: 1 },
  { at: '2026-11-23T17:52:00.000Z', dir: 'in', name: '群友乙', uin: '100000004', text: '在吗', episode: 2 },
  { at: '2026-11-23T17:53:00.000Z', dir: 'in', name: '未知', uin: '', text: '[图片]', episode: 2 },
  { at: '2026-11-23T17:54:00.000Z', dir: 'in', name: '旁人', uin: '999999', text: '别的事', episode: 2 },
];

const writeRows = (list) => {
  const file = store.chatLogFile(KEY);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${list.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return file;
};
const readRows = () => store.readChatLog(KEY);

const store = new BotStore(() => {});
writeRows(rows);

// 1) 空 uin + 名字对得上 → 填号
let done = store.backfillIdentity(KEY, { name: '群友丙', uin: '100000003' });
let after = readRows();
check('空 uin 的行被填上号', after[1].uin === '100000003' && done.filledUin === 1, JSON.stringify(done));
check('填号只动 uin，其它字段原样', after[1].text === '我这边也下雨' && after[1].episode === 1);
check('只填名字相同的行', after[0].uin === '' && after[5].uin === '999999');

// 2) 号码已对上、名字变旧 → 改成新名字（改名场景）
done = store.backfillIdentity(KEY, { name: '乙', uin: '100000004' });
after = readRows();
check('改名时历史行跟着改名', after[3].name === '乙' && done.renamed === 1, JSON.stringify(done));
check('改名不动号码', after[3].uin === '100000004');

// 3) 自己发的行永不回填
done = store.backfillIdentity(KEY, { name: '测试号', uin: '100000001' });
after = readRows();
check('自己发的行不回填', after[2].uin === '' && done.filledUin === 0, JSON.stringify(done));

// 4) 名字对不上的空行不回填（未知 / 旁人）
check('未知的名字保持空 uin', after[4].uin === '');

// 5) 幂等：重复跑不再改动文件
const before = fs.readFileSync(store.chatLogFile(KEY), 'utf8');
done = store.backfillIdentity(KEY, { name: '群友丙', uin: '100000003' });
check('重复回填不改动（changed=0）', done.changed === 0, JSON.stringify(done));
check('重复回填不重写文件', fs.readFileSync(store.chatLogFile(KEY), 'utf8') === before);
check('行数不变', readRows().length === rows.length);

// 6) 缺参数不动手
check('没有号 / 没有名字 = 不动', store.backfillIdentity(KEY, { name: '', uin: '1' }).changed === 0 && store.backfillIdentity(KEY, { name: '好友甲', uin: '' }).changed === 0);

// 7) 私聊只有一个人：同样按名字+号补齐
const PRIV = 'p:好友甲';
const privFile = store.chatLogFile(PRIV);
fs.mkdirSync(path.dirname(privFile), { recursive: true });
fs.writeFileSync(privFile, `${[{ at: 'x', dir: 'in', name: '好友甲', uin: '', text: '在吗' }, { at: 'y', dir: 'out', name: '测试号', uin: '', text: '在' }].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
const privDone = store.backfillIdentity(PRIV, { name: '好友甲', uin: '100000002' });
const privRows = store.readChatLog(PRIV);
check('私聊对面那行被填号', privRows[0].uin === '100000002' && privDone.filledUin === 1);
check('私聊自己那行不动', privRows[1].uin === '');

// 8) 引擎：同名冲突时跳过回填并且只提醒一次
const conflictStore = {
  nameIsAmbiguous: () => true,
  backfillIdentity: () => {
    throw new Error('冲突时不该调用回填');
  },
};
const engine = new ChatEngine({
  store: conflictStore,
  client: { connected: false, status: () => ({ chatKind: 'group', chat: '示例群' }) },
  config: {},
  log: () => {},
});
const note = engine.backfillTranscript(KEY, '鱼鱼', '123456');
check('冲突时跳过回填', String(note).includes('同名冲突'), note);
engine.backfillTranscript(KEY, '鱼鱼', '123456');
check('冲突只提醒一次', engine.conflictNoticed.size === 1);

// 9) 引擎：正常回填会把数量写进日志文案
const okStore = {
  nameIsAmbiguous: () => false,
  backfillIdentity: () => ({ filledUin: 2, renamed: 1, changed: 3 }),
};
const engine2 = new ChatEngine({ store: okStore, client: {}, config: {}, log: () => {} });
check('正常回填回报数量', engine2.backfillTranscript(KEY, '好友甲', '100000002') === '，回填 2 行 uin、改名 1 行');

// 10) 历史轮次的「在场」：用转写里的真实名字重建（老版本写的是会话名）
const REB = 'g:重建群';
const rebFile = store.chatLogFile(REB);
fs.mkdirSync(path.dirname(rebFile), { recursive: true });
fs.writeFileSync(
  rebFile,
  `${[
    { at: 'a', dir: 'in', name: '阿甲', uin: '1', text: '喂', episode: 1 },
    { at: 'b', dir: 'out', name: '测试号', uin: '', text: '在', episode: 1 },
    { at: 'c', dir: 'in', name: '阿乙', uin: '2', text: '我也在', episode: 2 },
    { at: 'd', dir: 'in', name: '阿甲', uin: '1', text: '嗯', episode: 2 },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n')}\n`,
  'utf8',
);
store.writeEpisodeIndex(REB, { 1: { wakeAt: 1, replies: 1, speakers: ['重建群'] }, 2: { wakeAt: 2, replies: 0, speakers: ['重建群'] } });
const rebuilt = store.rebuildEpisodeSpeakers(REB);
const rebIndex = store.readEpisodeIndex(REB);
check('重建在场人：改了两轮', rebuilt.updated === 2, JSON.stringify(rebuilt));
check('重建在场人：第一轮是我和对方', JSON.stringify(rebIndex['1'].speakers) === JSON.stringify(['阿甲', '测试号']), JSON.stringify(rebIndex['1'].speakers));
check('重建在场人：第二轮按说话顺序', JSON.stringify(rebIndex['2'].speakers) === JSON.stringify(['阿乙', '阿甲']), JSON.stringify(rebIndex['2'].speakers));
check('重建在场人：幂等', store.rebuildEpisodeSpeakers(REB).updated === 0);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
