/**
 * 定时任务的槽位：
 *   1. 手动「现在发」不能占掉定时槽位（曾经 01:54 手跑把 07:45 这一档记成已执行，任务整天不响）。
 *   2. 同一档 15 分钟内手动发过就别再自动补一条，但这一档要记成已执行，否则每分钟重试。
 *   3. 任务一律发到当前会话；正文按行拆条（每行一条）。
 * Run: & $node task-slot-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-task-slot-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');
const { dueRunKey, dateKey } = await import('../lib/tasks.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const mkEngine = () => {
  const store = new BotStore();
  store.config.qqnt.testChat = '';
  store.config.quiet.enabled = false;
  store.config.quiet.peak.enabled = false;
  store.config.tasks = [];
  const logs = [];
  const sent = [];
  const state = { chat: '当前群', kind: 'group' };
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (kind, text) => logs.push(`[${kind}] ${text}`),
  });
  engine.client = {
    status: () => ({ running: true, connected: true, chat: state.chat, chatKind: state.kind, chatType: state.kind }),
    sendText: async (chatType, target, text) => {
      sent.push({ chatType, target, text: String(text) });
      return { ok: true };
    },
  };
  engine.lookup = async () => ({ searchText: '', forecastText: '', error: '跳过' });
  engine.complete = async () => '早，今天也开工了';
  engine.getSessionChat = () => ({
    ask: async () => ({ ok: false, error: '测试里不走会话' }),
    withInitiator: async (job) => job(),
  });
  return { engine, store, logs, sent, state };
};

let seq = 0;
const task = (extra = {}) => ({
  id: `slot-${++seq}`,
  label: '早安',
  time: '08:00',
  days: [],
  target: '',
  prompt: '说一句早安',
  enabled: true,
  once: false,
  maxChars: 60,
  ...extra,
});

/* ------------- 1. 手动跑不占槽位 ------------- */
{
  const { engine, store } = mkEngine();
  const t = task();
  store.config.tasks = [t];
  const result = await engine.runTask(t, { manual: true });
  const state = store.taskState(t.id);
  check('手动跑发得出去', result.ok === true, JSON.stringify(result));
  check('手动跑不写 lastRunKey', !state.lastRunKey, `lastRunKey=${state.lastRunKey}`);
  check('手动跑记 lastManualAt', Number(state.lastManualAt) > 0, `lastManualAt=${state.lastManualAt}`);
}

/* ------------- 2. 15 分钟内手动发过 → 自动那一档跳过 ------------- */
{
  const { engine, store, sent, logs } = mkEngine();
  const t = task();
  store.config.tasks = [t];
  const now = new Date();
  now.setHours(8, 5, 0, 0);
  store.noteTaskManual(t.id, now.getTime() - 2 * 60_000);
  logs.length = 0;
  const results = await engine.runDueTasks(now);
  check('同一档不再补发', sent.length === 0 && results.length === 0, JSON.stringify({ sent, results }));
  check('日志说明手动发过', logs.some((line) => /15 分钟内手动发过/.test(line)), logs.join(' | '));
  check('这一档仍记成已执行', store.taskState(t.id).lastRunKey === `${dateKey(now)}|08:00`, `lastRunKey=${store.taskState(t.id).lastRunKey}`);
}

/* ------------- 3. 手动发过 20 分钟 → 该响还是要响 ------------- */
{
  const { engine, store, sent } = mkEngine();
  const t = task();
  store.config.tasks = [t];
  const now = new Date();
  now.setHours(8, 5, 0, 0);
  store.noteTaskManual(t.id, now.getTime() - 20 * 60_000);
  const results = await engine.runDueTasks(now);
  check('20 分钟前手跑的这次照常执行', sent.length === 1 && results.length === 1, JSON.stringify({ sent, results }));
  check('执行后槽位被占上', store.taskState(t.id).lastRunKey === `${dateKey(now)}|08:00`);
}

/* ------------- 4. 任务一律发到当前会话（没有「指定会话名」） ------------- */
{
  const { engine, store, sent } = mkEngine();
  const t = task({ target: '别的群' });
  store.config.tasks = [t];
  const result = await engine.runTask(t, {});
  check('发到当前会话', sent[0]?.target === '当前群', JSON.stringify(sent));
  check('返回里会话名是当前会话', result.chat === '当前群', `chat=${result.chat}`);
}

/* ------------- 5. 正文按行拆成多条（每行一条） ------------- */
{
  const { engine, store, sent } = mkEngine();
  const t = task({ prompt: '分三行说：第一行、第二行、第三行' });
  store.config.tasks = [t];
  engine.complete = async () => '第一行\n第二行\n第三行';
  const result = await engine.runTask(t, {});
  check('分三行就发三条', sent.length === 3, JSON.stringify(sent));
  check('每条一行且顺序不变', sent.map((item) => item.text).join('|') === '第一行|第二行|第三行', JSON.stringify(sent.map((item) => item.text)));
  check('返回 ok', result.ok === true, JSON.stringify(result));
}

/* ------------- 7. dueRunKey 的基础语义没变 ------------- */
{
  const t = task();
  const before = new Date();
  before.setHours(7, 0, 0, 0);
  const after = new Date();
  after.setHours(8, 30, 0, 0);
  check('任务时间之前不 due', dueRunKey(t, before, '') === '', dueRunKey(t, before, ''));
  check('任务时间之后 due', dueRunKey(t, after, '') === `${dateKey(after)}|08:00`, dueRunKey(t, after, ''));
  check('已跑过就不 due', dueRunKey(t, after, `${dateKey(after)}|08:00`) === '');
}


/* ------------- 8. 旧版本误占的槽位会自动作废 ------------- */
{
  const { engine, store, sent, logs } = mkEngine();
  const t = task();
  store.config.tasks = [t];
  const now = new Date();
  now.setHours(8, 5, 0, 0);
  // 模拟旧版本：01:54 手跑，却把当天的 08:00 记成已执行
  store.noteTaskRun(t.id, `${dateKey(now)}|08:00`);
  store.state.tasks[t.id].lastRunAt = now.getTime() - 6 * 60 * 60_000;
  store.saveState();
  logs.length = 0;
  const results = await engine.runDueTasks(now);
  check('误占的记账被作废后照常执行', sent.length === 1 && results.length === 1, JSON.stringify({ sent, results }));
  check('日志说明是误占', logs.some((line) => /手动跑误占/.test(line)), logs.join(' | '));
}

/* ------------- 9. 正常执行过的记账不会被误作废 ------------- */
{
  const { engine, store, sent } = mkEngine();
  const t = task();
  store.config.tasks = [t];
  const now = new Date();
  now.setHours(8, 5, 0, 0);
  store.noteTaskRun(t.id, `${dateKey(now)}|08:00`);
  // 合法记账：真正在 08:00 那一档跑的，lastRunAt 就在计划时间附近（测试与真实时钟无关）。
  store.state.tasks[t.id].lastRunAt = now.getTime() + 2 * 60_000;
  store.saveState();
  const results = await engine.runDueTasks(now);
  check('正常记账不重复执行', sent.length === 0 && results.length === 0, JSON.stringify({ sent, results }));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
