/**
 * 定时任务播报只由任务内容决定：
 *   1. 任务直连的系统提示只放人设，不再追加「只发一条 / 不要 Markdown / 口语化」这类规则；
 *   2. 任务提示词只放任务内容（以及检索结果、表情包这类工具/数据注入）；
 *   3. 正文按行拆成多条发送，不再截断成一条。
 * Run: & $node task-prompt-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  config.persona.prompt = '你是鱼鱼，在 QQ 群聊天。';
  config.quiet.enabled = false;
  const entries = [];
  const store = {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
    addLog(kind, text, extra = {}) {
      entries.push({ seq: entries.length + 1, kind, text, ...extra });
      return entries[entries.length - 1];
    },
    bumpStat(name) {
      this.state.stats[name] = (this.state.stats[name] ?? 0) + 1;
    },
    touchChat(key, patch) {
      this.state.chats[key] = { ...(this.state.chats[key] ?? {}), ...patch };
    },
    recordUsage() {},
    saveState() {},
    appendChatLog() {
      return '';
    },
    noteTaskRun() {},
    noteTaskManual() {},
    entries,
  };
  return store;
}

function makeEngine(store) {
  const calls = { generate: [], deliver: [] };
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (...args) => store.addLog(...args),
  });
  engine.attachClient({
    connected: true,
    status: () => ({ connected: true, chat: '任务测试群', chatKind: 'group' }),
    sendText: async () => ({ ok: true }),
  });
  engine.taskBlocker = () => '';
  engine.lookup = async () => ({ text: '', query: '', error: '' });
  engine.generate = async (args) => {
    calls.generate.push(args);
    return { text: args.__reply ?? '' };
  };
  engine.deliver = async (args) => {
    calls.deliver.push(args);
    return { sent: args.parts.length, drilled: false };
  };
  engine.sendSticker = async () => true;
  return { engine, calls };
}

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

/* 1. 系统提示只放人设；任务提示只有任务内容 */
{
  const store = makeStore();
  const { engine, calls } = makeEngine(store);
  engine.generate = async (args) => { calls.generate.push(args); return { text: '早安，今天也要开心' }; };
  const task = { id: 't1', label: '早安', time: '08:00', days: [], prompt: '发一句早安，语气轻松一点', enabled: true };
  await engine.runTask(task, { manual: true });
  const gen = calls.generate[0] ?? {};
  check('系统提示就是人设', gen.system === '你是鱼鱼，在 QQ 群聊天。', String(gen.system));
  check('任务提示带任务内容', String(gen.prompt).includes('发一句早安，语气轻松一点'), String(gen.prompt));
  check('不再要求只发一条', !/只发一条|只输出要发送的那一条/.test(String(gen.prompt) + String(gen.system)));
  check('不再限制长度', !/长度控制|整条消息的预算|字以内/.test(String(gen.prompt)));
  check('不再规定语气与 Markdown', !/口语化|不要用 Markdown|不要加引号/.test(String(gen.prompt)));
  check('单行仍发一条', calls.deliver[0]?.parts?.length === 1 && calls.deliver[0].parts[0] === '早安，今天也要开心', JSON.stringify(calls.deliver[0]?.parts));
}

/* 2. 多行正文按行拆成多条 */
{
  const store = makeStore();
  const { engine, calls } = makeEngine(store);
  engine.generate = async () => ({ text: '第一行\n第二行\n\n第三行' });
  const task = { id: 't2', label: '三条', time: '09:00', days: [], prompt: '分三条发：一、二、三', enabled: true };
  await engine.runTask(task, { manual: true });
  check('按行拆成三条', JSON.stringify(calls.deliver[0]?.parts) === JSON.stringify(['第一行', '第二行', '第三行']), JSON.stringify(calls.deliver[0]?.parts));
}

/* 3. 长正文不再被截断 */
{
  const store = makeStore();
  const { engine, calls } = makeEngine(store);
  const long = '长'.repeat(1200);
  engine.generate = async () => ({ text: long });
  const task = { id: 't3', label: '长文', time: '10:00', days: [], prompt: '发一段长文', enabled: true, maxChars: 100 };
  await engine.runTask(task, { manual: true });
  check('不再按 maxChars 截断', calls.deliver[0]?.parts?.[0]?.length === 1200, String(calls.deliver[0]?.parts?.[0]?.length));
}

/* 4. 检索结果仍作为数据注入，且不附带格式规则 */
{
  const store = makeStore();
  const { engine, calls } = makeEngine(store);
  engine.lookup = async () => ({ text: '北京今天 25 度有雨', query: '北京天气', error: '' });
  engine.generate = async (args) => { calls.generate.push(args); return { text: '今天北京 25 度，有雨' }; };
  const task = { id: 't4', label: '天气', time: '07:45', days: [], prompt: '播报北京今天的天气', enabled: true };
  await engine.runTask(task, { manual: true });
  const prompt = String(calls.generate[0]?.prompt ?? '');
  check('检索结果仍注入', prompt.includes('北京今天 25 度有雨') && prompt.includes('联网查了一下'), prompt.slice(0, 120));
  check('检索注入不带格式规则', !/只发一条|长度控制|口语化/.test(prompt), prompt.slice(0, 120));
}

/* 5. 可选功能（天气模块）成功时：数据注入，跳过联网搜索 */
{
  const store = makeStore();
  const { engine, calls } = makeEngine(store);
  let lookups = 0;
  engine.lookup = async () => {
    lookups += 1;
    return { text: '联网搜索结果', query: '北京天气', error: '' };
  };
  engine.features = {
    list: [
      {
        id: 'weather',
        title: '测试天气',
        taskData: async ({ kind, text }) => {
          check('功能模块收到任务文本', kind === 'weather' && String(text).includes('北京'), `${kind}/${text}`);
          return { text: '【天气数据】北京 晴 25℃' };
        },
      },
    ],
  };
  engine.generate = async (args) => {
    calls.generate.push(args);
    return { text: '北京今天晴，25 度' };
  };
  const task = { id: 't5', label: '天气', time: '07:45', days: [], prompt: '播报北京今天的天气', enabled: true };
  await engine.runTask(task, { manual: true });
  const prompt = String(calls.generate[0]?.prompt ?? '');
  check('功能数据注入任务提示', prompt.includes('【天气数据】北京 晴 25℃'), prompt.slice(0, 160));
  check('功能数据成功时跳过联网搜索', lookups === 0, `lookups=${lookups}`);
}

/* 6. 可选功能失败时：提示里带失败原因，并退回联网搜索 */
{
  const store = makeStore();
  const { engine, calls } = makeEngine(store);
  let lookups = 0;
  engine.lookup = async () => {
    lookups += 1;
    return { text: '北京今天 25 度有雨', query: '北京天气', error: '' };
  };
  engine.features = {
    list: [
      {
        id: 'weather',
        title: '测试天气',
        taskData: async () => ({ error: '高德 Key 未配置' }),
      },
    ],
  };
  engine.generate = async (args) => {
    calls.generate.push(args);
    return { text: '今天北京 25 度，有雨' };
  };
  const task = { id: 't6', label: '天气', time: '07:45', days: [], prompt: '播报北京今天的天气', enabled: true };
  await engine.runTask(task, { manual: true });
  const prompt = String(calls.generate[0]?.prompt ?? '');
  check('功能失败原因写进提示', prompt.includes('高德 Key 未配置'), prompt.slice(0, 160));
  check('功能失败时退回联网搜索', lookups === 1, `lookups=${lookups}`);
  check('退回搜索的结果仍注入', prompt.includes('北京今天 25 度有雨'), prompt.slice(0, 160));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
