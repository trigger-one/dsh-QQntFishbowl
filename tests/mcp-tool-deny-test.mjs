/**
 * QQ 会话作用域的工具屏蔽：
 *   1. 会 deny 掉宿主里的危险工具（pwsh/read/...）和 dsh-QQntFishbowl 自己的宿主工具；
 *   2. 也会 deny 掉 MCP 服务器的工具（`mcp__` 前缀）——SnowLuma 的 qq_get_unread_messages
 *      被模型误当成 dsh-QQntFishbowl 的工具去调，会报「获取未读消息失败：fetch failed」；
 *   3. 用真实 DSH 工具服务的 getAll() 取当前可用工具（而不是旧夹具里的 definitions()）；
 *   4. 固定拒绝名单完整下发（DSH 允许 deny 尚未注册的名字），另补当前 MCP/外来 qq_*；
 *   5. 不把保留的 run_code 程序入口传给 restrict（DSH 会直接报错）；cua_run_code 出现在 deny 里；
 *   6. 对 DSH 直接注入 Agent 自己的 cua_run_code 等工具再装 tools.guard，调用前强制拒绝；
 *   7. 会话自己的 qq_say / qq_wait_for_messages / qq_sleep 等 scoped 工具不在 deny 里。
 * Run: & $node mcp-tool-deny-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-mcp-deny-'));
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

const restricted = [];
const guards = [];
const registered = new Set();
const globals = [
  'pwsh',
  'read',
  'write',
  'cua_run_code',
  'dsh-QQntFishbowl_send',
  'web_search',
  'mcp__snowluma__qq_get_unread_messages',
  'mcp__snowluma__qq_send_message',
  'mcp__web-search-safe__web_fetch',
  'qq_get_unread_messages',
];

const session = new SessionChat({
  getAgents: () => null,
  store: { config: {}, state: {} },
  stickerTools: { list: async () => ({ total: 0, items: [] }), send: async () => ({}), collect: async () => ({}) },
  /* 退场/等待工具的桥：只要存在，registerTalkTools 才会把 qq_say 等注册进来。 */
  talkTools: new Proxy({}, { get: () => async () => ({ ok: true }) }),
  log: () => {},
});

const agentCtx = {
  tools: {
    register(definition) {
      registered.add(definition.name);
      return () => {};
    },
    getAll: () => globals.map((name) => ({ name })),
    restrict(filter) {
      restricted.push(filter);
      return () => {};
    },
    guard(fn) {
      guards.push(fn);
      return () => {};
    },
  },
  effect(fn) {
    return fn();
  },
  get: () => null,
};

session.personaSetup('你是一个 QQ 群友。')(agentCtx);
// qq_* 现在注册在宿主层（全局 + 按 Agent 归属生效）：personaSetup 只做 restrict，
// 工具由 registerGlobalTools 注册。GUI 点开同一会话时宿主组合的 Agent 也能拿到同一套。
session.registerGlobalTools(agentCtx);

check('restrict 被调用了一次', restricted.length === 1, JSON.stringify(restricted));
const deny = restricted[0]?.deny ?? [];
check('deny 里有宿主危险工具 pwsh', deny.includes('pwsh'), JSON.stringify(deny));
check('deny 里有桌面操作工具 cua_run_code', deny.includes('cua_run_code'), JSON.stringify(deny));
check('deny 里没有 DSH 保留的 run_code 程序入口', !deny.includes('run_code'), JSON.stringify(deny));
check('deny 里有项目宿主工具 dsh-QQntFishbowl_send', deny.includes('dsh-QQntFishbowl_send'), JSON.stringify(deny));
check(
  'deny 里有 MCP 的读消息工具',
  deny.includes('mcp__snowluma__qq_get_unread_messages'),
  JSON.stringify(deny),
);
check(
  'deny 里有 MCP 的其它工具',
  deny.includes('mcp__snowluma__qq_send_message') && deny.includes('mcp__web-search-safe__web_fetch'),
  JSON.stringify(deny),
);
check(
  'deny 里有无前缀的 MCP 工具（qq_get_unread_messages）',
  deny.includes('qq_get_unread_messages'),
  JSON.stringify(deny),
);
check('deny 里没有普通搜索工具 web_search', !deny.includes('web_search'), JSON.stringify(deny));
check(
  '固定拒绝名单不依赖工具此刻是否已注册',
  deny.includes('acp_status') && deny.includes('load_workspace_dependencies'),
  JSON.stringify(deny),
);
check(
  'deny 里没有会话自己的 qq_say/qq_wait_for_messages/qq_sleep',
  !deny.includes('qq_say') && !deny.includes('qq_wait_for_messages') && !deny.includes('qq_sleep'),
  JSON.stringify(deny),
);
check(
  'qq_say 等会话工具由宿主层全局注册',
  session.globalToolsRegistered === true && registered.has('qq_say') && registered.has('qq_sleep'),
  [...registered].join(','),
);
check('注册了一次执行守卫', guards.length === 1);
const guard = guards[0] ?? (() => undefined);
check('执行守卫拒绝 DSH 自己注入的 cua_run_code', typeof guard({ name: 'cua_run_code' }) === 'string');
check('执行守卫拒绝保留的 run_code', typeof guard({ name: 'run_code' }) === 'string');
check('执行守卫拒绝宿主工具、MCP 与外来 qq_*', ['pwsh', 'mcp__snowluma__qq_send_message', 'qq_get_unread_messages'].every((name) => typeof guard({ name }) === 'string'));
check('执行守卫放行 qq_say 与普通搜索工具', guard({ name: 'qq_say' }) === undefined && guard({ name: 'web_search' }) === undefined);
session.personaSetup('你是一个 QQ 群友。')(agentCtx);
check('同一 Agent 重复 setup 不重复安装守卫或 restrict', guards.length === 1 && restricted.length === 1);

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
