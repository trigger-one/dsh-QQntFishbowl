/**
 * 记忆总开关必须真的改变宿主层暴露给模型的工具集合：
 *   1. 启动时开启 → 历史/搜索工具在列表里；关闭 → 注销；再开启 → 回来。
 *   2. 启动时关闭 → 历史/搜索工具从来不在；开启 → 补注册。
 *   3. 注销只影响历史/搜索，qq_say / 表情 / 小本本这些基础工具不受影响。
 * Run: node memory-switch-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-memory-switch-'));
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

/** 模拟宿主 tools 服务：按名字登记，返回的 disposer 会真的从集合里移除。 */
function makeTools() {
  const names = new Set();
  return {
    names,
    register(definition) {
      names.add(definition.name);
      return () => names.delete(definition.name);
    },
  };
}

function makeSession(memoryEnabled) {
  const store = { config: { memory: { enabled: memoryEnabled } }, state: {} };
  const session = new SessionChat({
    getAgents: () => null,
    store,
    stickerTools: { list: async () => ({ total: 0, items: [] }), send: async () => ({}), collect: async () => ({}) },
    talkTools: new Proxy({}, { get: () => async () => ({ ok: true }) }),
    historyTools: new Proxy({}, { get: () => async () => ({ ok: true }) }),
    searchTools: { search: async () => ({ ok: true }) },
    notebookTools: new Proxy({}, { get: () => async () => ({ ok: true }) }),
    log: () => {},
  });
  return { session, store };
}

const CORE = ['qq_say', 'qq_wait_for_messages', 'qq_sleep', 'qq_sticker_list', 'qq_note_write'];
const MEMORY = ['qq_history_index', 'qq_history_episode', 'qq_history_search', 'qq_search'];
const hasAll = (names, wanted) => wanted.every((name) => names.has(name));
const hasAny = (names, wanted) => wanted.some((name) => names.has(name));

// ---------- 启动开启 ----------
{
  const { session, store } = makeSession(true);
  const tools = makeTools();
  session.registerGlobalTools({ tools });
  check('启动开启：基础工具在', hasAll(tools.names, CORE), [...tools.names].join(','));
  check('启动开启：历史/搜索工具在', hasAll(tools.names, MEMORY), [...tools.names].join(','));

  store.config.memory.enabled = false;
  const off = session.syncMemoryTools();
  check('关闭：sync 报告生效', off.enabled === false && off.changed === true, JSON.stringify(off));
  check('关闭：历史/搜索工具被注销', !hasAny(tools.names, MEMORY), [...tools.names].join(','));
  check('关闭：基础工具不受影响', hasAll(tools.names, CORE), [...tools.names].join(','));

  store.config.memory.enabled = true;
  const on = session.syncMemoryTools();
  check('再开启：sync 报告生效', on.enabled === true && on.changed === true, JSON.stringify(on));
  check('再开启：历史/搜索工具补注册回来', hasAll(tools.names, MEMORY), [...tools.names].join(','));
}

// ---------- 启动关闭 ----------
{
  const { session, store } = makeSession(false);
  const tools = makeTools();
  session.registerGlobalTools({ tools });
  check('启动关闭：基础工具在', hasAll(tools.names, CORE), [...tools.names].join(','));
  check('启动关闭：历史/搜索工具一开始就不在', !hasAny(tools.names, MEMORY), [...tools.names].join(','));

  store.config.memory.enabled = true;
  session.syncMemoryTools();
  check('启动关闭后开启：历史/搜索工具补注册', hasAll(tools.names, MEMORY), [...tools.names].join(','));
  check('启动关闭后开启：基础工具仍在', hasAll(tools.names, CORE), [...tools.names].join(','));
}

// ---------- 重复 sync 不重复注册 ----------
{
  const { session } = makeSession(true);
  const tools = makeTools();
  session.registerGlobalTools({ tools });
  const before = tools.names.size;
  const again = session.syncMemoryTools();
  check('状态没变时 sync 是空操作', again.changed === false && tools.names.size === before, JSON.stringify(again));
}

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结果 */
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
