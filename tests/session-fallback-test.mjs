/**
 * 写句柄冲突：唯一性优先——先反复续用；仍被活动实例占着时**共用那个活 Agent**，绝不新建同名世代。
 *   1. 续用一直失败、又有活动实例占用 → 直接接管它（adopted），不 create、不换世代、旧目录保留；
 *      （为什么可以共用：qq_* 工具现在注册在宿主层、按 Agent 归属生效，GUI 组合的 Agent 也带同一套）
 *   2. 续用失败但**没有**活动实例（句柄残留）→ 才换世代，旧 -gN 目录仍在磁盘；
 *   3. 续用第二次成功 → 沿用原会话，不换世代。
 * Run: & $node session-fallback-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-fallback-'));
process.env.DSH_HOME = tmp;

const { SessionChat } = await import('../lib/session.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const makeSession = (id) => {
  const dir = path.join(tmp, 'sessions', '--workspace--', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zst'), 'x');
  return dir;
};

const OLD = makeSession('dsh-QQntFishbowl-p-abc-g3');
const state = { agentSessions: { 'p:测试': 'dsh-QQntFishbowl-p-abc' }, sessionGeneration: 3 };
const store = { state, saveState() {} };
const handle = (id) => ({ agent: { id }, dispose: async () => {} });

const makeAgents = ({ alive = true, succeedOnResume = 0, createCalls = [], resumeCalls = [] } = {}) => {
  const live = { id: 'dsh-QQntFishbowl-p-abc', followup: async () => ({}) }
  return {
  createCalls,
  resumeCalls,
  async create({ sessionId }) {
    createCalls.push(sessionId);
    if (sessionId === 'dsh-QQntFishbowl-p-abc-g3') {
      const error = new Error('session "dsh-QQntFishbowl-p-abc-g3" already exists');
      error.code = 'ALREADY_EXISTS';
      throw error;
    }
    return handle(sessionId);
  },
  async resume({ resumeSessionId }) {
    resumeCalls.push(resumeSessionId);
    if (succeedOnResume > 0 && resumeCalls.length >= succeedOnResume) return handle(resumeSessionId);
    throw new Error(`session "${resumeSessionId}" is already owned by an active write handle`);
  },
  get() {
    return alive ? live : undefined;
  },
  };
};

/* ----------------------- 1. 活动实例占着 → 共用它，不新建 ----------------------- */
{
  const createCalls = [];
  const resumeCalls = [];
  const agents = makeAgents({ alive: true, createCalls, resumeCalls });
  let purgeCalls = 0;
  const session = new SessionChat({
    getAgents: () => agents,
    store,
    retryDelayMs: 5,
    resumeRetries: 2,
    log: () => {},
  });
  session.purge = async () => {
    purgeCalls += 1;
    throw new Error('不应在写句柄冲突时 purge');
  };
  const entry = await session.ensureAgent('p:测试');
  check('共用活 Agent 并标成 adopted', entry.adopted === true, JSON.stringify(entry.adopted));
  check('沿用的还是原会话', entry.sessionId === 'dsh-QQntFishbowl-p-abc-g3', entry.sessionId);
  check('共用的是那个活实例', entry.agent?.id === 'dsh-QQntFishbowl-p-abc', entry.agent?.id);
  check('绝不新建世代', createCalls.filter((id) => id !== 'dsh-QQntFishbowl-p-abc-g3').length === 0, JSON.stringify(createCalls));
  check('续用试了 1+2 次', resumeCalls.length === 3, JSON.stringify(resumeCalls));
  check('旧世代目录仍在磁盘上', fs.existsSync(OLD));
  check('没有 purge 旧世代', purgeCalls === 0, String(purgeCalls));
  check('世代号没动', state.sessionGeneration === 3, String(state.sessionGeneration));
  check('登记行没动', state.agentSessions['p:测试'] === 'dsh-QQntFishbowl-p-abc', state.agentSessions['p:测试']);
  await entry.handle.dispose();
  check('卸载插件时不会 dispose 别人的 Agent', entry.agent?.id === 'dsh-QQntFishbowl-p-abc', entry.agent?.id);
  session.sessions.clear();
}

/* ----------------------- 2. 句柄残留（没有活动实例）→ 才换世代 ----------------------- */
{
  const createCalls = [];
  const agents = makeAgents({ alive: false, createCalls });
  const session = new SessionChat({
    getAgents: () => agents,
    store,
    retryDelayMs: 5,
    resumeRetries: 2,
    log: () => {},
  });
  const started = Date.now();
  const entry = await session.ensureAgent('p:测试');
  const elapsed = Date.now() - started;
  check('残留才换世代', entry.sessionId === 'dsh-QQntFishbowl-p-abc-g4', entry.sessionId);
  check('重试过两拍才换', elapsed >= 10, `${elapsed}ms`);
  check('新建了一个世代会话', createCalls.length === 2 && createCalls[1] === 'dsh-QQntFishbowl-p-abc-g4', JSON.stringify(createCalls));
  check('旧目录仍在', fs.existsSync(OLD));
  check('世代号加一', state.sessionGeneration === 4, String(state.sessionGeneration));
}

/* ----------------------- 3. 第二次续用成功 → 沿用原会话 ----------------------- */
{
  const createCalls = [];
  const resumeCalls = [];
  const agents = makeAgents({ alive: true, succeedOnResume: 2, createCalls, resumeCalls });
  const session = new SessionChat({
    getAgents: () => agents,
    store,
    retryDelayMs: 5,
    resumeRetries: 3,
    log: () => {},
  });
  const entry = await session.ensureAgent('p:测试');
  check('续用成功沿用原会话', entry.sessionId === 'dsh-QQntFishbowl-p-abc-g3', entry.sessionId);
  check('没有新建', createCalls.length === 1 && createCalls[0] === 'dsh-QQntFishbowl-p-abc-g3', JSON.stringify(createCalls));
  check('重试后成功', resumeCalls.length === 2, JSON.stringify(resumeCalls));
}

/* ----------------------- 4. 后台搜索借身份：续用磁盘会话，不新建 ----------------------- */
{
  const createCalls = [];
  const resumeCalls = [];
  const agents = makeAgents({ alive: false, succeedOnResume: 1, createCalls, resumeCalls });
  const session = new SessionChat({ getAgents: () => agents, store, retryDelayMs: 5, resumeRetries: 2, log: () => {} });
  const entry = await session.resumeForInitiator('p:测试');
  check('借身份续用了磁盘上的会话', entry?.sessionId === 'dsh-QQntFishbowl-p-abc-g3', entry?.sessionId);
  check('借身份没有新建会话', createCalls.length === 0, JSON.stringify(createCalls));
  check('借身份只续用一次', resumeCalls.length === 1, JSON.stringify(resumeCalls));
  const again = await session.resumeForInitiator('p:测试');
  check('第二次直接用内存里的 agent', again === entry && resumeCalls.length === 1, `${again === entry} ${resumeCalls.length}`);
  session.sessions.clear();
}

/* ----------------------- 5. 没有登记过的聊天 → 不借、不新建 ----------------------- */
{
  const createCalls = [];
  const resumeCalls = [];
  const agents = makeAgents({ alive: false, createCalls, resumeCalls });
  const session = new SessionChat({ getAgents: () => agents, store, retryDelayMs: 5, resumeRetries: 2, log: () => {} });
  const entry = await session.resumeForInitiator('p:从没聊过');
  check('没登记过的聊天不借身份', entry === null, String(entry));
  check('也不为它新建会话', createCalls.length === 0 && resumeCalls.length === 0, `${createCalls.length}/${resumeCalls.length}`);
}

/* ----------------------- 6. 会话被 DSH 查看时 → 临时共用活 Agent ----------------------- */
{
  const resumeCalls = [];
  const agents = makeAgents({ alive: true, resumeCalls });
  const session = new SessionChat({ getAgents: () => agents, store, retryDelayMs: 5, resumeRetries: 2, log: () => {} });
  const entry = await session.resumeForInitiator('p:测试');
  check('被查看时共用活 Agent', entry?.adopted === true && entry?.agent?.id === 'dsh-QQntFishbowl-p-abc', `${entry?.adopted} ${entry?.agent?.id}`);
  check('仍然没新建会话', resumeCalls.length === 1, JSON.stringify(resumeCalls));
}

/* ----------------------- 7. 共用活 Agent 时也要补做 setup ----------------------- */
{
  const setupCalls = [];
  const agentCtx = { systemPrompt: { section: () => () => {} }, tools: { definitions: () => [{ name: 'pwsh' }], restrict: () => () => {} }, effect: (fn) => fn(), get: () => null };
  const live = { id: 'dsh-QQntFishbowl-p-abc', followup: async () => ({}), ctx: agentCtx };
  const agents = {
    async create() { throw new Error('session "dsh-QQntFishbowl-p-abc-g3" already exists') },
    async resume() { throw new Error('session is already owned by an active write handle') },
    get() { return live },
  };
  const session = new SessionChat({
    getAgents: () => agents,
    store,
    retryDelayMs: 1,
    resumeRetries: 1,
    log: () => {},
  });
  const entry = await session.ensureAgent('p:测试', {
    setup: (ctx, agent) => { setupCalls.push({ ctx, agent }) },
  });
  check(
    '共用活 Agent 时执行 setup（补挂系统注入/工具限制）',
    entry.adopted === true && setupCalls.length === 1 && setupCalls[0].ctx === agentCtx && setupCalls[0].agent === live,
    JSON.stringify(setupCalls.length),
  );
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
