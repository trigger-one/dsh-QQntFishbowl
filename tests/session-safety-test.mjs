/**
 * 审计 M02/M03/M07：安全初始化必须可验证，失败不能放行；
 * 临时 Agent 必须原地接管；恢复状态不明时不能误建 -gN。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-safety-'));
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
const throwsQQ = (fn, phase) => {
  try { fn(); return false; } catch (error) { return error?.name === 'QQSetupError' && (!phase || error.phase === phase); }
};

const makeCtx = () => {
  const state = { sections: [], restrictCalls: 0, guardCalls: 0 };
  const ctx = {
    systemPrompt: { section: (value) => { state.sections.push(value); return () => {}; } },
    tools: {
      getAll: () => [{ name: 'pwsh' }, { name: 'qq_say' }],
      restrict: () => { state.restrictCalls += 1; return () => {}; },
      guard: () => { state.guardCalls += 1; return () => {}; },
    },
    effect: (fn) => fn(),
    get: () => null,
  };
  return { ctx, state };
};
const makeSession = (getAgents, state = { agentSessions: {}, chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} }) => new SessionChat({
  getAgents: () => getAgents,
  store: { state, saveState() {}, get config() { return { persona: { name: '测试鱼', prompt: '测试人设', systemPrompt: '' } }; } },
  retryDelayMs: 1,
  resumeRetries: 0,
  log: () => {},
});

/* 1. personaSetup 的 commit 在 guard 失败时拒绝；修复后重试只补失败阶段。 */
{
  const session = makeSession(null);
  const { ctx, state } = makeCtx();
  const originalGuard = ctx.tools.guard;
  ctx.tools.guard = () => { throw new Error('guard unavailable'); };
  const setup = session.personaSetup('人设', '');
  const result = setup(ctx);
  check('personaSetup 自身仍可调用（兼容旧测试）', typeof result?.commit === 'function');
  check('commit 在 guard 失败时抛出 QQSetupError', throwsQQ(() => result.commit(), 'guard'));
  check('section 与 restrict 已尝试，guard 失败被记录', state.sections.length === 1 && state.restrictCalls === 1);
  ctx.tools.guard = originalGuard;
  const repaired = setup(ctx).commit();
  check('修复 guard 后 commit 成功', repaired.state === 'ok' && repaired.guard === 'ok', JSON.stringify(repaired));
  check('重试未重复注册成功阶段', state.sections.length === 1 && state.restrictCalls === 1 && state.guardCalls === 1, JSON.stringify(state));
}

/* 2. restrict 抛错时必须拒绝，不能静默放行。 */
{
  const session = makeSession(null);
  const { ctx } = makeCtx();
  ctx.tools.restrict = () => { throw new Error('restrict exploded'); };
  const result = session.personaSetup('人设', '')(ctx);
  check('restrict 抛错 commit 失败', throwsQQ(() => result.commit(), 'restrict'));
}

/* 3. adopted live Agent 的 setup 失败：不采用、不进 sessions、不换世代。 */
{
  const state = { agentSessions: { 'p:live': 'dsh-QQntFishbowl-p-live' }, sessionGeneration: 1, chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} };
  const ctxHolder = makeCtx();
  const live = { id: 'dsh-QQntFishbowl-p-live', followup: async () => ({}), ctx: ctxHolder.ctx };
  const createIds = [];
  const agents = {
    async create({ sessionId }) { createIds.push(sessionId); const e = new Error('session already exists'); e.name = 'SessionAlreadyExistsError'; throw e; },
    async resume() { const e = new Error('session is already owned by an active write handle'); e.name = 'SessionAlreadyOwnedError'; throw e; },
    get: () => live,
  };
  const session = makeSession(agents, state);
  session.storedFor = () => 'dsh-QQntFishbowl-p-live';
  const originalRestrict = ctxHolder.ctx.tools.restrict;
  ctxHolder.ctx.tools.restrict = () => { throw new Error('restrict exploded'); };
  let error = null;
  try { await session.ensureAgent('p:live', { setup: session.personaSetup('人设', '') }); } catch (e) { error = e; }
  check('adopted setup 失败会向调用方抛错', error?.name === 'QQSetupError' && error.phase === 'restrict', error?.message);
  check('adopted setup 失败不写 sessions', session.sessions.size === 0);
  check('adopted setup 失败不换世代', state.sessionGeneration === 1 && createIds.every((id) => id === 'dsh-QQntFishbowl-p-live'), `${state.sessionGeneration}/${JSON.stringify(createIds)}`);
  ctxHolder.ctx.tools.restrict = originalRestrict;
  const entry = await session.ensureAgent('p:live', { setup: session.personaSetup('人设', '') });
  check('修复后重试采用同一 Agent 并记录安全状态', session.sessions.get('p:live') === entry && entry.safety?.state === 'ok' && entry.adopted === true);
  check('修复后没有新建世代', state.sessionGeneration === 1 && createIds.every((id) => id === 'dsh-QQntFishbowl-p-live'), JSON.stringify(createIds));
}

/* 4. 临时搜索 Agent 被正式聊天原地接管：setup 一次、复用原 Agent、不 create。 */
{
  const { ctx, state: counts } = makeCtx();
  const agent = { id: 'dsh-QQntFishbowl-p-tmp', followup: async () => ({}), ctx };
  const handle = { agent, dispose: async () => {} };
  let createCalls = 0;
  const agents = { async create() { createCalls += 1; throw new Error('不应新建'); }, async resume() { return handle; }, get: () => agent };
  const session = makeSession(agents);
  const bindCalls = []; const titleCalls = []; const attachCalls = [];
  session.bind = (...args) => bindCalls.push(args);
  session.titleSession = async () => { titleCalls.push(1); };
  session.attachWorkspace = async () => { attachCalls.push(1); };
  session.sessions.set('p:tmp', { handle, agent, chatKey: 'p:tmp', sessionId: 'dsh-QQntFishbowl-p-tmp', plainId: 'dsh-QQntFishbowl-p-tmp', busy: false, temporary: true });
  const entry = await session.ensureAgent('p:tmp', { setup: session.personaSetup('人设', '') });
  check('临时 Agent 原地转为正式 entry', entry.temporary === false && entry.agent === agent && session.sessions.get('p:tmp') === entry);
  check('接管只执行一次安全初始化', counts.sections.length === 1 && counts.restrictCalls === 1 && counts.guardCalls === 1 && entry.safety?.state === 'ok');
  check('接管补 bind/title/attach', bindCalls.length === 1 && titleCalls.length === 1 && attachCalls.length === 1);
  check('接管没有 create 新会话', createCalls === 0);
  await session.ensureAgent('p:tmp', { setup: session.personaSetup('人设 2', '') });
  check('后续正常复用不再重复接管副作用', bindCalls.length === 1 && titleCalls.length === 1 && counts.restrictCalls === 1);
}

/* 5. 临时 Agent 接管首次 setup 失败：保留 entry 供重试，ask 不能 followup。 */
{
  const { ctx } = makeCtx();
  let followups = 0;
  const agent = { id: 'dsh-QQntFishbowl-p-fail', followup: async () => { followups += 1; return {}; }, ctx };
  ctx.tools.restrict = () => { throw new Error('temporary restrict exploded'); };
  const handle = { agent, dispose: async () => {} };
  const session = makeSession({ async create() { throw new Error('不应 create'); } });
  session.titleSession = async () => {};
  session.attachWorkspace = async () => {};
  const entry = { handle, agent, chatKey: 'p:fail', sessionId: 'dsh-QQntFishbowl-p-fail', plainId: 'dsh-QQntFishbowl-p-fail', busy: false, temporary: true };
  session.sessions.set('p:fail', entry);
  let error = null;
  try { await session.ask('p:fail', 'hello', { setup: session.personaSetup('人设', '') }); } catch (e) { error = e; }
  check('临时 Agent setup 失败时 ask 抛错且不 followup', error && followups === 0 && entry.temporary === true && entry.safety?.state === 'failed', error?.message);
  check('失败后保留原 entry/handle 以便重试', session.sessions.get('p:fail') === entry && entry.handle === handle);
}

/* 6. 恢复遇到未知错误/查询异常/缺 followup：不创建 -gN。 */
for (const kind of ['resume-timeout', 'get-throws', 'get-malformed']) {
  const state = { agentSessions: { 'p:unknown': 'dsh-QQntFishbowl-p-unknown' }, sessionGeneration: 1, chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} };
  const createCalls = [];
  const agents = {
    async create({ sessionId }) { createCalls.push(sessionId); const e = new Error('session already exists'); e.name = 'SessionAlreadyExistsError'; throw e; },
    async resume() {
      if (kind === 'resume-timeout') throw new Error('timeout waiting for session store');
      const e = new Error('session is already owned by an active write handle'); e.name = 'SessionAlreadyOwnedError'; throw e;
    },
    get() {
      if (kind === 'get-throws') throw new Error('agents.get is unavailable');
      if (kind === 'get-malformed') return { id: 'not-a-followup-agent' };
      return undefined;
    },
  };
  const session = makeSession(agents, state);
  session.storedFor = () => 'dsh-QQntFishbowl-p-unknown';
  let error = null;
  try { await session.ensureAgent('p:unknown'); } catch (e) { error = e; }
  check(`${kind}：报告状态未知且不建 -gN`, error?.name === 'SessionRestoreUnknownError' && createCalls.length === 1 && state.sessionGeneration === 1, `${error?.name} / ${JSON.stringify(createCalls)}`);
  check(`${kind}：不写 sessions`, session.sessions.size === 0);
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
