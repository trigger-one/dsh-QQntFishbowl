/**
 * 「dsh-QQntFishbowl · QQ 聊天」分区：
 *   1. 目录不存在时被建出来；
 *   2. workspaceRegistry.create(dir, title) 收到正确参数，返回的**实体**会被交出去（会话用它 attach）；
 *   3. 重复调用幂等（同一实体、同一标题，不报错）；
 *   4. SessionChat.attachWorkspace() 把会话挂进分区表且只挂一次；
 *   5. 没有 workspaceRegistry 时降级：目录照用，只记一条 info；
 *   6. 目录建不出来（路径被文件占住）时退回 process.cwd()，并记一条 warn。
 * Run: & $node workspace-partition-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-workspace-'));
const { ensureQQWorkspace, SessionChat } = await import('../lib/session.js');
const TITLE = 'dsh-QQntFishbowl · QQ 聊天';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const makeWorkspace = (dir) => {
  const attached = [];
  return {
    id: 'ws-1',
    path: dir,
    title: TITLE,
    attached,
    async setTitle(title) {
      this.title = title;
    },
    async attachSession(id) {
      attached.push(id);
    },
  };
};

/* ----------------------- 1. 创建 + 登记 ----------------------- */
{
  const rootDir = path.join(tmp, 'data');
  const logs = [];
  const calls = [];
  const expected = path.join(rootDir, 'workspace');
  const ws = makeWorkspace(expected);
  const registry = {
    async create(dir, title) {
      calls.push({ dir, title });
      return ws;
    },
  };
  const got = await ensureQQWorkspace({ rootDir, registry, log: (kind, text) => logs.push(`[${kind}] ${text}`) });
  check('目录被创建', fs.existsSync(expected) && fs.statSync(expected).isDirectory());
  check('返回的是分区实体且路径就是分区目录', got === ws && got.path === expected, String(got?.path ?? got));
  check('registry 收到目录与标题', calls.length === 1 && calls[0].dir === expected && calls[0].title === TITLE, JSON.stringify(calls));
  check('记了分区日志', logs.some((line) => /QQ 聊天分区：dsh-QQntFishbowl · QQ 聊天/.test(line)), logs.join(' | '));

  /* 幂等：再调一次仍然是同一个实体，不抛错 */
  const again = await ensureQQWorkspace({ rootDir, registry, log: () => {} });
  check('重复调用幂等', again === ws, String(again?.id));

  /* 旧标题的分区被就地改名 */
  const old = makeWorkspace(expected);
  old.title = '鱼缸 · QQ 聊天';
  await ensureQQWorkspace({ rootDir, registry: { create: async () => old }, log: () => {} });
  check('旧分区标题被同步为项目名', old.title === TITLE, old.title);
}

/* ----------------------- 2. 会话挂进分区表 ----------------------- */
{
  const ws = makeWorkspace('/tmp/never');
  const sessionChat = new SessionChat({
    getAgents: () => null,
    store: null,
    workspace: async () => ws,
    log: () => {},
  });
  const first = await sessionChat.attachWorkspace('dsh-QQntFishbowl-p-abc-g1');
  const second = await sessionChat.attachWorkspace('dsh-QQntFishbowl-p-abc-g1');
  check('attachWorkspace 调到了分区的 attachSession', first === true && ws.attached.length === 1, JSON.stringify(ws.attached));
  check('同一个会话只挂一次（幂等）', second === true && ws.attached.length === 1);
  const other = await sessionChat.attachWorkspace('dsh-QQntFishbowl-g-xyz-g2');
  check('别的会话分别挂', other === true && ws.attached.length === 2, JSON.stringify(ws.attached));
}

/* ----------------------- 3. 没有 workspaceRegistry ----------------------- */
{
  const rootDir = path.join(tmp, 'data2');
  const logs = [];
  const got = await ensureQQWorkspace({ rootDir, registry: null, log: (kind, text) => logs.push(`[${kind}] ${text}`) });
  const expected = path.join(rootDir, 'workspace');
  check('没有 registry 时目录照用', got === expected && fs.existsSync(expected), String(got));
  check('没有 registry 时记一条 info', logs.some((line) => /没有 workspaceRegistry/.test(line)), logs.join(' | '));
}

/* ----------------------- 4. 目录建不出来（路径被文件占住） ----------------------- */
{
  const blocked = path.join(tmp, 'blocked');
  fs.writeFileSync(blocked, 'not a directory');
  const logs = [];
  const got = await ensureQQWorkspace({
    rootDir: blocked,
    registry: { create: async () => ({ path: '/never', title: 'x' }) },
    log: (kind, text) => logs.push(`[${kind}] ${text}`),
  });
  check('建不出目录时退回 process.cwd()', got === process.cwd(), String(got));
  check('建不出目录时记一条 warn', logs.some((line) => /^\[warn\]/.test(line) && /分区目录建不出来/.test(line)), logs.join(' | '));
}

/* ----------------------- 5. 重载后补挂（reconcileWorkspace） ----------------------- */
{
  const ws = makeWorkspace('/tmp/never');
  const logs = [];
  const sessionChat = new SessionChat({
    getAgents: () => null,
    store: {
      state: {
        agentSessions: {
          'p:abc': 'dsh-QQntFishbowl-p-abc-g1',
          'g:xyz': 'dsh-QQntFishbowl-g-xyz-g2',
          'p:other': 'plain-session',
          'p:dup': 'dsh-QQntFishbowl-p-abc-g1',
        },
      },
    },
    workspace: async () => ws,
    log: (kind, text) => logs.push(`[${kind}] ${text}`),
  });
  // 磁盘上的实际会话带世代后缀；注册表里存的是基础 id——补挂时要用真实 id。
  sessionChat.storedFor = (base) => (base === 'dsh-QQntFishbowl-p-abc-g1' || base === 'dsh-QQntFishbowl-g-xyz-g2' ? `${base}-g21` : '');
  const first = await sessionChat.reconcileWorkspace();
  check('reconcile 只补项目前缀且去重', first.attached === 2 && first.total === 2, JSON.stringify(first));
  check('补挂用的是磁盘上的真实 id', JSON.stringify(ws.attached) === JSON.stringify(['dsh-QQntFishbowl-p-abc-g1-g21', 'dsh-QQntFishbowl-g-xyz-g2-g21']), JSON.stringify(ws.attached));
  check('补挂写了一条 info 日志', logs.some((line) => /分区会话表已补齐：2 条/.test(line)), logs.join(' | '));
  const second = await sessionChat.reconcileWorkspace();
  check('再补一次不重复挂', second.attached === 0 && ws.attached.length === 2, JSON.stringify(second));
  const empty = new SessionChat({ getAgents: () => null, store: { state: { agentSessions: {} } }, workspace: async () => ws, log: () => {} });
  const none = await empty.reconcileWorkspace();
  check('没有登记时不动作', none.attached === 0 && none.total === 0, JSON.stringify(none));
}

/* ----------------------- 6. 建会话时把分区目录写进 meta.cwd ----------------------- */
{
  const ws = makeWorkspace('/tmp/never');
  const calls = [];
  const agents = {
    async create(options) {
      calls.push(options);
      return { id: options.sessionId, followup: async () => {} };
    },
    async resume() {
      throw new Error('resume should not be used');
    },
    get: () => undefined,
  };
  const cwd = path.join(tmp, 'workspace-root');
  const sessionChat = new SessionChat({
    getAgents: () => agents,
    cwd,
    workspace: async () => ws,
    store: { state: { agentSessions: {} } },
    log: () => {},
  });
  const entry = await sessionChat.ensureAgent('p:cwd-probe');
  check('agents.create 的 meta.cwd 就是分区目录', calls.length === 1 && calls[0].meta?.cwd === cwd, JSON.stringify(calls[0]?.meta));
  check('建完会话也挂进分区表', ws.attached.includes(entry.sessionId), `${entry.sessionId} / ${JSON.stringify(ws.attached)}`);
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
