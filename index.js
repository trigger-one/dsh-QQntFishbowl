/**
 * Host half of the QQ bot bundle.
 *
 * Responsibilities:
 *  - own the QQNT UI-automation transport (no NapCat / SnowLuma / protocol hooking);
 *  - run the autonomous chat engine on top of the Host `llm` service;
 *  - expose a small JSON API under `/dsh-QQntFishbowl-api/*` for the Client management page;
 *  - register agent tools and the project's session command.
 */
import { BotStore, resolveActiveRoot, resolveDataDir, defaultConfig } from './lib/store.js';
import {
  ensureAccountDir,
  markVerified,
  migrateLegacy,
  readSettings,
  resolveActiveAccount,
  scanAccounts,
  accountPaths,
  writeSettings,
} from './lib/account.js';
import { QqntUiClient } from './lib/qqnt.js';
import { ChatEngine } from './lib/engine.js';
import { isPlainObject } from './lib/util.js';
import {
  SessionChat,
  ensureQQWorkspace,
  DEFAULT_SYSTEM_PROMPT,
  describePromptInjection,
} from './lib/session.js';
import { loadFeatures, describeFeatures, migratableFeatureDirs } from './lib/features.js';
import { startContextTtl } from './lib/context-ttl.js';
import {
  applyDataRootMigration,
  legacyDataRoots,
  relocateBoundQQSessions,
  migrateLegacySessions,
  migrateLegacyState,
  migrateLegacyWorkspaces,
  migrateRenamedDataDir,
} from './lib/migrate.js';
import { Notebook } from './lib/notebook.js';
import { syncStickerLibrary } from './lib/sticker-sync.js';
import { builtinHolidayYears, fetchHolidayTable, resolveDay, setRemoteHolidayTables } from './lib/holidays.js';
import { resolveAllowedImagePath, ImagePathError } from './lib/image-path.js';
import { readFile } from 'node:fs/promises';
import fs from 'node:fs';
import path, { basename } from 'node:path';
import {
  API_PREFIX,
  HEADER_GUARD,
  LEGACY_HEADER_GUARDS,
  PROJECT_NAME,
  DATA_DIR_NAME,
  TOOL_PREFIX,
  COMMAND_NAME,
  COMMAND_ID,
} from './lib/identity.js';

function pluginDataBases() {
  return [
    process.env.DSH_HOME && path.join(process.env.DSH_HOME, 'plugin-data'),
    path.join(process.env.USERPROFILE || process.env.HOME || process.cwd(), '.dsh', 'plugin-data'),
    path.join(process.cwd(), '.dsh', 'plugin-data'),
  ].filter(Boolean)
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function textResult(value) {
  const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return [{ type: 'text', text: body }];
}

/** Pull the first JSON object out of a model reply (models like to wrap it in fences). */
function parseJsonLoose(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = raw.replace(/^```(?:json)?/i, '').replace(/```$/g, '').trim();
  const attempt = (value) => {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };
  const direct = attempt(fenced) ?? attempt(raw);
  if (direct && typeof direct === 'object') return direct;
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const cut = attempt(fenced.slice(start, end + 1));
    if (cut && typeof cut === 'object') return cut;
  }
  return null;
}

const MAX_BODY_BYTES = 512 * 1024;

/** Adapt one Node request into the fetch-style Request the router works on. */
async function toRequest(req, origin) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
  }
  let body;
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new Error('请求体过大');
      chunks.push(chunk);
    }
    if (chunks.length > 0) body = Buffer.concat(chunks);
  }
  return new Request(new URL(req.url ?? '/', origin), { method, headers, body });
}

/** Adapt the fetch-style Response back onto the Node response. */
async function writeResponse(res, response) {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    try {
      res.setHeader(name, value);
    } catch {
      /* ignore invalid header names */
    }
  });
  res.end(Buffer.from(await response.arrayBuffer()));
}

const RELEASE_TIMEOUT_MS = 15_000
/** In-flight cleanup of an earlier activation (Cordis unload path). */
const pendingReleases = new Set()

function waitFor(promise, timeoutMs) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timeout: true }), Math.max(1, timeoutMs))
  })
  return Promise.race([
    Promise.resolve(promise).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    ),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Hot reload activates the new plugin before the old one is unloaded. Wait for
 * the previous instance to drain turns/handles before any migration touches the
 * data directory or DSH session files. Exported for tests.
 */
export async function releasePreviousInstance({ timeoutMs = RELEASE_TIMEOUT_MS } = {}) {
  if (pendingReleases.size > 0) {
    const pending = Promise.allSettled([...pendingReleases])
    const waited = await waitFor(pending, timeoutMs + 1000)
    if (waited.timeout) {
      return { ok: false, hadPrevious: true, timeout: true, error: '等待旧实例清理超时', migrationBlocked: true }
    }
    const settled = Array.isArray(waited.value) ? waited.value : []
    if (settled.some((item) => item.status === 'rejected' || item.value?.ok === false)) {
      return { ok: false, hadPrevious: true, error: '旧实例清理未完成', migrationBlocked: true }
    }
  }
  const previous = globalThis.__dshQQntFishbowlInstance
  if (!previous || (typeof previous.release !== 'function' && typeof previous.dispose !== 'function')) {
    return { ok: true, hadPrevious: false, migrationBlocked: false }
  }
  globalThis.__dshQQntFishbowlInstance = null
  const task = typeof previous.release === 'function'
    ? previous.release('插件重载', timeoutMs)
    : previous.dispose()
  const result = await waitFor(task, timeoutMs + 1000)
  if (result.timeout) {
    return { ok: false, hadPrevious: true, timeout: true, error: '等待旧实例释放超时', migrationBlocked: true }
  }
  if (!result.ok) {
    return { ok: false, hadPrevious: true, error: result.error, migrationBlocked: true }
  }
  if (result.value && result.value.ok === false) {
    return { ok: false, hadPrevious: true, error: result.value.error || '旧实例未在限定时间内排空', migrationBlocked: true }
  }
  return { ok: true, hadPrevious: true, value: result.value, migrationBlocked: false }
}

/**
 * Activation wrapper: Cordis only reports a generic failure to the UI, so any
 * throw during setup is also appended to a log file next to the plugin data.
 */
export async function apply(ctx, pluginConfig = {}) {
  try {
    // A21: the previous activation may still be finishing a turn or writing state.
    // Release it (with a bounded wait) before any migration starts.
    const release = await releasePreviousInstance()
    return applyInner(ctx, pluginConfig, { release })
  } catch (error) {
    // The profile's DSH_HOME and the user-level ~/.dsh disagree in some installs, so write to
    // every plausible location instead of guessing which one the store used.
    const homes = [
      process.env.DSH_HOME && path.join(process.env.DSH_HOME, 'plugin-data', DATA_DIR_NAME),
      path.join(process.env.USERPROFILE || process.env.HOME || process.cwd(), '.dsh', 'plugin-data', DATA_DIR_NAME),
      path.join(process.cwd(), '.dsh', 'plugin-data', DATA_DIR_NAME),
    ].filter(Boolean)
    for (const dir of homes) {
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(path.join(dir, 'boot-error.log'), `[${new Date().toISOString()}] ${error?.stack ?? String(error)}\n\n`)
      } catch {
        /* the wrapper must never hide the original failure */
      }
    }
    throw error
  }
}

function applyInner(ctx, pluginConfig = {}, options = {}) {
  const release = isPlainObject(options?.release) ? options.release : {}
  const migrationBlocked = release.migrationBlocked === true
  const migrationNotes = []
  const migrationLog = (kind, text) => migrationNotes.push([kind, text])
  // Everything the plugin knows about one QQ account lives in `accounts/<QQ号>/`; the account is
  // learned from the most recently written QQNT data folder, never from a stored password.
  if (migrationBlocked) {
    migrationLog('warn', `旧实例未能在限定时间内释放，跳过启动迁移（旧数据保持原样）：${release.error ?? '未知原因'}`)
  } else {
    try {
      const renamed = migrateRenamedDataDir({ bases: pluginDataBases(), log: migrationLog })
      if (renamed?.recovered?.length) {
        migrationLog('info', `旧数据目录恢复/指针修正：${renamed.recovered.join('；')}`)
      }
    } catch (error) {
      migrationLog('warn', `迁移旧数据目录失败：${error?.message ?? error}`)
    }
  }
  // `settings.json`（数据根指针 + 账号绑定）永远在默认根；业务数据跟着 `settings.dataRoot` 走。
  const settingsRoot = resolveDataDir();
  let rootDir = settingsRoot;
  {
    const bootPointer = readSettings(settingsRoot);
    rootDir = resolveActiveRoot(bootPointer);
  }
  const oldDataRoots = legacyDataRoots({ bases: pluginDataBases() });
  const isSessionLive = (id) => {
    if (!id) return false;
    try {
      return Boolean(ctx.get('agents')?.get?.(id));
    } catch {
      return false;
    }
  };
  let sessionMigration = { moved: [], skipped: [], mapping: {} };
  if (!migrationBlocked) {
    try {
      sessionMigration = migrateLegacySessions({ rootDir, oldRoots: oldDataRoots, log: migrationLog, isLive: isSessionLive });
    } catch (error) {
      migrationLog('warn', `迁移 DSH 会话失败：${error?.message ?? error}`);
    }
    try {
      migrateLegacyState({ rootDir, log: migrationLog, mappings: sessionMigration.mapping });
    } catch (error) {
      migrationLog('warn', `迁移账号会话映射失败：${error?.message ?? error}`);
    }
  }
  const resolved = resolveActiveAccount(rootDir);
  let activeUin = resolved.uin;
  const bootAccountPaths = accountPaths(rootDir, activeUin);
  // First run with the new layout: move the flat files into the account folder BEFORE the store
  // creates anything there. `BotStore` writes `config.json` and the transcript folders on load, and
  // a destination that already exists used to make the move skip the real data.
  let bootMigration = null;
  if (activeUin && !migrationBlocked) {
    try {
      bootMigration = migrateLegacy(rootDir, activeUin);
    } catch (error) {
      bootMigration = { error };
    }
  }
  const store = new BotStore(null, { root: rootDir, dir: bootAccountPaths.dir });
  // Activation failures used to be invisible: the ring buffer can only be read through the very
  // HTTP route that a failed registration never mounts. Mirror warn/error (and explicit info
  // breadcrumbs) to a file so a broken activation can be diagnosed from disk.
  const logFile = (() => {
    try {
      const dir = store.dir;
      fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, 'plugin.log');
    } catch {
      return '';
    }
  })();
  const log = (kind, text, extra) => {
    store.addLog(kind, text, extra);
    if (!logFile || kind === 'debug') return;
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${kind} ${text}\n`);
    } catch {
      /* logging must never break the plugin */
    }
  };
  store.log = log;
  for (const [kind, text] of migrationNotes) log(kind, text);

  // 节假日表：把上次同步的结果装回内存（内置表只当兜底），日历判定立刻按它走。
  try {
    const loaded = setRemoteHolidayTables(store.holidayRemote());
    if (loaded > 0) log('info', `已载入 ${loaded} 个年份的联网节假日表`);
  } catch (error) {
    log('warn', `载入节假日表失败：${error?.message ?? error}`);
  }

  // First run with the new layout: report what the pre-store migration moved (done above).
  if (bootMigration) {
    if (bootMigration.error) {
      log('warn', `迁移旧数据失败：${bootMigration.error?.message ?? bootMigration.error}`);
    } else if (bootMigration.moved?.length || bootMigration.skipped?.length) {
      log(
        'info',
        `已把旧的聊天数据搬进 accounts/${activeUin}/（${bootMigration.moved.join('、') || '无'}）${bootMigration.backupDir ? `，备份在 ${bootMigration.backupDir}` : ''}${bootMigration.skipped?.length ? `，未搬：${bootMigration.skipped.join('、')}` : ''}`,
      );
    }
  }
  if (activeUin) {
    try {
      ensureAccountDir(rootDir, activeUin, { detectedBy: 'dir', nickname: store.state.bot?.nickname || '' });
      log('info', `当前账号 #${activeUin}，数据目录 ${path.relative(rootDir, store.dir) || '.'}`);
    } catch (error) {
      log('warn', `准备账号目录失败：${error?.message ?? error}`);
    }
  } else {
    log('warn', '还没有识别到 QQ 账号：请在 QQ 里登录并打开任意会话，插件会自动绑定（数据暂存 accounts/_pending）');
  }

  // The previous activation was released by apply() before any migration ran (A21).

  if (isPlainObject(pluginConfig) && Object.keys(pluginConfig).length > 0) {
    try {
      store.patchConfig(pluginConfig);
    } catch (error) {
      log('warn', `插件配置合并失败：${error?.message ?? error}`);
    }
  }

  const getLlm = () => {
    try {
      return ctx.get('llm');
    } catch {
      return undefined;
    }
  };
  const getDefaultSelection = () => {
    try {
      return ctx.get('agentDefaultModel')?.currentSelection?.();
    } catch {
      return undefined;
    }
  };

  const engine = new ChatEngine({
    store,
    getLlm,
    getDefaultSelection,
    getWeb: () => {
      try {
        return ctx.get('web') ?? null;
      } catch {
        return null;
      }
    },
    getSessionChat: () => sessionChat,
    getAccount: () => {
      const uin = String(activeUin ?? '');
      if (!uin) return {};
      try {
        const settings = readSettings(settingsRoot);
        return {
          uin,
          filesDir: settings.accounts?.[uin]?.documentsDir || '',
          tencentFiles: settings.ntqq?.tencentFiles ?? '',
        };
      } catch {
        return { uin };
      }
    },
    getAttachments: () => {
      try {
        return ctx.get('attachments') ?? null;
      } catch {
        return null;
      }
    },
    log,
  });

  // 上次进程没来得及收尾的轮次，启动时按「中断」补上结束时间。
  try {
    engine.closeStaleEpisodes?.();
  } catch (error) {
    log('warn', `清理未结束的轮次失败：${error?.message ?? error}`);
  }

  const client = new QqntUiClient({
    store,
    log,
    driverPath: store.config.qqnt.driverPath || undefined,
    onEvent: (msg) => {
      engine.handleMessage(msg).catch((error) => log('error', `处理消息失败：${error?.message ?? error}`));
    },
  });
  engine.attachClient(client);

  // Route B: QQ chats can be answered by a real DSH session instead of a raw
  // llm.stream call, so the reply runs with the session's own route and tools.
  // QQ 聊天分区：目录同步建好（会话 cwd 立刻用它），登记分区标题异步做；
  // 任何一步失败都只记日志——分区是「更好」，不是「必须」。
  let qqCwd = path.join(rootDir, 'workspace');
  try {
    fs.mkdirSync(qqCwd, { recursive: true });
  } catch (error) {
    qqCwd = process.cwd();
    log('warn', `QQ 聊天分区目录建不出来（${error?.message ?? error}），会话仍用 ${process.cwd()}`);
  }
  let qqWorkspace = null;
  let workspaceRegistry = null;
  {
    try {
      workspaceRegistry = ctx.get('workspaceRegistry') ?? null;
    } catch {
      workspaceRegistry = null;
    }
    // 插件先于 workspaceRegistry 完成装载是正常的（重启后尤其明显）：Cordis 的
    // `ctx.inject` 会在服务可用时回调；不要在这一刻把 null 缓存成永久结果。
    let resolveWorkspaceReady = () => {};
    const workspaceRegistryReady = new Promise((resolve) => { resolveWorkspaceReady = resolve; });
    if (workspaceRegistry?.create) resolveWorkspaceReady(workspaceRegistry);
    else {
      try {
        ctx.inject(['workspaceRegistry'], (workspaceCtx) => {
          let registry = null;
          try {
            registry = workspaceCtx.get('workspaceRegistry') ?? null;
          } catch {
            registry = null;
          }
          if (!registry?.create) return;
          workspaceRegistry = registry;
          resolveWorkspaceReady(registry);
        });
      } catch (error) {
        log('warn', `等待 workspaceRegistry 失败：${error?.message ?? error}`);
      }
    }
    let workspaceMigration = null;
    const migrateWorkspacesOnce = (registry) => {
      // A22/A21: never remove old workspace registrations while the previous
      // instance or session migration could still be using the old cwd.
      if (migrationBlocked) return Promise.resolve([]);
      if (!workspaceMigration) {
        workspaceMigration = migrateLegacyWorkspaces({ registry, oldRoots: oldDataRoots, log })
          .catch((error) => log('warn', `迁移旧 DSH 分区失败：${error?.message ?? error}`));
      }
      return workspaceMigration;
    };
    // 会话必须在分区登记完成后才能挂进去，而 applyInner 是同步的：先拿 promise，
    // SessionChat 真正建会话时再 await（见 SessionChat.attachWorkspace）。
    qqWorkspace = async () => {
      let registry = workspaceRegistry;
      if (!registry?.create) {
        registry = await Promise.race([
          workspaceRegistryReady,
          new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
        ]);
        if (registry?.create) workspaceRegistry = registry;
      }
      // A22: create the new workspace first; only remove old registrations when
      // the replacement is actually available and every old session has moved.
      const workspace = await ensureQQWorkspace({ rootDir, registry: registry?.create ? registry : workspaceRegistry, log });
      if (registry?.create && workspace && typeof workspace.attachSession === 'function') {
        await migrateWorkspacesOnce(registry);
      }
      return workspace;
    };
    qqWorkspace.ensureRegistry = async () => {
      if (!workspaceRegistry?.create) await workspaceRegistryReady;
      if (workspaceRegistry?.create) {
        const workspace = await ensureQQWorkspace({ rootDir, registry: workspaceRegistry, log });
        if (workspace && typeof workspace.attachSession === 'function') {
          await migrateWorkspacesOnce(workspaceRegistry);
        }
      }
      return workspaceRegistry;
    };
  }
  // 鱼鱼的小本本：notes.key（加密方式 + DPAPI 包裹的密钥）与 notes.bin（密文）都在账号目录下，
  // 只通过下面四个 qq_note_* 工具给 QQ 会话的模型用；设置页/HTTP 接口不碰它。
  const notebook = new Notebook({ dir: store.dir, log });
  const sessionChat = new SessionChat({
    getAgents: () => {
      try {
        return ctx.get('agents') ?? null;
      } catch {
        return null;
      }
    },
    // 所有新会话都落在项目分区里；旧会话在启动迁移时搬到新分区。
    cwd: qqCwd,
    // 建好会话后把它挂进分区的会话表（GUI 按这张表分组，光写 header 不会自动归位）。
    workspace: qqWorkspace,
    store,
    getSessionController: () => {
      try {
        return ctx.get('sessionController') ?? null;
      } catch {
        return null;
      }
    },
    // The QQ session reaches the sticker library through two scoped tools instead of a pasted
    // candidate list, which keeps the per-turn prompt small.
    stickerTools: {
      list: (args) => engine.stickerToolList(args),
      send: (args) => engine.stickerToolSend(args),
      // 收藏是一个完整动作：收进库 → 同步 → 识别含义 → 返回带含义的结果；描述失败不影响「已经收进来」。
      collect: async (args) => finishCollect(await engine.stickerToolCollect(args ?? {})),
    },
    // 长回合的三件工具：发言（qq_say）、等待（qq_wait_for_messages）、退场（qq_sleep）。
    // 发言走工具后，turn 不再「问一句就结束」，而是由模型自己决定说、听、还是睡。
    // 联网检索也是同一个出口：任务与聊天都走 engine.lookup()，只有查询内容不同。
    searchTools: {
      search: async (args, chatKey) => {
        const query = String(args?.query ?? '').trim();
        log('debug', `模型要联网查「${query.slice(0, 40)}」`);
        return engine.searchTool(args ?? {}, chatKey || engine.currentChatKey || '');
      },
    },
    // 小本本：模型自己决定记什么，插件只负责加密落盘与按日期/页码取回。
    notebookTools: {
      write: (args) => notebook.write(args),
      read: (args) => notebook.read(args),
      edit: (args) => notebook.edit(args),
      remove: (args) => notebook.remove(args),
    },
    talkTools: {
      say: async (args, chatKey) => {
        const key = chatKey || engine.currentChatKey || '';
        const list = Array.isArray(args?.messages) ? args.messages : [];
        log('debug', `模型发言 ${list.length} 条到 ${key || '当前会话'}`);
        const result = await engine.sayInTurn(args ?? {}, key);
        if (result?.ok === false) log('warn', `qq_say 失败：${result.error}`);
        return result;
      },
      wait: async (args, chatKey) => {
        const key = chatKey || engine.currentChatKey || '';
        const purpose = args?.purpose === 'reply' ? 'reply' : 'messages';
        const startedAt = Date.now();
        log('debug', `模型在等 ${key || '当前会话'}（${purpose}，最多 ${Math.round((args?.timeoutMs ?? 60_000) / 1000)}s）`);
        const result = await engine.waitInTurn(args ?? {}, key);
        log(
          'debug',
          `等待结束：${result.newMessages?.length ?? 0} 条新消息，用时 ${Math.round((Date.now() - startedAt) / 1000)}s` +
            (result.timedOut ? '（超时，没人说话）' : ''),
        );
        return result;
      },
      sleep: async (args, chatKey) => {
        const key = chatKey || engine.currentChatKey || '';
        const result = await engine.sleepInTurn(args ?? {}, key);
        if (result?.ok === false) log('debug', `模型想退场但被拒：${result.error}`);
        return result;
      },
    },
    // 旧对话检索：会话只带最近 10 轮，更早的按需翻 `chats/<会话>.jsonl`。
    historyTools: {
      index: (args) => engine.historyIndex(args ?? {}),
      episodes: (args) => engine.historyEpisodes(args ?? {}),
      search: (args) => engine.historySearch(args ?? {}),
    },
    log,
  });

  // 可选功能宿主：<数据根>/extras/<名字>/index.mjs。模块缺失/加载失败都不影响本体。
  const features = { dir: '', list: [], errors: [], byId: new Map() };
  engine.features = features;
  sessionChat.features = features;
  const featuresReady = loadFeatures({ rootDir, log })
    .then((host) => {
      Object.assign(features, host);
      if (host.list.length) log('info', '可选功能已就绪：' + host.list.map((item) => item.id).join(' '));
      return host;
    })
    .catch((error) => {
      log('warn', '可选功能加载失败：' + (error?.message ?? error));
      return null;
    });

  // 上下文保留（session context TTL）：全局 `agent/pre-step` 监听，只认「插件当前正在
  // 使用的 QQ 会话」。engine.currentChatKey 在 startTurn 里更新；监听器会再核对
  // sessionId 是否带项目前缀、是否就是这个聊天的会话——没有正在使用的会话就不动手。
  const activeSessionInfo = () => {
    const chatKey = engine.currentChatKey || '';
    if (!chatKey) return null;
    const entry = sessionChat.sessions?.get?.(chatKey);
    const sessionId = entry?.sessionId || entry?.agent?.session?.id || '';
    if (!sessionId) return null;
    return {
      chatKey,
      sessionId,
      kind: chatKey.startsWith('g:') ? 'group' : 'private',
      title: sessionChat.titleFor(chatKey),
    };
  };
  const contextTtl = startContextTtl({
    ctx,
    store,
    log,
    getActive: activeSessionInfo,
  });

  // 当前账号登记在 agentSessions 里的 DSH 会话。只动这些会话，其他工作区和其它账号的会话保持原样。
  const boundSessionIds = () => {
    const agentSessions = store.state?.agentSessions;
    if (!agentSessions || typeof agentSessions !== 'object') return [];
    const ids = [];
    for (const value of Object.values(agentSessions)) {
      const base = String(value ?? '');
      if (!base) continue;
      const id = sessionChat.storedFor(base) || base;
      if (id.startsWith(`${PROJECT_NAME}-`)) ids.push(id);
    }
    return [...new Set(ids)];
  };

  // 把数据根迁移到 targetRoot 时，一起迁移当前账号绑定的会话并更新 DSH 工作区成员关系。
  const relocateBoundSessionsToRoot = async (targetRoot) => {
    const ids = boundSessionIds();
    if (!ids.length) return { ok: true, moved: [], memberships: { detached: [], attached: [], warnings: [] } };
    let registry = workspaceRegistry;
    if (!registry?.create) {
      const ready = await waitFor(qqWorkspace.ensureRegistry(), 2500);
      if (ready.ok && ready.value?.create) registry = ready.value;
      else log('warn', '数据根迁移时 DSH workspaceRegistry 尚未就绪，绑定会话的工作区成员关系稍后需要再次同步');
    }
    try {
      await ensureQQWorkspace({ rootDir: targetRoot, registry: registry?.create ? registry : null, log });
    } catch (error) {
      log('warn', `数据根迁移时准备新工作区失败：${error?.message ?? error}`);
    }
    for (const id of ids) sessionChat.attached.delete(id);
    try {
      return await relocateBoundQQSessions({
        ids,
        rootDir: targetRoot,
        registry: registry?.create ? registry : null,
        log,
        isLive: isSessionLive,
      });
    } catch (error) {
      return {
        ok: false,
        moved: [],
        error: `绑定会话迁移失败：${error?.message ?? error}`,
        memberships: { detached: [], attached: [], warnings: [] },
      };
    }
  };

  // qq_* 工具注册在宿主层（而不是 agent setup 里）：GUI 点开同一个会话时宿主会自己组合
  // Agent，不跑我们的 setup，只有全局注册 + 归属判断才能让那边的 Agent 也拿到同一套工具。
  // 注册动作放在下面的 `ctx.inject(['webServer','tools'])` 里——`tools` 是注入的服务，
  // 没有 inject 声明的 ctx 取它会直接抛「cannot get property tools without inject」。

  // 重载/重启后恢复分区：之前只切换了数据根、没来得及迁走绑定的会话时，在这里把文件和工作区
  // 成员关系一并补迁。已经迁好的会话只做成员关系校准，不会重复搬动。
  let boundRelocationBusy = false;
  let boundRelocationStopped = false;
  const tryRelocateBoundSessions = async (reason = '启动时补迁') => {
    if (boundRelocationStopped || boundRelocationBusy) return;
    const ids = boundSessionIds();
    if (!ids.length || ids.some(isSessionLive)) {
      // 活跃会话由 DSH 的 Agent 持有；这时改 cwd 会被它的写锁边界拒绝，也会让 GUI 指向错误工作区。
      // 等 agent/disposed 后再试，避免用重启或杀进程的办法强搬。
      if (reason === '启动时补迁' && ids.length) {
        log('info', '绑定会话仍在 DSH 中使用，暂缓迁移到新工作区；关闭该会话或重启 DSH 后会自动补迁');
      }
      return;
    }
    boundRelocationBusy = true;
    try {
      const relocated = await relocateBoundSessionsToRoot(rootDir);
      if (boundRelocationStopped) return;
      if (!relocated.ok) log('warn', `${reason}绑定会话失败：${relocated.error ?? '未知错误'}`);
      for (const warning of relocated.memberships?.warnings ?? []) log('warn', warning);
      const registry = await qqWorkspace.ensureRegistry();
      if (registry) await sessionChat.reconcileWorkspace();
    } catch (error) {
      log('warn', `补挂 QQ 分区会话失败：${error?.message ?? error}`);
    } finally {
      boundRelocationBusy = false;
    }
  };
  void tryRelocateBoundSessions('启动时补迁');
  try {
    // DSH 没有公开的“卸载一个 Agent”接口。会话从 GUI 退出或宿主释放时只会发这个事件；
    // 监听它而不是轮询，可以在不打断用户聊天的前提下完成只剩下文件的工作区迁移。
    ctx.on('agent/disposed', (payload) => {
      const id = String(payload?.agent?.id ?? payload?.id ?? '');
      if (!id || !boundSessionIds().includes(id)) return;
      const timer = setTimeout(() => {
        void tryRelocateBoundSessions('会话释放后补迁');
      }, 50);
      timer.unref?.();
    });
  } catch (error) {
    log('warn', `监听 DSH 会话释放失败：${error?.message ?? error}`);
  }

  const statusSnapshot = () => ({
    ...client.status(),
    enabled: store.config.enabled,
    dryRun: store.config.debug.dryRun,
    bot: store.state.bot,
  });

  /* ------------------------------ model list ------------------------------ */

  let modelCache = { at: 0, data: null };
  const readModels = async () => {
    const now = Date.now();
    if (modelCache.data && now - modelCache.at < 30_000) return modelCache.data;
    const data = { providers: [], current: null, error: '' };
    try {
      const selection = getDefaultSelection();
      if (selection) data.current = { provider: selection.provider, model: selection.model };
    } catch {
      /* ignore */
    }
    try {
      const llm = getLlm();
      if (llm?.listProviders) {
        const providers = await llm.listProviders();
        const list = [];
        for (const provider of Array.isArray(providers) ? providers : []) {
          const key = typeof provider === 'string' ? provider : provider?.id ?? provider?.provider;
          if (!key) continue;
          let models = [];
          try {
            const raw = await llm.listModels(key);
            models = (Array.isArray(raw) ? raw : [])
              .map((item) => (typeof item === 'string' ? item : item?.id ?? item?.model))
              .filter(Boolean);
          } catch {
            models = [];
          }
          list.push({ provider: String(key), models });
        }
        data.providers = list;
      }
    } catch (error) {
      data.error = error?.message ?? String(error);
    }
    modelCache = { at: now, data };
    return data;
  };

  // Vision capability of the resolved route: DeepSeek routes may accept text only, in which
  // case image reading has to fall back to something else. Reported to the settings page.
  let visionCache = { at: 0, data: null };
  const readVision = async () => {
    const now = Date.now();
    if (visionCache.data && now - visionCache.at < 30_000) return visionCache.data;
    const data = { provider: '', model: '', supported: false, inputModalities: [], error: '' };
    try {
      const resolved = engine.resolveModel();
      data.provider = resolved.provider;
      data.model = resolved.model;
      const llm = getLlm();
      if (llm?.resolveModelInfo) {
        const info = await llm.resolveModelInfo(resolved.provider, resolved.model);
        const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : [];
        data.inputModalities = modalities;
        data.supported = modalities.includes('image');
      }
    } catch (error) {
      data.error = error?.message ?? String(error);
    }
    visionCache = { at: now, data };
    return data;
  };

  /* -------------------------------- actions ------------------------------- */

  const connect = async () => {
    try {
      await client.connect();
      engine.startProactiveLoop();
      log('info', '自动聊天已就绪');
      return { ok: true, status: statusSnapshot() };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error), status: statusSnapshot() };
    }
  };

  const disconnect = () => {
    client.disconnect();
    engine.stopProactiveLoop();
    return { ok: true, status: statusSnapshot() };
  };

  /* ------------------------------ data root ------------------------------ */

  /**
   * 请进行中的回合退场并等它真正关掉（数据迁移/记忆开关/关键设置保存共用）。
   * 首选 qq_sleep 退场；60 秒停不下来才 abort，再等 10 秒。
   */
  const settleTurns = async (reason) => {
    if (!engine.hasOpenTurns()) return { ok: true, waitedMs: 0, aborted: false };
    const started = Date.now();
    engine.requestExit(reason);
    log('info', `请正在进行的回合退场（${reason}），最多等 60 秒`);
    const waitUntil = async (ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (!engine.hasOpenTurns()) return true;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return !engine.hasOpenTurns();
    };
    if (await waitUntil(60_000)) return { ok: true, waitedMs: Date.now() - started, aborted: false };
    log('warn', `等回合结束超时（${reason}），尝试中止这一轮`);
    for (const chatKey of [...(engine.live?.keys?.() ?? [])]) {
      try {
        await engine.abortTurn(chatKey);
      } catch {
        /* 尽力而为 */
      }
    }
    const ok = await waitUntil(10_000);
    return { ok, waitedMs: Date.now() - started, aborted: true };
  };

  let accountSwitchPromise = null;
  /**
   * 唯一的账号切换入口：先停新入站并让旧回合退场，再切目录/解绑 session；三步入口都走这里。
   * 排空失败时不改 activeUin/store，旧通道恢复可用。
   */
  const switchAccount = async (picked, { source = 'manual', override = '' } = {}) => {
    if (accountSwitchPromise) return { ok: false, busy: true, error: '账号切换正在进行，请稍后再试' };
    if (!picked?.uin || !picked?.dir) return { ok: false, error: '没有找到可切换的 QQ 账号' };
    if (!engine.beginAccountSwitch?.('账号切换')) return { ok: false, busy: true, error: '账号切换正在进行，请稍后再试' };
    const run = (async () => {
      try {
        const settled = await settleTurns('账号切换');
        if (!settled.ok) {
          engine.abortAccountSwitch?.();
          log('warn', '账号切换取消：旧回合未能安全退场，当前账号与数据目录未改变');
          return { ok: false, busy: true, error: '正在聊天的回合还没停下来，账号暂未切换；请稍后再试' };
        }
        const previous = activeUin;
        const migrated = previous === picked.uin || migrationBlocked
          ? { moved: [], skipped: migrationBlocked ? ['旧实例未释放，未迁移旧布局'] : [] }
          : migrateLegacy(rootDir, picked.uin);
        const settings = readSettings(settingsRoot);
        ensureAccountDir(rootDir, picked.uin, {
          detectedBy: 'dir',
          documentsDir: picked.dir,
          latestMs: picked.latestMs,
          ...(source === 'manual' ? {} : { nickname: client.status?.().self ?? '' }),
        });
        const next = {
          ...settings,
          activeUin: picked.uin,
          accounts: {
            ...(settings.accounts ?? {}),
            [picked.uin]: {
              ...(settings.accounts?.[picked.uin] ?? {}),
              uin: picked.uin,
              detectedBy: 'dir',
              documentsDir: picked.dir,
            },
          },
          ...(source === 'manual'
            ? { ntqq: { ...settings.ntqq, tencentFiles: override || settings.ntqq?.tencentFiles || '' } }
            : {}),
        };
        writeSettings(settingsRoot, next);
        activeUin = picked.uin;
        store.useDir(accountPaths(rootDir, picked.uin).dir);
        notebook.rebind(store.dir);
        engine.resetRuntime?.();
        setRemoteHolidayTables(store.holidayRemote());
        return { ok: true, previous, changed: previous !== picked.uin, migrated, picked };
      } catch (error) {
        if (engine.switching) engine.abortAccountSwitch?.();
        log('warn', `账号切换失败：${error?.message ?? error}`);
        return { ok: false, error: `账号切换失败：${error?.message ?? error}` };
      }
    })();
    accountSwitchPromise = run;
    try {
      return await run;
    } finally {
      if (accountSwitchPromise === run) accountSwitchPromise = null;
    }
  };

  const dataRootInfo = () => ({
    ok: true,
    root: rootDir,
    defaultRoot: settingsRoot,
    custom: path.resolve(rootDir) !== path.resolve(settingsRoot),
    accounts: (() => {
      try {
        return fs.readdirSync(path.join(rootDir, 'accounts')).filter((name) => /^\d{5,12}$/.test(name));
      } catch {
        return [];
      }
    })(),
  });

  const assertWritable = (dir) => {
    const probe = path.join(dir, `.${PROJECT_NAME}-write-test`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
  };

  /**
   * 迁移数据根。只在没有打开的会话回合时执行：先断开当前连接（如果在线），把
   * 当前账号目录复制到仅含设置指针之外的全新目标并逐文件核对；只有旧目录与新
   * 目录完全一致才写指针并重连。任何一步失败都不动指针，旧目录数据保留。
   */
  const relocateDataRoot = async (body = {}) => {
    if (engine.migrating) return { ok: false, code: 409, step: 'busy', error: '已经有一次数据迁移在进行' };
    if (migrationBlocked) {
      return { ok: false, code: 503, step: 'blocked', error: '旧实例尚未释放，暂不迁移数据根', pointer: 'unchanged' };
    }
    const raw = String(body.path ?? body.target ?? '').trim();
    const targetRoot = raw ? path.resolve(raw) : settingsRoot;
    const currentRoot = path.resolve(rootDir);
    if (!raw) {
      if (currentRoot === path.resolve(settingsRoot)) return { ok: true, root: rootDir, note: '本来就在默认根，无需迁移' };
    } else {
      if (!path.isAbsolute(raw)) return { ok: false, code: 400, step: 'validate', error: '请输入绝对路径（例如 D:\\dsh-QQntFishbowlData）' };
      if (targetRoot === currentRoot) return { ok: true, root: rootDir, note: '目标就是当前数据目录' };
      if (targetRoot.startsWith(currentRoot + path.sep)) return { ok: false, code: 400, step: 'validate', error: '目标不能是当前数据目录的子目录' };
      if (/^[a-zA-Z]:\\?$/.test(targetRoot)) return { ok: false, code: 400, step: 'validate', error: '不能直接选盘符根目录' };
      if (/^[a-zA-Z]:\\windows/i.test(targetRoot)) return { ok: false, code: 400, step: 'validate', error: '不能放在系统目录里' };
      const tencentFiles = String(readSettings(settingsRoot).ntqq?.tencentFiles ?? '').trim();
      if (tencentFiles && targetRoot.toLowerCase().startsWith(path.resolve(tencentFiles).toLowerCase())) {
        return { ok: false, code: 400, step: 'validate', error: '不能放在 QQ 的 Tencent Files 数据目录里' };
      }
      const network = /^\\\\/.test(raw);
      if (network && body.riskAccepted !== true) {
        return { ok: false, code: 400, step: 'validate', needRisk: true, error: '网络盘读写慢、可能丢文件，勾选风险确认后才能继续' };
      }
    }

    const uin = String(activeUin ?? '');
    const sourceDir = path.join(currentRoot, 'accounts', uin || '_pending');
    const targetDir = path.join(targetRoot, 'accounts', uin || '_pending');

    if (!fs.existsSync(sourceDir)) {
      return { ok: false, code: 500, step: 'validate', error: `源账号目录不存在，未开始迁移：${sourceDir}`, pointer: 'unchanged' };
    }
    if (engine.hasOpenTurns()) {
      return {
        ok: false,
        code: 409,
        step: 'turn-open',
        error: '当前还有会话回合没有结束，不能迁移数据目录。请先等它结束（会话闲置）后再迁移；断开 NTQQ 不会中止正在进行的回合；未改动任何数据',
        pointer: 'unchanged',
      };
    }
    try {
      assertWritable(targetRoot);
    } catch (error) {
      return { ok: false, code: 400, step: 'validate', error: `目标目录不可写：${error?.message ?? error}` };
    }

    engine.migrating = true;
    const beforeStatus = client.status();
    const wasLinked = Boolean(beforeStatus.running || beforeStatus.connecting || beforeStatus.desired);
    const oldPointer = String(readSettings(settingsRoot).dataRoot ?? '');
    const oldCwd = qqCwd;
    let step = 'disconnect';
    let disconnected = false;
    try {
      if (wasLinked) {
        try {
          client.disconnect('数据迁移');
          disconnected = true;
        } catch (error) {
          return { ok: false, code: 409, step: 'disconnect', error: `断开窗口失败：${error?.message ?? error}`, pointer: 'unchanged' };
        }
      }
      step = 'migrate';
      // Flush in-memory state/config so the staged snapshot is the live version.
      try {
        store.saveState();
        store.saveConfig();
      } catch {
        /* save helpers already log; the copy still verifies what is on disk */
      }
      await featuresReady;
      const featurePlan = migratableFeatureDirs({ rootDir: currentRoot, host: features });
      for (const item of featurePlan.skipped) log('debug', `数据迁移不复制可选功能「${item.id}」：${item.reason}`);
      const migration = applyDataRootMigration({
        sourceDir,
        targetDir,
        targetRoot,
        featureDirs: featurePlan.items.map((item) => ({
          id: item.id,
          sourceDir: item.sourceDir,
          targetDir: path.join(targetRoot, item.relativeDir),
        })),
      });
      if (!migration.ok) {
        return {
          ok: false,
          code: 500,
          step: migration.step || 'verify',
          error: migration.error ?? '数据根迁移校验失败',
          pointer: 'unchanged',
        };
      }
      step = 'sessions';
      await sessionChat.disposeAll();
      step = 'pointer';
      const settings = readSettings(settingsRoot);
      const next = { ...settings };
      if (raw) next.dataRoot = targetRoot;
      else delete next.dataRoot;
      writeSettings(settingsRoot, next);
      rootDir = targetRoot;
      store.setRoot(targetRoot);
      if (uin) store.useDir(path.join(targetRoot, 'accounts', uin));
      notebook.rebind(store.dir);
      const nextCwd = path.join(targetRoot, 'workspace');
      try {
        fs.mkdirSync(nextCwd, { recursive: true });
        qqCwd = nextCwd;
        sessionChat.cwd = nextCwd;
      } catch (error) {
        throw new Error(`数据根迁移后准备新 workspace 失败：${error?.message ?? error}`);
      }
      const sessionMove = await relocateBoundSessionsToRoot(targetRoot);
      for (const warning of sessionMove.memberships?.warnings ?? []) log('warn', `迁移绑定会话：${warning}`);
      if (!sessionMove.ok) throw new Error(sessionMove.error || '当前账号的绑定会话迁移失败');
      step = 'features';
      let reloadedFeatures = null;
      try {
        reloadedFeatures = await loadFeatures({ rootDir: targetRoot, log });
        Object.assign(features, reloadedFeatures);
        sessionChat.reloadFeatureTools();
        if (reloadedFeatures.list.length) {
          log('info', '新数据根的可选功能已就绪：' + reloadedFeatures.list.map((item) => item.id).join(' '));
        }
      } catch (error) {
        Object.assign(features, { dir: '', list: [], errors: [], byId: new Map(), registrations: new Map() });
        try {
          sessionChat.reloadFeatureTools();
        } catch {}
        log('warn', `迁移后加载新数据根的可选功能失败：${error?.message ?? error}`);
      }
      return {
        ok: true,
        root: rootDir,
        step: 'done',
        copied: migration.copied ?? null,
        features: {
          copied: migration.features ?? [],
          skipped: featurePlan.skipped,
          loaded: reloadedFeatures?.list?.map((item) => item.id) ?? [],
        },
        sessions: {
          moved: sessionMove.moved ?? [],
          warnings: sessionMove.memberships?.warnings ?? [],
        },
        note: raw ? '迁移完成（旧数据保留在原处）' : '已切回默认根',
      };
    } catch (error) {
      // 指针最后才写：到这里出错说明还没换指向；若指针已写则写回旧值。
      const pointerNow = String(readSettings(settingsRoot).dataRoot ?? '');
      if (pointerNow !== oldPointer) {
        const settings = readSettings(settingsRoot);
        if (oldPointer) settings.dataRoot = oldPointer;
        else delete settings.dataRoot;
        writeSettings(settingsRoot, settings);
        rootDir = oldPointer ? path.resolve(oldPointer) : settingsRoot;
        store.setRoot(rootDir);
        if (uin) store.useDir(path.join(rootDir, 'accounts', uin));
        notebook.rebind(store.dir);
        qqCwd = oldCwd;
        sessionChat.cwd = oldCwd;
        return { ok: false, code: 500, step, error: error?.message ?? String(error), pointer: 'restored' };
      }
      return { ok: false, code: 500, step, error: error?.message ?? String(error), pointer: 'unchanged' };
    } finally {
      engine.migrating = false;
      if (wasLinked && disconnected) {
        try {
          await connect();
        } catch (error) {
          log('warn', `迁移后重连失败：${error?.message ?? error}`);
        }
      }
    }
  };

  // Peak/off-peak is a published schedule, not an API flag, so it is computed
  // locally; when the user asks for it, polling stops entirely during peak.
  /** Set by the scheduler block below so /tasks/check can report whether ticks happen. */
  let scheduleInfo = null;

  const applyBilling = () => {
    try {
      const billing = engine.billingState();
      client.setPaused(store.config.quiet.peak.pausePolling && billing.peak, billing.reason);
      return billing;
    } catch (error) {
      log('warn', `计费时段判断失败：${error?.message ?? error}`);
      return null;
    }
  };

  const apiState = async () => ({
    ok: true,
    config: store.publicConfig(),
    status: statusSnapshot(),
    stats: store.state.stats,
    usage: store.state.usage,
    quiet: (() => {
      try {
        const state = engine.quietState();
        return { quiet: state.quiet, reason: state.reason, at: new Date().toISOString() };
      } catch (error) {
        return { quiet: false, reason: error?.message ?? String(error), at: new Date().toISOString() };
      }
    })(),
    billing: (() => {
      try {
        const state = engine.billingState();
        return {
          peak: state.peak,
          offPeak: state.offPeak,
          reason: state.reason,
          onlyOffPeak: state.onlyOffPeak,
          pausePollingOnPeak: store.config.quiet.peak.pausePolling,
          nextChangeAt: state.nextChangeAt,
          nextPhase: state.nextPhase,
          paused: client.status().paused,
          at: state.at,
        };
      } catch (error) {
        return { peak: false, offPeak: true, reason: error?.message ?? String(error), onlyOffPeak: false, nextChangeAt: 0, nextPhase: '' };
      }
    })(),
    bot: store.state.bot,
    turn: (() => {
      try {
        return engine.turnSnapshot(engine.currentChatKey);
      } catch {
        return null;
      }
    })(),
    chats: store.state.chats,
    dataDir: store.dir,
    account: (() => {
      const settings = readSettings(settingsRoot);
      const info = activeUin ? settings.accounts?.[activeUin] ?? { uin: activeUin } : null;
      // The nickname can come from three places and they arrive at different times: the settings
      // record (written once we know it), the running state, and whatever QQ currently shows.
      const live = String(client.status()?.self ?? '').trim();
      const nickname = String(info?.nickname ?? '').trim() || String(store.state.bot?.nickname ?? '').trim() || live;
      return {
        uin: activeUin,
        nickname,
        verified: Boolean(info?.verified) || (Boolean(live) && live === nickname),
        verifiedBy: info?.verifiedBy ?? (live && live === nickname ? 'uia' : ''),
        warning: info?.warning ?? '',
        dir: store.dir,
        root: rootDir,
        pending: !activeUin,
        // What the plugin is waiting for, so the UI can say it plainly instead of showing "未绑定".
        waiting: (() => {
          if (activeUin) return '';
          const status = client.status() ?? {};
          if (!status.connected) return '等待 QQNT 登录（登录后会自动检测账号）';
          if (!String(status.chat ?? '').trim()) return '等待打开任意会话（群聊或私聊）';
          return '正在识别账号…';
        })(),
        candidates: scanAccounts({ override: settings.ntqq?.tencentFiles ?? '' }).slice(0, 8),
      };
    })(),
    tasks: engine.taskView(),
    models: await readModels(),
  });

  /** 设置页「系统注入」显示用：与 personaSetup 实际拼接/工具限制共用同一份定义。 */
  const describePromptSystem = () => {
    const persona = String(store.config?.persona?.prompt ?? '');
    return describePromptInjection(persona, store.config?.persona?.systemPrompt);
  };

  /* ------------------------------- stickers ------------------------------- */

  // The library is built from QQ's own emoji folder, not from the panel: the folder keeps every
  // collected sticker at full resolution under a file name that IS the MD5 of the bytes, while
  // the panel only paints 58x58 thumbnails and clips whatever straddles its viewport. Panel
  // titles (user-edited, inherited from the old qq-bridge collector, often just "自定义表情")
  // are harvested opportunistically and merged by fingerprint.
  const stickerLibrary = () => {
    const items = store.listStickers();
    return {
      syncedAt: store.state.stickers.syncedAt,
      dir: store.stickerDir(),
      total: items.length,
      described: items.filter((item) => item.desc).length,
      items: items.map((item) => ({
        hash: item.hash,
        file: item.file,
        bytes: item.bytes,
        title: item.title,
        panelTitle: item.panelTitle,
        desc: item.desc,
        mood: item.mood,
        tags: item.tags,
        contexts: item.contexts,
        enabled: item.enabled,
        uses: item.uses,
        hasImage: Boolean(item.file || item.thumb),
      })),
    };
  };

  const MEDIA_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.bmp': 'image/bmp' };

  /**
   * QQ names its emoji files by content hash and the extension lies often (a WebP or PNG saved
   * as .jpg), so the media type must come from the magic bytes, not from the file name -
   * otherwise the attachment service rejects it with "Declared image type does not match".
   */
  const sniffMediaType = (data, fallback = 'image/jpeg') => {
    if (!data || data.length < 12) return fallback;
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
    if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
    if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif';
    if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
        data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp';
    return fallback;
  };

  /** Absolute path of one library sticker's artwork (folder-backed, or a panel crop). */
  const stickerPath = (item) => {
    if (item?.thumb) return item.thumb;
    const dir = store.stickerDir();
    if (!dir || !item?.file) return '';
    return path.join(dir, item.file);
  };

  const STICKER_PROMPT = [
    '看这张 QQ 表情包，输出它的语义标注。只输出一个 JSON 对象，不要任何解释或代码块围栏：',
    '{"desc":"一句话画面描述（20 字内）","mood":"传达的情绪，2-6 字","tags":["3-6 个标签"],"contexts":["2-4 条适用语境"]}',
    'tags 用中文短语，contexts 写“什么情况下适合发它”。',
  ].join('\n');

  /** Fills in desc/mood/tags for stickers that have an image but no meaning yet. */
  const describeStickers = async (limit) => {
    const attachments = ctx.get('attachments');
    const llm = ctx.get('llm');
    if (!attachments) throw new Error('附件服务不可用');
    if (!llm) throw new Error('模型服务不可用');
    const selection = engine.resolveModel();
    const pending = store.listStickers().filter((item) => (item.file || item.thumb) && !item.desc).slice(0, limit);
    if (pending.length === 0) {
      return { done: 0, remaining: 0, errors: [], message: '所有表情都已经有含义了' };
    }
    let done = 0;
    const errors = [];
    for (const item of pending) {
      try {
        const file = stickerPath(item);
        if (!file || !fs.existsSync(file)) throw new Error('表情图片文件不见了，请重新同步');
        const ext = path.extname(file).toLowerCase();
        const data = await readFile(file);
        const mediaType = sniffMediaType(data, MEDIA_BY_EXT[ext] ?? 'image/jpeg');
        if (mediaType === 'image/gif') throw new Error('动态表情暂不支持识别');
        if (mediaType === 'image/webp') throw new Error('WebP 表情暂不支持识别');
        const ref = await attachments.saveImage({ data, mediaType, name: `${item.hash}${ext}` });
        let text = '';
        const stream = llm.stream({
          provider: selection.provider,
          model: selection.model,
          system: '你是表情包语义标注助手，只输出 JSON。',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: STICKER_PROMPT },
                { type: 'image', attachment: ref },
              ],
            },
          ],
          temperature: 0.2,
          maxTokens: 400,
          purpose: `${PROJECT_NAME}-sticker-describe`,
        });
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') text += chunk.text;
          if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
            throw new Error(chunk.reason.failure?.message ?? '模型调用失败');
          }
        }
        const parsed = parseJsonLoose(text);
        if (!parsed) throw new Error('模型没有返回可解析的 JSON');
        store.patchSticker(item.hash, {
          desc: String(parsed.desc ?? ''),
          mood: String(parsed.mood ?? ''),
          tags: Array.isArray(parsed.tags) ? parsed.tags : [],
          contexts: Array.isArray(parsed.contexts) ? parsed.contexts : [],
        });
        done += 1;
      } catch (error) {
        errors.push(`${item.title}：${error?.message ?? error}`);
      }
    }
    const remaining = store.listStickers().filter((item) => item.file && !item.desc).length;
    if (done > 0) log('info', `表情含义识别完成 ${done} 张，剩余 ${remaining} 张`);
    return { done, remaining, errors };
  };

  // 收藏的最后一步必须走完：engine 已把新文件并进库，这里再补视觉含义，并把标题/含义回填给调用方。
  const finishCollect = async (result) => {
    if (!result?.ok || !result.hash) return result;
    try {
      await describeStickers(1);
    } catch (error) {
      log('warn', `收藏表情后识别含义失败：${error?.message ?? error}`);
    }
    const item = (stickerLibrary().items ?? []).find((entry) => entry.hash === result.hash);
    if (item) {
      result.title = item.title || result.title || '';
      result.desc = item.desc || result.desc || '';
      result.inLibrary = true;
      result.needsDesc = !item.desc;
    }
    return result;
  };

  /* -------------------------------- routing ------------------------------- */

  const handleRequest = async (request) => {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || API_PREFIX;
    const method = request.method.toUpperCase();

    // DSH's own Host/Origin fence runs before this handler and authenticates
    // the request. Compare Origin with the actual Host this request reached us
    // on, so valid `localhost` / trusted-host requests are not rejected just
    // because they differ from webServer.getOrigin().
    const requestHost = request.headers.get('host') || url.host;
    const origin = request.headers.get('origin');
    if (origin) {
      try {
        const parsedOrigin = new URL(origin);
        if (!['http:', 'https:'].includes(parsedOrigin.protocol)
          || parsedOrigin.host.toLowerCase() !== requestHost.toLowerCase()) {
          return json({ ok: false, error: '跨域请求被拒绝' }, 403);
        }
      } catch {
        return json({ ok: false, error: '非法的 Origin' }, 403);
      }
    }
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      !request.headers.get(HEADER_GUARD) &&
      !LEGACY_HEADER_GUARDS.some((name) => request.headers.get(name))
    ) {
      return json({ ok: false, error: '缺少请求标记' }, 403);
    }

    try {
      if (pathname === `${API_PREFIX}/health` && method === 'GET') {
        return json({ ok: true, at: Date.now(), marker: 'M2' });
      }
      if (pathname === `${API_PREFIX}/features` && method === 'GET') {
        return json({ ok: true, features: describeFeatures(features) });
      }
      if (pathname === `${API_PREFIX}/state` && method === 'GET') {
        return json(await apiState());
      }
      // ---------- 账号绑定：QQ 号决定数据目录，密码永远不由插件保存 ----------
      if (pathname === `${API_PREFIX}/account` && method === 'GET') {
        const state = await apiState();
        return json({ ok: true, account: state.account, settings: readSettings(settingsRoot) });
      }
      if (pathname === `${API_PREFIX}/account/detect` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const settings = readSettings(settingsRoot);
        const override = String(body.tencentFiles ?? settings.ntqq?.tencentFiles ?? '').trim();
        const candidates = scanAccounts({ override });
        const picked = candidates[0] ?? null;
        if (!picked) {
          return json({
            ok: false,
            error: '没有找到 QQNT 账号数据：确认 QQ 已登录、并且在 Documents\\Tencent Files 下有 QQ 号目录（也可手动指定 Tencent Files 路径）',
            candidates: [],
          }, 404);
        }
        const switched = await switchAccount(picked, { source: 'manual', override });
        if (!switched.ok) {
          return json({ ok: false, error: switched.error }, switched.busy ? 409 : 500);
        }
        log('info', `账号识别为 #${picked.uin}（${picked.dir}），数据目录与设置已切到 accounts/${picked.uin}/`);
        return json({ ok: true, uin: picked.uin, candidates, migrated: switched.migrated.moved, dir: store.dir, config: store.publicConfig() });
      }
      if (pathname === `${API_PREFIX}/models` && method === 'GET') {
        return json({ ok: true, ...(await readModels()) });
      }
      if (pathname === `${API_PREFIX}/vision` && method === 'GET') {
        return json({ ok: true, ...(await readVision()) });
      }
      // 看图自检：把本机一张图片登记成附件，走 prepareImages 的同一段描述逻辑。
      if (pathname === `${API_PREFIX}/vision-test` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const file = String(body.imagePath ?? '').trim();
        if (!file) return json({ ok: false, error: '没有指定 imagePath' }, 400);
        let resolved;
        try {
          resolved = resolveAllowedImagePath(file, { rootDir });
        } catch (error) {
          if (error instanceof ImagePathError) return json({ ok: false, error: error.message }, 400);
          throw error;
        }
        try {
          const attachments = ctx.get('attachments');
          const data = await readFile(resolved.path);
          const ref = await attachments.saveImage({
            data,
            mediaType: resolved.path.toLowerCase().endsWith('.jpg') || resolved.path.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : 'image/png',
            name: resolved.name,
          });
          const startedAt = Date.now();
          const note = await engine.describeImages([ref]);
          return json({ ok: Boolean(note), note, ms: Date.now() - startedAt, supported: await engine.visionSupported() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      // 图片定位自检：让驱动报出「最后一张图片气泡」的截图区域（新图刚出现时靠它等布局）。
      if (pathname === `${API_PREFIX}/lastimage` && method === 'GET') {
        if (!client.status().connected) return json({ ok: false, error: 'QQNT 驱动未运行' }, 503);
        try {
          const waitMs = Number(url.searchParams.get('waitMs') ?? 1200);
          const found = await client.locateImage({ y: 0, waitMs: Number.isFinite(waitMs) ? waitMs : 1200 });
          return json({ ok: true, rect: found.rect, y: found.y, text: found.text });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      if (pathname === `${API_PREFIX}/logs` && method === 'GET') {
        const since = Number(url.searchParams.get('since') ?? 0);
        return json({ ok: true, entries: store.logsSince(since), seq: store.logSeq });
      }
      if (pathname === `${API_PREFIX}/config/reset` && method === 'POST') {
        const settled = await settleTurns('恢复默认配置');
        if (!settled.ok) {
          return json({ ok: false, code: 409, step: 'settle', error: '这一轮停不下来，请等它说完或手动退场后再恢复默认配置' }, 409);
        }
        const before = store.config;
        const next = store.resetConfig();
        log('info', '已恢复默认配置（保留定时任务和表情库）');
        if (next.qqnt.pollMs !== before.qqnt.pollMs && client.status().running) client.startPolling();
        if (
          next.proactive.enabled !== before.proactive.enabled ||
          next.enabled !== before.enabled ||
          next.proactive.checkMinMs !== before.proactive.checkMinMs ||
          next.proactive.checkMaxMs !== before.proactive.checkMaxMs
        ) {
          next.enabled && next.proactive.enabled ? engine.startProactiveLoop() : engine.stopProactiveLoop();
        }
        if (next.enabled && next.qqnt.autoConnect && !client.status().connected) {
          await connect();
        }
        if (!next.enabled) engine.stopProactiveLoop();
        const memoryChanged = next.memory.enabled !== before.memory.enabled;
        if (memoryChanged) {
          sessionChat.syncMemoryTools();
          // 记忆工具属于宿主注册项，开关变化时也要把旧 Agent 换掉。
          const disposed = await sessionChat.invalidateAll().catch(() => []);
          log('info', `记忆系统已${next.memory.enabled ? '开启' : '关闭'}：重建 ${disposed.length} 个会话`);
        } else {
          const keys = new Set([...sessionChat.sessions.keys(), engine.currentChatKey].filter(Boolean));
          for (const key of keys) {
            try {
              await sessionChat.rebuild(key, {
                persona: next.persona.prompt,
                systemPrompt: next.persona.systemPrompt,
              });
              log('info', `已恢复默认配置，并重建会话 ${key}（历史保留）`);
            } catch (error) {
              log('warn', `已恢复默认配置，但重建会话 ${key} 失败（下次新会话生效）：${error?.message ?? error}`);
            }
          }
        }
        const billing = applyBilling();
        return json({ ok: true, config: store.publicConfig(), status: statusSnapshot(), billing });
      }
      if (pathname === `${API_PREFIX}/config` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const patch = isPlainObject(body?.config) ? body.config : body;
        const before = store.config;
        // 提示词那一组改动会重建 Agent，所以先走「等回合结束」的闸门（D8）。
        const personaPatch = isPlainObject(patch?.persona) ? patch.persona : null;
        const oldPersona = before.persona || {};
        const touchesPrompt = Boolean(
          personaPatch && (
            (typeof personaPatch.prompt === 'string' && personaPatch.prompt !== oldPersona.prompt) ||
            (typeof personaPatch.systemPrompt === 'string' && personaPatch.systemPrompt !== (oldPersona.systemPrompt ?? '')) ||
            (typeof personaPatch.name === 'string' && personaPatch.name !== oldPersona.name)
          ),
        );
        const memoryPatch = isPlainObject(patch?.memory) ? patch.memory : null;
        const touchesMemory = Boolean(
          memoryPatch &&
          Object.prototype.hasOwnProperty.call(memoryPatch, 'enabled') &&
          (memoryPatch.enabled !== false) !== (before.memory?.enabled !== false),
        );
        if (touchesPrompt || touchesMemory) {
          const settled = await settleTurns(touchesPrompt ? '保存提示词' : '切换记忆系统');
          if (!settled.ok) {
            return json({ ok: false, code: 409, step: 'settle', error: '这一轮停不下来，请等它说完或手动退场后再保存' }, 409);
          }
        }
        const next = store.patchConfig(patch);
        log('info', '配置已更新');
        if (next.qqnt.pollMs !== before.qqnt.pollMs && client.status().running) client.startPolling();
        if (
          next.proactive.enabled !== before.proactive.enabled ||
          next.enabled !== before.enabled ||
          next.proactive.checkMinMs !== before.proactive.checkMinMs ||
          next.proactive.checkMaxMs !== before.proactive.checkMaxMs
        ) {
          next.enabled && next.proactive.enabled ? engine.startProactiveLoop() : engine.stopProactiveLoop();
        }
        if (next.enabled && next.qqnt.autoConnect && !client.status().connected) {
          await connect();
        }
        if (!next.enabled) engine.stopProactiveLoop();
        if (touchesMemory) {
          sessionChat.syncMemoryTools();
          const disposed = await sessionChat.invalidateAll().catch(() => []);
          log('info', `记忆系统已${next.memory.enabled ? '开启' : '关闭'}：转写/摘要/检索工具${next.memory.enabled ? '恢复' : '停止'}，重建 ${disposed.length} 个会话`);
        } else if (touchesPrompt) {
          const keys = new Set([...sessionChat.sessions.keys(), engine.currentChatKey].filter(Boolean));
          for (const key of keys) {
            try {
              await sessionChat.rebuild(key, {
                persona: next.persona.prompt,
                systemPrompt: next.persona.systemPrompt,
              });
              log('info', `提示词已更新，已重建会话 ${key}（历史保留）`);
            } catch (error) {
              log('warn', `提示词已保存，但重建会话 ${key} 失败（下次新会话生效）：${error?.message ?? error}`);
            }
          }
        }
        const billing = applyBilling();
        return json({ ok: true, config: store.publicConfig(), status: statusSnapshot(), billing });
      }
      // 上下文保留：读配置 + 当前激活会话 + 最近一次清理结果。
      if (pathname === `${API_PREFIX}/context` && method === 'GET') {
        return json({
          ok: true,
          config: store.config.contextTtl,
          active: activeSessionInfo(),
          status: contextTtl.status(),
        });
      }
      if (pathname === `${API_PREFIX}/context` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        // 三种写法都收：{ contextTtl: {...} }、{ config: {...} }、以及扁平 { retentionHours, ... }
        const patch = isPlainObject(body?.contextTtl)
          ? body.contextTtl
          : isPlainObject(body?.config)
            ? body.config
            : body;
        const next = store.patchConfig({ contextTtl: patch });
        log('info', `上下文保留配置已更新：保留 ${next.contextTtl.retentionHours} 小时，至少留 ${next.contextTtl.keepMinVisible} 条`);
        return json({
          ok: true,
          config: next.contextTtl,
          active: activeSessionInfo(),
          status: contextTtl.status(),
        });
      }
      if (pathname === `${API_PREFIX}/prompt/defaults` && method === 'GET') {
        const base = defaultConfig();
        return json({ ok: true, defaults: { systemPrompt: DEFAULT_SYSTEM_PROMPT, persona: base.persona.prompt } });
      }
      if (pathname === `${API_PREFIX}/prompt/system` && method === 'GET') {
        // 实际拼进 system prompt 的那一节，以及只读的固定规则/工具限制摘要。
        // 显示与实际注入共用 buildPersonaSection / describeQQToolPolicy，避免两处漂移。
        const chatKey = String(url.searchParams.get('chatKey') ?? engine.currentChatKey ?? '');
        return json({ ok: true, chatKey, ...describePromptSystem() });
      }
      if (pathname === `${API_PREFIX}/prompt/reset` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const field = String(body.field ?? '');
        const settled = await settleTurns('恢复默认提示词');
        if (!settled.ok) {
          return json({ ok: false, code: 409, step: 'settle', error: '这一轮停不下来，请等它说完或手动退场后再恢复' }, 409);
        }
        const base = defaultConfig();
        let patch;
        if (field === 'systemPrompt') patch = { persona: { systemPrompt: '' } };
        else if (field === 'persona') patch = { persona: { prompt: base.persona.prompt } };
        else if (field === 'personaName') patch = { persona: { name: base.persona.name, prompt: base.persona.prompt } };
        else return json({ ok: false, error: '不支持恢复这个字段' }, 400);
        const next = store.patchConfig(patch);
        const keys = new Set([...sessionChat.sessions.keys(), engine.currentChatKey].filter(Boolean));
        for (const key of keys) {
          try {
            await sessionChat.rebuild(key, { persona: next.persona.prompt, systemPrompt: next.persona.systemPrompt });
          } catch (error) {
            log('warn', `恢复默认已保存，但重建会话 ${key} 失败：${error?.message ?? error}`);
          }
        }
        return json({ ok: true, config: store.publicConfig(), defaults: { systemPrompt: DEFAULT_SYSTEM_PROMPT, persona: base.persona.prompt } });
      }
      if (pathname === `${API_PREFIX}/memory` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const enabled = body.enabled !== false;
        const settled = await settleTurns('切换记忆系统');
        if (!settled.ok) {
          return json({ ok: false, code: 409, step: 'settle', error: '这一轮停不下来，请等它说完或手动退场后再切换' }, 409);
        }
        store.patchConfig({ memory: { enabled } });
        // 宿主层的工具注册要跟着开关走：开启补注册、关闭注销，模型看到的工具集合才真的变。
        const tools = sessionChat.syncMemoryTools();
        // 再 dispose 所有已注册 Agent，下一个回合按新配置重建（旧 Agent 的上下文也随之结束）。
        const disposed = await sessionChat.invalidateAll().catch(() => []);
        log('info', `记忆系统已${enabled ? '开启' : '关闭'}：转写/摘要/检索工具${enabled ? '恢复' : '停止'}，重建 ${disposed.length} 个会话`);
        return json({ ok: true, enabled, disposed: disposed.length, tools, config: store.publicConfig() });
      }
      if (pathname === `${API_PREFIX}/sessions/rebuild` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const key = String(body.chatKey ?? engine.currentChatKey ?? '');
        if (!key) return json({ ok: false, error: '当前没有正在使用的会话' }, 400);
        const settled = await settleTurns('重建会话');
        if (!settled.ok) {
          return json({ ok: false, code: 409, step: 'settle', error: '这一轮停不下来，请等它说完或手动退场后再重建' }, 409);
        }
        await sessionChat.rebuild(key, { persona: store.config.persona.prompt, systemPrompt: store.config.persona.systemPrompt });
        const entry = sessionChat.sessions.get(key);
        return json({ ok: true, chatKey: key, sessionId: entry?.sessionId ?? '' });
      }
      if (pathname === `${API_PREFIX}/connect` && method === 'POST') {
        return json(await connect());
      }
      if (pathname === `${API_PREFIX}/disconnect` && method === 'POST') {
        return json(disconnect());
      }
      if (pathname === `${API_PREFIX}/sessions` && method === 'GET') {
        return json({ ok: true, ...sessionChat.inventory() });
      }
      if (pathname === `${API_PREFIX}/sessions/all` && method === 'GET') {
        // Every DSH session the Harness knows about, with enough fields to tell
        // which workspace group they land in (cwd) and whether they look like tests.
        try {
          const controller = ctx.get('sessionController');
          if (!controller?.list) return json({ ok: false, error: '当前 Harness 没有会话控制器' }, 400);
          const controllerSignal = AbortSignal.timeout(15_000);
          const value = await controller.list({}, controllerSignal);
          const items = (value?.items ?? []).map((item) => ({
            sessionId: String(item.sessionId ?? ''),
            cwd: item.cwd ?? '',
            title: item.projections?.values?.title ?? '',
            blank: Boolean(item.blank),
            running: Boolean(item.running),
            agentAvailable: Boolean(item.agentAvailable),
            updatedAt: Number(item.updatedAt ?? 0),
          }));
          return json({ ok: true, total: items.length, items });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      if (pathname === `${API_PREFIX}/sessions/purge` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        try {
          const result = await sessionChat.purge({
            ids: Array.isArray(body.ids) ? body.ids.map(String) : [],
            prefix: typeof body.prefix === 'string' ? body.prefix : '',
            ungrouped: body.ungrouped === true,
            cwdIncludes: typeof body.cwdIncludes === 'string' ? body.cwdIncludes : '',
            // Keep the session the current chat is actually bound to, so "只留一个"
            // does not delete the one the bot is using right now.
            keep: body.keepCurrentChat === true
              ? [sessionChat.boundId(`p:${client.status().chat || store.config.qqnt.testChat || ''}`),
                 sessionChat.boundId(`g:${client.status().chat || ''}`)]
              : [],
            // Destructive cleanup is preview-first. Only the explicit boolean
            // false (or the legacy dryRun:false for scripts) actually deletes.
            dryRun: body.dryRun !== false,
            deleteFiles: body.deleteFiles !== false,
          });
          return json({ ok: true, ...result, ...sessionChat.inventory() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      if (pathname === `${API_PREFIX}/sessions/keepone` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        try {
          /* 只清孤儿：登记行与活着的会话一律不动。默认 dryRun=true，先给预览。
           * 旧行为是「只保留当前聊天、删掉其它」，那正是记忆丢失的根因。 */
          const result = await sessionChat.sweepOrphans({
            dryRun: body.dryRun !== false,
            deleteFiles: body.deleteFiles !== false,
          });
          return json({ ok: true, ...result, ...sessionChat.inventory() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      if (pathname === `${API_PREFIX}/sessions/reset` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        try {
          const result = await sessionChat.reset({ deleteFiles: body.deleteFiles !== false });
          return json({ ok: true, ...result, ...sessionChat.inventory() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      if (pathname === `${API_PREFIX}/switch` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const target = String(body.target ?? body.text ?? '').trim();
        if (!target) return json({ ok: false, error: '缺少会话名称' }, 400);
        try {
          const result = await client.switchTo(target);
          return json({ ok: true, result, status: statusSnapshot() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/mute` && method === 'POST') {
        // 手动/自检用：模拟「有人叫你闭嘴」，当场结束这一轮并安静一段时间；
        // clear=true 则立刻解除安静（自己测的时候不用等满）。
        const body = await request.json().catch(() => ({}));
        const chatKey = String(body.chatKey ?? '').trim() || (() => {
          const snapshot = client.status();
          if (!snapshot.chat) return '';
          return `${snapshot.chatKind === 'group' ? 'g' : 'p'}:${snapshot.chat}`;
        })();
        if (!chatKey) return json({ ok: false, error: '没有打开的会话，也没指定 chatKey' }, 400);
        if (body.clear) {
          const chat = engine.chatState(chatKey);
          chat.mutedUntil = 0;
          engine.liveState(chatKey).muted = false;
          log('info', `解除安静：${chatKey}`);
          return json({ ok: true, chatKey, mutedUntil: 0, cleared: true, status: statusSnapshot() });
        }
        const minutes = Number(body.minutes);
        const result = await engine.muteChat(chatKey, String(body.keyword ?? '').trim() || '手动安静', {
          ms: Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : undefined,
        });
        return json({ ok: Boolean(result?.ok), ...result, status: statusSnapshot() }, result?.ok ? 200 : 400);
      }
      if (pathname === `${API_PREFIX}/data/root` && method === 'GET') {
        return json(dataRootInfo());
      }
      if (pathname === `${API_PREFIX}/data/root` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const result = await relocateDataRoot(body);
        return json(result, result.code ?? 200);
      }
      if (pathname === `${API_PREFIX}/send` && method === 'POST') {
        if (engine.migrating) return json({ ok: false, error: '正在迁移数据，稍后再试' }, 503);
        const account = engine.accountContext();
        const body = await request.json().catch(() => ({}));
        try {
          const result = await engine.say({
            chatType: body.chatType === 'private' ? 'private' : 'group',
            target: String(body.target ?? '').trim(),
            text: String(body.text ?? ''),
            at: body.at ? String(body.at) : undefined,
            account,
          });
          return json({ ok: true, result, status: statusSnapshot() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/simulate` && method === 'POST') {
        if (engine.migrating) return json({ ok: false, error: '正在迁移数据，稍后再试' }, 503);
        const body = await request.json().catch(() => ({}));
        // 「真的发出去」开关（send）现在是长回合的别名：发送只能由模型在回合里调 qq_say 完成。
        if (body.send === true && body.live !== true) body.live = true;
        // Debug hook: an image file on this machine can stand in for a QQ picture bubble,
        // so the whole picture pipeline is testable without sending anything in QQ.
        let images = [];
        let resolvedImagePath = '';
        if (body.imagePath) {
          try {
            resolvedImagePath = resolveAllowedImagePath(String(body.imagePath), { rootDir }).path;
          } catch (error) {
            if (error instanceof ImagePathError) return json({ ok: false, error: error.message }, 400);
            return json({ ok: false, error: `读取图片失败：${error?.message ?? error}` }, 400);
          }
        }
        if (body.imagePath) {
          try {
            const attachments = ctx.get('attachments');
            const data = await readFile(resolvedImagePath);
            const ref = await attachments.saveImage({ data, mediaType: 'image/png', name: basename(resolvedImagePath) });
            images = [ref];
          } catch (error) {
            return json({ ok: false, error: `读取图片失败：${error?.message ?? error}` }, 400);
          }
        }
        // live:true 走真正的「长回合」：注入唤醒包，模型用 qq_say / qq_wait_for_messages /
        // qq_sleep 自己决定什么时候说话、什么时候退场（自主聊天的实际执行路径）。
        if (body.live === true) {
          const status = statusSnapshot();
          if (!status.running || !status.chat) return json({ ok: false, error: 'QQ 未连接或没有打开的会话' }, 400);
          // imagePath：把本机一张图当成本次消息的图片（验证看图链路，不依赖别人发图）。
          let liveImages = [];
          if (body.imagePath) {
            try {
              const attachments = ctx.get('attachments');
              const data = await readFile(resolvedImagePath);
              const lower = resolvedImagePath.toLowerCase();
              const ref = await attachments.saveImage({
                data,
                mediaType: lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg' : 'image/png',
                name: basename(resolvedImagePath),
              });
              liveImages = [ref];
            } catch (error) {
              return json({ ok: false, error: `读取图片失败：${error?.message ?? error}` }, 400);
            }
          }
          const chat = status.chat;
          const chatType = status.chatKind === 'private' ? 'private' : 'group';
          const chatKey = `${chatType === 'group' ? 'g' : 'p'}:${chat}`;
          const message = {
            chatKey,
            chatType,
            groupId: chatType === 'group' ? chat : '',
            userId: body.userId ? String(body.userId) : '自检',
            nickname: body.nickname ? String(body.nickname) : '自检',
            target: chat,
            text: String(body.text ?? ''),
            messageId: `live-${Date.now().toString(36)}`,
            receivedAt: Date.now(),
            atSelf: true,
          };
          const turn = await engine.startTurn(chatKey, message, {
            reason: '插件自检（长回合）',
            direct: true,
            // 自检时可以把本机一张图当成本次消息的图片，验证「看图 → 回话」整条路。
            images: liveImages.length ? liveImages : null,
          });
          return json({ ok: true, chat, chatKey, turn, sent: (turn?.said || 0) > 0, answer: '', status: statusSnapshot() });
        }
        // send:true 已并入长回合：真正的发送只由模型在回合里调 qq_say 完成。
        // （旧的「一次性生成后把文本发出去」已删除：它会把模型的自我判断当正文发进群。）
        // raw:true 跳过判定与提示词组装，直接给会话投一条消息（排查会话/人设/超时用）。
        if (body.raw === true) {
          const rawText = String(body.text ?? '').trim();
          if (!rawText) return json({ ok: false, error: '没有指定文本' }, 400);
          const chatKey = String(body.chatKey ?? '').trim()
            || `p:${statusSnapshot().chat || store.config.qqnt.testChat || 'test'}`;
          const startedAt = Date.now();
          const selection = engine.resolveModel();
          const provider = String(body.provider ?? '').trim() || selection?.provider;
          const model = String(body.model ?? '').trim() || selection?.model;
          try {
            const result = await sessionChat.ask(chatKey, rawText, {
              provider,
              model,
              persona: typeof body.persona === 'string' && body.persona ? body.persona : '',
              timeoutMs: Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : 120000,
            });
            return json({
              ok: result.ok,
              raw: true,
              chatKey,
              text: result.text,
              error: result.error,
              turns: result.turns,
              ms: Date.now() - startedAt,
              provider: provider ?? '',
              model: model ?? '',
              session: sessionChat.sessions.get(chatKey)?.sessionId ?? '',
            });
          } catch (error) {
            return json({ ok: false, raw: true, chatKey, error: error?.message ?? String(error), ms: Date.now() - startedAt }, 500);
          }
        }
        const result = await engine.simulate({
          text: String(body.text ?? ''),
          nickname: body.nickname ? String(body.nickname) : undefined,
          userId: body.userId ? String(body.userId) : undefined,
          chatType: body.chatType === 'private' || body.chatType === 'group' ? body.chatType : undefined,
          groupId: body.groupId ? String(body.groupId) : undefined,
          images,
        });
        return json({ ok: true, ...result });
      }
      if (pathname === `${API_PREFIX}/logs/clear` && method === 'POST') {
        store.clearLogs();
        return json({ ok: true });
      }
      if (pathname === `${API_PREFIX}/stats/reset` && method === 'POST') {
        store.state.stats = { received: 0, replied: 0, sent: 0, errors: 0, startedAt: new Date().toISOString() };
        store.resetUsage();
        return json({ ok: true, stats: store.state.stats, usage: store.state.usage });
      }
      if (pathname === `${API_PREFIX}/usage/reset` && method === 'POST') {
        store.resetUsage();
        return json({ ok: true, usage: store.state.usage });
      }
      // Sender identity: QQ number is the key, the display name is only an alias.
      if (pathname === `${API_PREFIX}/whois` && method === 'POST') {
        const account = engine.accountContext();
        const body = await request.json().catch(() => ({}));
        const name = String(body?.name ?? '').trim();
        if (!name) return json({ ok: false, error: '没有指定发送人名字' }, 400);
        if (!client?.connected) return json({ ok: false, error: 'QQ 未连接' }, 400);
        try {
          const chatKey = String(body?.chatKey ?? '')
            || `g:${statusSnapshot().chat || store.config.qqnt.testChat || ''}`;
          const result = await engine.whoisForChat({
            name,
            chatKey,
            timeoutMs: Number(body?.timeoutMs) > 0 ? Number(body.timeoutMs) : 3000,
            y: Number(body?.y) || 0,
            account,
          });
          if (!result.ok) {
            const status = result.code === 'account_changed' ? 409 : result.code === 'bad_request' || result.code === 'no_transport' ? 400 : 500;
            return json({ ok: false, code: result.code, error: result.error }, status);
          }
          return json({ ok: true, who: result.who, bound: result.bound, backfill: result.backfill });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      // 探针：右键一条消息（或 rowY 那行的图片）并读回菜单；收藏表情的实现先靠它取证。
      if (pathname === `${API_PREFIX}/ctxmenu` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (!client?.connected) return json({ ok: false, error: 'QQ 未连接' }, 400);
        try {
          const result = await client.ctxmenu({
            x: Number(body?.x) || 0,
            y: Number(body?.y) || 0,
            rowY: Number(body?.rowY) || 0,
            label: String(body?.label ?? ''),
          });
          return json({ ok: true, result });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      // 探针：收藏一张对方发来的图（右键 → 添加到表情），并等 QQ 把原图写进表情目录。
      if (pathname === `${API_PREFIX}/collectsticker` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (!client?.connected) return json({ ok: false, error: 'QQ 未连接' }, 400);
        try {
          const result = await client.collectSticker({
            rowY: Number(body?.rowY) || 0,
            label: String(body?.label ?? ''),
            waitMs: Number(body?.waitMs) || 12000,
            dir: String(body?.dir ?? ''),
          });
          return json({ ok: true, result });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 500);
        }
      }
      if (pathname === `${API_PREFIX}/people` && method === 'GET') {
        return json({ ok: true, people: store.peopleList(), names: store.state.names, conflicts: store.state.nameConflicts });
      }
      if (pathname === `${API_PREFIX}/people/reset` && method === 'POST') {
        return json({ ok: true, ...store.resetPeople() });
      }
      // 维护用：把已知的人的旧记录一次性补齐（不点资料卡，纯本地文件）。
      if (pathname === `${API_PREFIX}/people/backfill` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const chat = String(body?.chatKey ?? '')
          || engine.currentChatKey
          || `g:${statusSnapshot().chat || store.config.qqnt.testChat || ''}`;
        return json(engine.backfillKnown(chat));
      }
      // 维护用：按转写里每行的名字重建旧轮次的「在场」一栏。
      if (pathname === `${API_PREFIX}/history/rebuild-speakers` && method === 'POST') {
        if (store.config.memory.enabled === false) return json({ ok: false, code: 409, error: '记忆系统已关闭' }, 409);
        const body = await request.json().catch(() => ({}));
        const chat = String(body?.chatKey ?? '')
          || engine.currentChatKey
          || `g:${statusSnapshot().chat || store.config.qqnt.testChat || ''}`;
        return json(engine.rebuildSpeakers(chat));
      }
      // 维护用：给最近几轮补摘要（正常由每轮收尾自动触发，这里留给回填/补跑）。
      if (pathname === `${API_PREFIX}/history/summarize` && method === 'POST') {
        if (store.config.memory.enabled === false) return json({ ok: false, code: 409, error: '记忆系统已关闭' }, 409);
        const account = engine.accountContext();
        const body = await request.json().catch(() => ({}));
        const chat = String(body?.chatKey ?? '')
          || engine.currentChatKey
          || `g:${statusSnapshot().chat || store.config.qqnt.testChat || ''}`;
        const limit = Number(body?.limit ?? 2) || 2;
        const result = await engine.backfillBlankSummaries(chat, limit, account);
        if (result.code === 'account_changed') return json({ ok: false, chatKey: chat, ...result }, 409);
        return json({ ok: true, chatKey: chat, ...result });
      }
      // 轮次目录 / 原文 / 检索：也给页面上排查「以前聊过什么」用。
      if (pathname === `${API_PREFIX}/history` && method === 'GET') {
        const chat = String(url.searchParams.get('chat') ?? '') || engine.currentChatKey || (client.status().chatKind === 'private' ? `p:${client.status().chat}` : `g:${client.status().chat}`);
        const last = Number(url.searchParams.get('last') ?? 10) || 10;
        // 和 qq_history_index 工具用同一套参数，页面上排查也能往前翻。
        const before = Number(url.searchParams.get('before') ?? NaN);
        const from = Number(url.searchParams.get('from') ?? NaN);
        const to = Number(url.searchParams.get('to') ?? NaN);
        const result = engine.historyIndex({
          chatKey: chat,
          last,
          before: Number.isFinite(before) ? before : undefined,
          from: Number.isFinite(from) ? from : undefined,
          to: Number.isFinite(to) ? to : undefined,
        });
        return json({
          ok: true,
          ...result,
          files: { log: store.chatLogFile(chat), index: store.episodeIndexFile(chat) },
        });
      }
      if (pathname === `${API_PREFIX}/history/search` && method === 'GET') {
        const chat = String(url.searchParams.get('chat') ?? '') || engine.currentChatKey || '';
        const query = String(url.searchParams.get('q') ?? '');
        const limit = Number(url.searchParams.get('limit') ?? 8) || 8;
        return json({ ok: true, ...engine.historySearch({ chatKey: chat, query, limit }) });
      }
      if (pathname === `${API_PREFIX}/history/episode` && method === 'GET') {
        const chat = String(url.searchParams.get('chat') ?? '') || engine.currentChatKey || '';
        const from = Number(url.searchParams.get('from') ?? 0) || 0;
        const to = Number(url.searchParams.get('to') ?? from) || from;
        return json({ ok: true, ...engine.historyEpisodes({ chatKey: chat, from, to }) });
      }
      if (pathname === `${API_PREFIX}/stickers` && method === 'GET') {
        return json({ ok: true, sticker: store.config.sticker, library: stickerLibrary() });
      }
      if (pathname === `${API_PREFIX}/stickers/image` && method === 'GET') {
        const hash = String(url.searchParams.get('hash') ?? '').trim().toLowerCase();
        const item = store.listStickers().find((entry) => entry.hash === hash);
        const file = stickerPath(item);
        if (!file) return json({ ok: false, error: '没有这张表情的图片' }, 404);
        try {
          const data = await readFile(file);
          const mediaType = sniffMediaType(data, MEDIA_BY_EXT[path.extname(file).toLowerCase()] ?? 'image/jpeg');
          return new Response(data, { status: 200, headers: { 'content-type': mediaType, 'cache-control': 'no-store' } });
        } catch {
          return json({ ok: false, error: '图片文件不见了，请重新同步' }, 404);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/sync` && method === 'POST') {
        try {
          const body = await request.json().catch(() => ({}));
          /* Moved into lib/sticker-sync.js so the collect tool can reuse the exact same merge:
           * membership comes from 我的收藏, artwork from the folder, and a failed/partial panel
           * scan never shrinks the library. */
          const synced = await syncStickerLibrary({ client, store, log, dir: String(body.dir ?? '') });
          return json({
            ok: true,
            ...synced.merged,
            dir: synced.dir,
            panel: synced.panel,
            usable: synced.usable,
            partial: synced.partial,
            authoritative: synced.authoritative,
            titled: synced.titled,
            dropped: synced.dropped,
            unmatched: synced.unmatched,
            library: stickerLibrary(),
          });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/reset` && method === 'POST') {
        const cleared = store.resetStickers();
        log('warn', '表情库已清空，需要重新同步');
        return json({ ok: true, ...cleared, library: stickerLibrary() });
      }
      if (pathname === `${API_PREFIX}/stickers/update` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const updated = store.patchSticker(body.hash, isPlainObject(body.patch) ? body.patch : body);
        if (!updated) return json({ ok: false, error: '库里没有这张表情' }, 404);
        return json({ ok: true, item: updated });
      }
      if (pathname === `${API_PREFIX}/stickers/describe` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const limit = Math.max(1, Math.min(12, Number(body.limit) || 4));
        try {
          const result = await describeStickers(limit);
          return json({ ok: true, ...result, library: stickerLibrary() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/collect` && method === 'POST') {
        // 和会话里的 qq_sticker_collect 同一个入口：用来手动补收一张，也方便排查。
        const body = await request.json().catch(() => ({}));
        try {
          const result = await finishCollect(
            await engine.stickerToolCollect({ messageId: body.messageId ?? '', preferClick: body.via !== 'invoke', index: body.index ?? 0, force: body.force === true }),
          );
          return json({ ok: result.ok !== false, result, library: stickerLibrary() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/match` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        try {
          const item = store.listStickers().find((entry) => entry.hash === String(body.hash ?? '').toLowerCase());
          const result = await client.matchSticker({ hash: body.hash, title: body.title || item?.title, fp: item?.fp });
          return json({ ok: true, result });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/checkall` && method === 'POST') {
        // One panel session for the whole library (per-item open/close made QQ flicker).
        const items = store.listStickers().filter((item) => item.enabled !== false);
        if (items.length === 0) return json({ ok: false, error: '表情库为空' }, 400);
        try {
          const result = await client.checkStickers(items);
          return json({ ok: true, ...result, library: stickerLibrary() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/send` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const hash = String(body.hash ?? '').toLowerCase();
        const item = store.listStickers().find((entry) => entry.hash === hash);
        if (!item && !body.title) return json({ ok: false, error: '表情库里没有这张表情' }, 400);
        const current = statusSnapshot();
        if (!current.chat) return json({ ok: false, error: 'QQ 里没有打开的会话' }, 400);
        // Same path as the model's qq_sticker_send: the engine checks that the picture really
        // landed in the timeline, retries once, and only then claims success.
        const chatKey = `${current.chatKind === 'group' ? 'g' : 'p'}:${current.chat}`;
        try {
          const ok = await engine.sendSticker(chatKey, {
            hash: body.hash || item?.hash || '',
            title: body.title || item?.title || '',
            fp: item?.fp,
          }, {});
          return json({ ok, result: { ok, hash: body.hash || item?.hash || '', title: body.title || item?.title || '' }, status: statusSnapshot() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/stickers/flush` && method === 'POST') {
        try {
          const result = await client.flushDraft();
          return json({ ok: true, result, status: statusSnapshot() });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/tasks/run` && method === 'POST') {
        const account = engine.accountContext();
        const body = await request.json().catch(() => ({}));
        const task = store.config.tasks.find((item) => item.id === String(body.id ?? ''));
        if (!task) return json({ ok: false, error: '没有这个定时任务' }, 400);
        try {
          // Manual runs must NOT claim the scheduled slot: doing so used to cancel the real run
          // (a 01:54 test claimed `2026-11-27|07:45`, so the 07:45 task never fired).
          const status = client.status();
          const result = await engine.runTask(task, { manual: true, account });
          const ok = result.ok !== false;
          let error = result.error;
          if (!ok && !error) error = result.skipped ? '任务被跳过' : '发送失败';
          return json({ ok, ...(error ? { error } : {}), result, status });
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error) }, 400);
        }
      }
      if (pathname === `${API_PREFIX}/tasks/check` && method === 'GET') {
        // "Why did my 08:00 task not fire?" — one request answers it.
        const now = new Date();
        const status = client.status();
        const schedule = scheduleInfo ?? {};
        return json({
          ok: true,
          now: now.toISOString(),
          clock: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
          schedule: {
            ticks: schedule.ticks ?? 0,
            lastTickAt: schedule.lastTickAt ?? 0,
            lastTickAgeMs: schedule.lastTickAt ? Date.now() - schedule.lastTickAt : null,
            lastRunAt: schedule.lastRunAt ?? 0,
            lastResults: schedule.lastResults ?? [],
            lastError: schedule.lastError ?? '',
          },
          masterSwitch: Boolean(store.config.enabled),
          client: { running: Boolean(status.running), connected: Boolean(status.connected), chat: status.chat ?? '', chatKind: status.chatKind ?? '' },
          quiet: engine.quietState(),
          peak: engine.billingState(),
          tasks: engine.taskView(now),
        });
      }
      if (pathname === `${API_PREFIX}/holidays` && method === 'GET') {
        return json({
          ok: true,
          builtinYears: builtinHolidayYears(),
          ...store.holidaySummary(),
          custom: store.config.holidays?.custom ?? [],
          today: resolveDay(new Date(), store.config.holidays?.custom ?? []),
        });
      }
      if (pathname === `${API_PREFIX}/holidays/sync` && method === 'POST') {
        // 法定节假日每年由国务院另行通知，日期不固定 → 必须能联网刷新。
        // 默认一次同步「今年 + 明年」：国务院一般在 11 月底前公布次年的安排。
        const body = await request.json().catch(() => ({}));
        const now = new Date();
        const wanted = Number(body?.year);
        if (body && body.year !== undefined && body.year !== null && body.year !== '') {
          if (!Number.isFinite(wanted) || wanted < 2000 || wanted > 2100) {
            return json({ ok: false, error: `年份不合法：${body.year}（2000–2100）` }, 400);
          }
        }
        const years = Number.isFinite(wanted) && wanted > 2000
          ? [Math.floor(wanted)]
          : [now.getFullYear(), now.getFullYear() + 1];
        const results = [];
        const failures = [];
        for (const year of years) {
          try {
            const table = await fetchHolidayTable({ year });
            store.setHolidayTable(year, table);
            results.push({
              year,
              source: table.source,
              fetchedAt: table.fetchedAt,
              offDays: table.offDays.size,
              workdays: table.workdays.size,
              names: table.names,
            });
            log('info', `节假日表已同步：${year} 年（${table.source}，放假 ${table.offDays.size} 天，调休上班 ${table.workdays.size} 天）`);
          } catch (error) {
            const message = String(error?.message ?? error);
            failures.push({ year, error: message });
            log('warn', `节假日表同步失败（${year} 年）：${message}`);
          }
        }
        if (!results.length) {
          const message = failures.map((item) => `${item.year} 年：${item.error}`).join('；') || '同步失败';
          store.noteHolidayError(message);
          return json({ ok: false, error: message, failures, ...store.holidaySummary() }, 400);
        }
        setRemoteHolidayTables(store.holidayRemote());
        const first = results[0];
        return json({
          ok: true,
          ...first,
          results,
          failures,
          ...store.holidaySummary(),
        });
      }
      if (pathname === `${API_PREFIX}/tasks/reset` && method === 'POST') {
        store.resetTaskRuns();
        return json({ ok: true, tasks: engine.taskView() });
      }
      if (pathname === `${API_PREFIX}/search` && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const query = String(body?.query ?? '').trim();
        if (!query) return json({ ok: false, error: '没有指定搜索词' }, 400);
        const limit = Number.isFinite(body?.limit) ? Math.max(1, Math.min(10, Math.round(body.limit))) : 5;
        // 走和聊天/定时任务同一个取数出口（搜索优先、天气有接口兜底）。
        const found = await engine.lookup({ kind: 'lookup', query, maxResults: limit, force: true });
        return json({
          ok: Boolean(found.text),
          provider: engine.resolveModel()?.provider || '',
          query: found.query,
          text: found.text,
          error: found.error,
          source: found.source,
        });
      }
      if (pathname === `${API_PREFIX}/webcheck` && method === 'GET') {
        const web = (() => {
          try {
            return ctx.get('web') ?? null;
          } catch {
            return null;
          }
        })();
        if (!web) return json({ ok: false, error: '没有 web 服务' });
        let providers = null;
        let ready = null;
        try {
          providers = typeof web.listProviders === 'function' ? web.listProviders() : null;
        } catch (error) {
          providers = { error: error?.message ?? String(error) };
        }
        try {
          ready = typeof web.searchReady === 'function' ? await web.searchReady() : null;
        } catch (error) {
          ready = `error: ${error?.message ?? error}`;
        }
        return json({ ok: true, searchReady: ready, providers });
      }
      if (pathname === `${API_PREFIX}/web-config` && method === 'POST') {
        // 网络搜索的鉴权与端点写在 Harness 的 settings 里，插件只做一次转发：
        // 这样用户不必自己去翻设置页，也方便排查 401/404。
        const body = await request.json().catch(() => ({}));
        const settings = ctx.get('settings');
        if (!settings?.update) return json({ ok: false, error: '没有 settings 服务' }, 400);
        const applied = {};
        try {
          if (typeof body.baseURL === 'string') {
            await settings.update('web-search-deepseek', { baseURL: body.baseURL });
            applied.baseURL = body.baseURL;
          }
          if (typeof body.apiKey === 'string') {
            await settings.update('web-search-deepseek', { apiKey: body.apiKey });
            applied.apiKey = body.apiKey ? '已写入' : '已清空';
          }
          if (typeof body.searchProvider === 'string') {
            await settings.update('web', { searchProvider: body.searchProvider });
            applied.searchProvider = body.searchProvider;
          }
        } catch (error) {
          return json({ ok: false, error: error?.message ?? String(error), applied }, 400);
        }
        // 端点/密钥改动后立刻重试一次，顺手把冷却清掉。
        engine.searchBrokenUntil = 0;
        return json({ ok: true, applied });
      }
      return json({ ok: false, error: `未知接口 ${method} ${pathname}` }, 404);
    } catch (error) {
      log('error', `接口 ${pathname} 失败：${error?.message ?? error}`);
      return json({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  };

  /* ------------------------------ registration ---------------------------- */

  // Registration has to wait for the host to publish its services. A cold start can activate this
  // plugin before `webServer`/`tools` exist; back then the route and the agent tools were both
  // silently skipped, so the management page answered 404 while the plugin otherwise looked fine.
  ctx.inject(['webServer', 'tools'], (hostCtx) => {
  // 可选模块的 import 是异步的：必须等它进入 features.list 后再注册工具，
  // 否则启动日志会写「已就绪」，extra 工具却因为当时列表为空而漏掉。
  void featuresReady.then(() => sessionChat.registerGlobalTools(hostCtx));
  hostCtx.effect(() => {    const disposers = [];
    try {
      const webServer = ctx.get('webServer');
      if (webServer?.register) {
        const origin = (() => {
          try {
            return webServer.getOrigin();
          } catch {
            return 'http://127.0.0.1';
          }
        })();
        disposers.push(
          webServer.register({
            kind: 'prefix',
            path: API_PREFIX,
            // Make the dependency on DSH authentication explicit. The fixed
            // marker header is only a CSRF-ish convenience, not a credential.
            auth: 'required',
            handler: async (req, res, peer) => {
              let response;
              try {
                if (!peer || peer.principal?.kind !== 'owner') {
                  response = json({ ok: false, error: '管理接口仅允许 DSH 所有者访问' }, 403);
                  await writeResponse(res, response);
                  return;
                }
                const request = await toRequest(req, origin);
                // The web server keeps the first handler registered for a path, so a reloaded
                // plugin would otherwise keep answering through the stale module closure. Route
                // every request through a mutable global that the newest activation installs.
                const forward = globalThis.__dshQQntFishbowlDispatch ?? handleRequest;
                response = await forward(request, peer);
              } catch (error) {
                response = json({ ok: false, error: error?.message ?? String(error) }, 400);
              }
              try {
                await writeResponse(res, response);
              } catch {
                try {
                  res.destroy();
                } catch {
                  /* ignore */
                }
              }
            },
          }),
        );
        log('info', `已挂载管理页接口 ${API_PREFIX}（${origin}）`);
        globalThis.__dshQQntFishbowlRoutesMounted = true;
      } else {
        log('warn', 'webServer 服务不可用，管理页无法读取数据');
      }
      const dispatch = (request, peer) => handleRequest(request, peer);
      const previousDispatch = globalThis.__dshQQntFishbowlDispatch;
      globalThis.__dshQQntFishbowlDispatch = dispatch;
      disposers.push(() => {
        if (globalThis.__dshQQntFishbowlDispatch === dispatch) globalThis.__dshQQntFishbowlDispatch = previousDispatch;
      });
    } catch (error) {
      log('error', `注册接口失败：${error?.message ?? error}`);
    }

    // Agent tools ------------------------------------------------------------
    try {
      const tools = ctx.get('tools');
      if (tools?.register) {
        disposers.push(
          tools.register({
            name: `${TOOL_PREFIX}status`,
            description: '查看 dsh-QQntFishbowl（QQ 机器人）的连接状态、自动聊天配置摘要与运行统计。',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            output: { schema: { type: 'object' }, render: (_args, value) => textResult(value) },
            execute: async () => ({
              status: statusSnapshot(),
              stats: store.state.stats,
              usage: store.state.usage,
              persona: store.config.persona.name,
              talk: {
                wakeProbability: store.config.talk.wakeProbability,
                observeMs: store.config.talk.observeMs,
                engageWindowMs: store.config.talk.engageWindowMs,
                maxRounds: store.config.talk.maxRounds,
                preSleepWaitMs: store.config.talk.preSleepWaitMs,
                keywords: store.config.talk.keywords,
              },
              phase: Object.fromEntries([...engine.chats].map(([key, chat]) => [key, chat.phase])),
              access: store.config.access,
              chats: store.state.chats,
            }),
          }),
        );
        disposers.push(
          tools.register({
            name: `${TOOL_PREFIX}send`,
            description: '以机器人身份向当前打开的 QQ 会话发送一条消息（插件不切换会话；target 必须与 QQ 里当前打开的会话名一致，留空表示使用当前会话）。',
            parameters: {
              type: 'object',
              properties: {
                chatType: { type: 'string', enum: ['group', 'private'], description: '群聊或私聊（留空按当前会话自动判断）' },
                target: { type: 'string', description: '会话名称：群名或好友昵称；留空表示当前打开的会话' },
                text: { type: 'string', description: '要发送的内容' },
              },
              required: ['text'],
              additionalProperties: false,
            },
            output: { schema: { type: 'object' }, render: (_args, value) => textResult(value) },
            execute: async (args) => {
              const typed = isPlainObject(args) ? args : {};
              try {
                const status = client.status();
                const target = String(typed.target ?? '').trim() || status.chat || '';
                const chatType =
                  typed.chatType === 'private' || typed.chatType === 'group'
                    ? typed.chatType
                    : status.chatKind || (target.length > 8 ? 'group' : 'private');
                const result = await engine.say({
                  chatType,
                  target,
                  text: String(typed.text ?? ''),
                });
                return { ok: true, result };
              } catch (error) {
                return { ok: false, error: error?.message ?? String(error) };
              }
            },
          }),
        );
        disposers.push(
          tools.register({
            name: `${TOOL_PREFIX}configure`,
            description: '调整 dsh-QQntFishbowl（QQ 机器人）的参与模型参数（唤醒概率、观望停顿、轮次窗口、沉睡时长、关键词、人设名字）。',
            parameters: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean', description: '总开关' },
                wakeProbability: { type: 'number', description: '普通消息唤醒概率 0~1（默认 0.05）' },
                observeMs: { type: 'number', description: '观望停顿毫秒：最后一条消息后多久没人再说才判断接不接（默认 8000）' },
                engageWindowMs: { type: 'number', description: '刚聊完的人再说话、多久内算接着聊（毫秒，默认 300000）' },
                maxRounds: { type: 'number', description: '一次 qq_say 最多带几条（1–8，默认 3），不结束轮次' },
                preSleepWaitMs: { type: 'number', description: '群聊沉睡前观察毫秒（默认 300000）' },
                keywords: { type: 'array', items: { type: 'string' }, description: '唤醒关键词' },
                personaName: { type: 'string', description: '机器人昵称' },
                dryRun: { type: 'boolean', description: '演练模式：只生成不发送' },
                maxRequestBytes: {
                  type: 'number',
                  description: '请求体上限（字节，0~10485760，0 = 不限制）；超过则不发请求，直接回一条「503」',
                },
              },
              additionalProperties: false,
            },
            output: { schema: { type: 'object' }, render: (_args, value) => textResult(value) },
            execute: async (args) => {
              const typed = isPlainObject(args) ? args : {};
              const patch = {};
              if (typeof typed.enabled === 'boolean') patch.enabled = typed.enabled;
              if (typeof typed.dryRun === 'boolean') patch.debug = { dryRun: typed.dryRun };
              const talk = {};
              if (Number.isFinite(typed.wakeProbability)) talk.wakeProbability = typed.wakeProbability;
              if (Number.isFinite(typed.observeMs)) talk.observeMs = typed.observeMs;
              if (Number.isFinite(typed.engageWindowMs)) talk.engageWindowMs = typed.engageWindowMs;
              if (Number.isFinite(typed.maxRounds)) talk.perSay = typed.maxRounds; // 旧参数名保留：现在表示一次发言最多几条
              if (Number.isFinite(typed.preSleepWaitMs)) talk.preSleepWaitMs = typed.preSleepWaitMs;
              if (Array.isArray(typed.keywords)) talk.keywords = typed.keywords;
              // 老参数仍然接受，映射到新模型上，免得旧调用失效。
              if (Number.isFinite(typed.triggerProbability)) talk.wakeProbability = typed.triggerProbability;
              if (Object.keys(talk).length > 0) patch.talk = talk;
              if (typeof typed.personaName === 'string' && typed.personaName.trim()) {
                patch.persona = { name: typed.personaName.trim() };
              }
              if (Number.isFinite(typed.maxRequestBytes)) {
                patch.model = { maxRequestBytes: Math.max(0, Math.min(10 * 1024 * 1024, Math.round(typed.maxRequestBytes))) };
              }
              const next = store.patchConfig(patch);
              if (!next.enabled) engine.stopProactiveLoop();
              else if (next.proactive.enabled) engine.startProactiveLoop();
              log('info', '配置已通过工具更新');
              return {
                ok: true,
                enabled: next.enabled,
                talk: next.talk,
                persona: next.persona.name,
                maxRequestBytes: next.model.maxRequestBytes,
              };
            },
          }),
        );
      }
    } catch (error) {
      log('warn', `注册工具失败：${error?.message ?? error}`);
    }

    // Session command --------------------------------------------------------
    try {
      const commands = ctx.get('commands');
      if (commands?.register) {
        disposers.push(
          commands.register({
            name: COMMAND_ID,
            description: 'dsh-QQntFishbowl：status / on / off / say <群号> <内容>',
            input: { hint: 'status | on | off | say <目标> <内容>' },
            handler: async (invocation) => {
              const raw = String(invocation?.rawInput ?? '').trim();
              const [head, ...rest] = raw.split(/\s+/);
              try {
                switch ((head || 'status').toLowerCase()) {
                  case 'on':
                    store.patchConfig({ enabled: true });
                    return { kind: 'success', text: 'dsh-QQntFishbowl 已开启' };
                  case 'off':
                    store.patchConfig({ enabled: false });
                    engine.stopProactiveLoop();
                    return { kind: 'success', text: 'dsh-QQntFishbowl 已关闭' };
                  case 'say': {
                    const [target, ...words] = rest;
                    const body = words.join(' ');
                    if (!target || !body) return { kind: 'error', text: `用法：${COMMAND_NAME} say <群号或QQ号> <内容>` };
                    await engine.say({ chatType: target.length > 8 ? 'group' : 'private', target, text: body });
                    return { kind: 'success', text: `已发送到 ${target}` };
                  }
                  case 'status':
                  default: {
                    const status = statusSnapshot();
                    const lines = [
                      `连接：${status.running ? (status.chat ? '已就绪' : '驱动运行中，但没有打开的会话') : status.connecting ? '连接中' : '未连接'}`,
                      `会话：${status.chat || '(未打开)'}${status.minimized ? '（窗口已最小化：已挂起，还原后自动恢复）' : ''}`,
                      `登录：${status.self || '-'}`,
                      `机器人：${store.config.enabled ? '开启' : '关闭'}${store.config.debug.dryRun ? '（演练模式）' : ''}`,
                      `统计：收到 ${store.state.stats.received}，回复 ${store.state.stats.replied}，失败 ${store.state.stats.errors}`,
                      `静默：${(() => {
                        try {
                          const state = engine.quietState();
                          return state.quiet ? `是（${state.reason}）` : `否（${state.reason}）`;
                        } catch (error) {
                          return `规则异常：${error?.message ?? error}`;
                        }
                      })()}`,
                      `用量：${store.state.usage.calls} 次调用，输入 ${store.state.usage.inputTokens} / 输出 ${store.state.usage.outputTokens} tokens，共 ${store.state.usage.requestBytes} 字节请求`,
                      `计费：${(() => {
                        try {
                          const state = engine.billingState();
                          const phase = state.peak ? '高峰' : '闲时';
                          const gate = store.config.quiet.peak.enabled ? '仅闲时收发' : '全天收发';
                          return `${phase}（${gate}）—— ${state.reason}`;
                        } catch (error) {
                          return `规则异常：${error?.message ?? error}`;
                        }
                      })()}`,
                    ];
                    if (status.lastError) lines.push(`最近错误：${status.lastError}`);
                    return { kind: 'success', text: lines.join('\n') };
                  }
                }
              } catch (error) {
                return { kind: 'error', text: error?.message ?? String(error) };
              }
            },
          }),
        );
      }
    } catch (error) {
      log('warn', `注册命令 ${COMMAND_NAME} 失败：${error?.message ?? error}`);
    }

    // Agent tools ------------------------------------------------------------
    try {
      const tools = ctx.get('tools');
      log('info', `tools 服务${tools?.register ? '可用' : '不可用'}（${tools ? typeof tools.register : 'undefined'}）`);
    } catch (error) {
      log('warn', `读取 tools 服务失败：${error?.message ?? error}`);
    }

    // Auto connect -----------------------------------------------------------
    if (store.config.enabled && store.config.qqnt.autoConnect) {
      const timer = setTimeout(() => {
        connect().then((outcome) => {
          if (!outcome.ok) log('warn', `自动连接失败：${outcome.error}`);
        });
      }, 1500);
      if (timer?.unref) timer.unref();
      disposers.push(() => clearTimeout(timer));
    } else if (store.config.proactive.enabled && store.config.enabled) {
      engine.startProactiveLoop();
    }

    // Scheduled tasks --------------------------------------------------------
    // A 20 s ticker with a 15-minute catch-up window per slot; the store remembers the run key so
    // one occurrence never fires twice, even across plugin reloads.
    {
      // Observable scheduler: every tick timestamps itself, so "did the ticker run?" can be
      // answered from GET /dsh-QQntFishbowl-api/tasks/check instead of guessing from the log ring.
      const schedule = { lastTickAt: 0, lastRunAt: 0, ticks: 0, lastResults: [], lastError: '' };
      scheduleInfo = schedule;
      let mutedUntil = 0;
      let nicknameSaved = false;
      const tick = async () => {
        schedule.lastTickAt = Date.now();
        schedule.ticks += 1;
        try {
          // Account binding: until a QQ number is known the data lives in `accounts/_pending`.
          // Wait for the whole handshake — QQNT logged in, the window found, and a conversation
          // actually open — because only then do we know who is driving and which transcripts apply.
          const bootStatus = client.status() ?? {};
          const chatOpen = String(bootStatus.chat ?? '').trim();
          if (!activeUin && bootStatus.connected && chatOpen) {
            try {
              const settings = readSettings(settingsRoot);
              const candidates = scanAccounts({ override: settings.ntqq?.tencentFiles ?? '' });
              if (candidates.length) {
                const picked = candidates[0];
                const switched = await switchAccount(picked, { source: 'auto-bind' });
                if (switched.ok) {
                  log('info', `已自动绑定账号 #${picked.uin}（${picked.dir}），数据目录与设置都切到 accounts/${picked.uin}/`);
                } else {
                  log('warn', `自动绑定账号未完成：${switched.error}`);
                }
              }
            } catch (error) {
              log('warn', `自动绑定账号失败：${error?.message ?? error}`);
            }
          } else if (activeUin && bootStatus.connected && chatOpen) {
            // The QQ client can switch accounts without restarting the plugin: the freshest
            // `Tencent Files\<uin>` folder is then somebody else's, and writing their chats into
            // the previous account's folder is worse than doing nothing. Follow the switch.
            try {
              const settings = readSettings(settingsRoot);
              const picked = scanAccounts({ override: settings.ntqq?.tencentFiles ?? '' })[0];
              const fresh = picked && Date.now() - Number(picked.latestMs ?? 0) <= 10 * 60_000;
              if (picked && picked.uin !== activeUin && fresh) {
                const switched = await switchAccount(picked, { source: 'auto-follow' });
                if (switched.ok) {
                  nicknameSaved = false;
                  log('info', `QQ 登录的账号换成了 #${picked.uin}（${picked.dir}），数据目录与设置都切到 accounts/${picked.uin}/`);
                } else {
                  log('warn', `跟随账号切换未完成：${switched.error}`);
                }
              }
            } catch (error) {
              log('warn', `跟随账号切换失败：${error?.message ?? error}`);
            }
          }
          if (activeUin && client.status().self && !nicknameSaved) {
            nicknameSaved = true;
            try {
              // The nickname QQ shows for the signed-in account is our cross-check that
              // `accounts/<uin>/` really belongs to the client in front of us.
              ensureAccountDir(rootDir, activeUin, { nickname: client.status().self });
              markVerified(settingsRoot, activeUin, {
                nickname: client.status().self,
                verified: true,
                verifiedBy: 'uia',
                source: 'status.self',
              });
              log('info', `账号核对：#${activeUin} 的昵称是「${client.status().self}」`);
            } catch {
              /* nickname is a convenience, never a requirement */
            }
          }
          if (!store.config.enabled) {
            // The master switch stops replying AND the scheduler; say so once an hour instead of
            // staying silent, because a quiet morning is exactly what the user notices.
            if (Date.now() > mutedUntil) {
              mutedUntil = Date.now() + 60 * 60_000;
              log('warn', '定时任务调度暂停：自动聊天总开关是关的');
            }
            return;
          }
          // 参与模型：群里 5 分钟（私聊 2 分钟）没人说话就睡觉。
          engine.tickChats();
          const results = await engine.runDueTasks();
          if (results.length > 0) {
            schedule.lastResults = results;
            schedule.lastRunAt = Date.now();
            log('info', `定时任务本轮处理 ${results.length} 条`);
          }
        } catch (error) {
          const why = String(error?.message ?? error);
          /* 驱动正忙着扫面板/点菜单时，一次 read 超时属正常抖动：记一条 debug 就好，
           * 别把它挂成「最近错误」，否则状态页会长期显示一个已经恢复的故障。 */
          if (/超时|timeout/i.test(why)) {
            log('debug', `定时任务调度本轮跳过（${why}）`);
          } else {
            schedule.lastError = why;
            log('warn', `定时任务调度失败：${why}`);
          }
        } finally {
          if (applyBilling) applyBilling();
        }
      };
      const handle = setInterval(tick, 20_000);
      if (handle?.unref) handle.unref();
      disposers.push(() => clearInterval(handle));
      const warmup = setTimeout(tick, 5000);
      if (warmup?.unref) warmup.unref();
      disposers.push(() => clearTimeout(warmup));
    }

    // Billing gate -----------------------------------------------------------
    // Re-evaluated every half minute (and immediately on config changes), so a
    // peak/off-peak transition is picked up without a restart.
    {
      applyBilling();
      const handle = setInterval(applyBilling, 30_000);
      if (handle?.unref) handle.unref();
      disposers.push(() => clearInterval(handle));
      disposers.push(() => client.setPaused(false));
    }

    // Session housekeeping (observe only) ------------------------------------
    // 重载不再删任何会话：只报一次家底。删东西必须由人显式触发
    // （POST /sessions/keepone 默认 dryRun，确认后才删孤儿）。
    {
      const timer = setTimeout(() => {
        try {
          const inv = sessionChat.inventory();
          const registered = Object.keys(inv.registry).length;
          const orphans = sessionChat.orphanIds().length;
          log('info', `会话家底：登记 ${registered} 个聊天、磁盘 ${inv.stored.length} 个 QQ 会话、孤儿 ${orphans} 个（不自动清理）`);
        } catch (error) {
          log('warn', `读取会话家底失败：${error?.message ?? error}`);
        }
      }, 8000);
      if (timer?.unref) timer.unref();
      disposers.push(() => clearTimeout(timer));
    }

    log('info', `dsh-QQntFishbowl 插件已加载（数据目录：${store.dir}）`);

    let disposePromise = null;
    let releasePromise = null;
    const disposeAll = () => {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* ignore */
          }
        }
        disposers.length = 0;
        boundRelocationStopped = true;
        contextTtl.dispose();
        engine.stopProactiveLoop();
        engine.dispose();
        client.disconnect('插件卸载');
        // Release the DSH agents we created: a leaked handle keeps the session's
        // write lock, which then blocks resume after the next reload.
        await sessionChat.disposeAll().catch(() => {});
      })();
      return disposePromise;
    };
    const waitEngineIdle = async (ms) => {
      if (typeof engine.hasOpenTurns !== 'function') return true;
      const end = Date.now() + Math.max(0, ms);
      while (Date.now() < end) {
        if (!engine.hasOpenTurns()) return true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return !engine.hasOpenTurns();
    };
    const releaseForReload = (reason = '插件重载', timeoutMs = RELEASE_TIMEOUT_MS) => {
      if (releasePromise) return releasePromise;
      releasePromise = (async () => {
        try {
          engine.beginAccountSwitch?.(reason);
        } catch {
          /* older engine shape */
        }
        try {
          engine.requestExit?.(reason);
        } catch {
          /* ignore */
        }
        // First let turns exit on their own; only then ask the agent to cancel.
        let idle = await waitEngineIdle(Math.min(10_000, timeoutMs));
        if (!idle) {
          for (const key of [...(sessionChat.sessions?.keys?.() ?? [])]) {
            try {
              await waitFor(sessionChat.abort?.(key), 1500);
            } catch {
              /* best effort */
            }
          }
          for (const key of [...(engine.live?.keys?.() ?? [])]) {
            try {
              await engine.abortTurn?.(key);
            } catch {
              /* best effort */
            }
          }
          idle = await waitEngineIdle(Math.max(0, timeoutMs - 10_000));
        }
        // Wait for per-chat ask/ensure jobs that may be between engine flags.
        const jobs = [
          ...(sessionChat.queue?.values?.() ?? []),
          ...(sessionChat.creating?.values?.() ?? []),
        ].map((job) => Promise.resolve(job).catch(() => {}));
        if (jobs.length) {
          const settled = await waitFor(Promise.allSettled(jobs), Math.min(3000, Math.max(1, timeoutMs)));
          if (settled.timeout) idle = false;
        }
        await disposeAll();
        return { ok: idle, timeout: !idle, error: idle ? '' : `旧实例在 ${timeoutMs}ms 内仍有未结束的回合` };
      })();
      return releasePromise;
    };
    // The previous activation is released by apply() before any migration runs.
    // Keep the same release closure on the instance so a hot reload can drain the
    // old driver, agents, and in-flight turns before touching data (A21).
    globalThis.__dshQQntFishbowlInstance = { dispose: disposeAll, release: releaseForReload };

    return async () => {
      if (globalThis.__dshQQntFishbowlInstance?.dispose === disposeAll) globalThis.__dshQQntFishbowlInstance = null;
      const task = releaseForReload('插件卸载', RELEASE_TIMEOUT_MS);
      pendingReleases.add(task);
      try {
        await task;
      } finally {
        pendingReleases.delete(task);
      }
    };
  });
  });

  // If the host never publishes webServer/tools, the inject callback above never runs and the
  // failure is silent by construction. Leave a breadcrumb on disk instead.
  const mountWatch = setTimeout(() => {
    if (globalThis.__dshQQntFishbowlRoutesMounted) return;
    try {
      fs.appendFileSync(
        path.join(store.dir, 'plugin.log'),
        `[${new Date().toISOString()}] warn 20 秒内没等到 webServer/tools，管理页路由没挂上\n`,
      );
    } catch {
      /* ignore */
    }
  }, 20_000);
  if (mountWatch?.unref) mountWatch.unref();
}
