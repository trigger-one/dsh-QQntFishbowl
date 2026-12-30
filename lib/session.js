/**
 * Bridge between QQ chats and real DeepSeek Harness agent sessions.
 *
 * One DSH session per QQ chat: a QQ message becomes an ordinary user message in
 * that session, the loop runs a normal turn (with the session's own model route,
 * tools and system prompt), and the final assistant text is handed back so the
 * QQ transport can send it out.
 *
 * This module never touches the QQ window itself; it only speaks agent API.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PERSONA_SECTION_NAME,
  PROJECT_NAME,
  SESSION_PREFIX,
  TOOL_PREFIX,
  WORKSPACE_TITLE,
} from './identity.js'
import { withQuote } from './quote.js'
import { recordFeatureRegistration } from './features.js'

/**
 * 内部安全阈值：回合本身没有时间上限（只由 qq_sleep 结束），这里只防「工具/模型挂死」。
 * 2.5 小时略高于实测最长轮次（约 2h30m 内），不进配置、对用户不可见。
 */
const MAX_TURN_MS = 2.5 * 3600_000

/** 安全初始化（system prompt / 工具限制 / 执行守卫）失败时抛出，便于上层区分权限故障与写句柄冲突。 */
export class QQSetupError extends Error {
  constructor(phase, message, cause) {
    super(message)
    this.name = 'QQSetupError'
    this.phase = String(phase || 'setup')
    this.code = `QQ_SETUP_${this.phase.toUpperCase()}`
    if (cause !== undefined) this.cause = cause
  }
}

/** 恢复状态无法确认时抛出；调用方必须保留原会话，不能据此新建 -gN 世代。 */
export class SessionRestoreUnknownError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'SessionRestoreUnknownError'
    this.code = 'SESSION_RESTORE_UNKNOWN'
    this.attempts = details.attempts ?? 0
    this.status = details.status ?? 'unknown'
    if (details.cause !== undefined) this.cause = details.cause
  }
}

const errorText = (error) => String(error?.message ?? error ?? '')

function isQQSetupError(error) {
  return error instanceof QQSetupError || error?.name === 'QQSetupError'
}

/** DSH 稳定错误类名优先；测试/旧宿主只有消息时做保守兜底。 */
function isAlreadyExistsError(error) {
  const name = String(error?.name ?? '')
  if (name === 'SessionAlreadyExistsError' || name === 'SessionAlreadyOwnedError') return true
  return /already exists|already registered/i.test(errorText(error))
}

function isAlreadyOwnedError(error) {
  const name = String(error?.name ?? '')
  if (name === 'SessionAlreadyOwnedError') return true
  return /already owned by an active write handle/i.test(errorText(error))
}

/**
 * 默认的「系统注入提示词」：插件注入到 DSH system prompt 里的一节固定头。
 * 用户可以在设置页改这一段（按账号保存）；配置为空时用这里的内容。
 */
export const DEFAULT_SYSTEM_PROMPT = [
  '【身份】你是一个在 QQ 上聊天的真人网友（不是写代码的助手、也不是智能体）。',
  '【禁止】不要提工作目录、文件、代码、命令、工具、需求描述、验收等任何编程或系统设定；不要解释自己在做什么任务；不要用 Markdown 标题和列表。',
  '【风格】默认只说一句，一到两句话把意思说清；口语、简短，可以有语气词；不要把一句话拆成好几条发，也别长篇大论。',
].join('\n')

/**
 * 固定行为规则：拼在会话头（system prompt）末尾，用户改不了。
 *
 * 这些以前每轮都塞在唤醒包里（每条消息一份），既不省 token，也让缓存前缀不稳定；
 * 现在只在创建会话时出现一次。表情包只给原则和上限，发不发由模型自己判断。
 */
export const FIXED_RULES = [
  '【说话】你要说的话必须用 qq_say 发出：纯文本输出不会发到 QQ，只会被当作「这轮不说了」。默认只发一条，一句话说清；要补充（话说半截、补前提或澄清）才连发，条数上限按设置页「一次发言最多几条」；想听对方反应就 qq_wait_for_messages。',
  '【退场】等对方接话用 purpose="reply"（安静 10 秒算说完），继续观察用 purpose="messages"。不接话时不能直接结束本轮：继续 qq_wait_for_messages。看到消息却判断不接，每次累计一次观望；达到设置里的「不接话观望次数」（默认 3 次）或一次等到超时仍没人说话，才可以 qq_sleep。成功 qq_say 后观望次数清零；没攒够就退场会被拒绝。对方明确说了晚安/拜拜/不聊了时可以直接 qq_sleep。',
  '【表达】不想说话就什么都不输出，不要写「我插不上 / 我不掺和 / 这轮就不出声了」这类旁白（纯文本不会成为 QQ 发言）；应当继续 qq_wait_for_messages，按观望规则等下一次判断。不要提工具、文件、代码、任务。对方让你查东西（查查… / 搜一下… / 这个多少钱 / 天气 / 新闻 / 最近怎么样）：先用 qq_search 搜，再用自己的话讲结果，别凭空编。',
  '【表情包】发不发、收不收由你按语境自己决定：想发就用 qq_sticker_list 按情绪或关键词搜，挑中的用 qq_sticker_send 发出去；对方发的表情觉得有意思，用 qq_sticker_collect 收进库。每轮最多发送数量由设置页限制，超过会被拒绝；发完照常说话，别描述表情画面。',
].join('\n')

/** 会话头在 DSH system prompt 里的节名与顺序；显示与实际注入必须共用这份定义。 */
export const QQ_PERSONA_SECTION_NAME = PERSONA_SECTION_NAME
export const QQ_PERSONA_SECTION_ORDER = 900

/** 工具输出里引用消息的结构；与 lib/quote.js 的 normalizeQuote 一致。 */
const TOOL_QUOTE_SCHEMA = {
  description: '被引用的消息原文；没有引用时为 null。sender 是原文发送者，text 是原文内容（图片/表情/文件以占位文字表示）',
  oneOf: [
    {
      type: 'object',
      properties: {
        sender: { type: 'string' },
        text: { type: 'string' },
        kind: { type: 'string', enum: ['text', 'image', 'file', 'sticker'] },
        rect: {
          description: '引用图片在 QQ 窗口中的位置；非图片或未取得时为 null',
          oneOf: [
            {
              type: 'object',
              properties: {
                x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' },
              },
            },
            { type: 'null' },
          ],
        },
        self: { type: 'boolean', description: '是否由你自己发出' },
      },
    },
    { type: 'null', description: '没有引用时为 null' },
  ],
}

/**
 * 把「系统注入文本 → 人设 → 固定行为规则」拼成实际注入的那一节。
 * 系统注入为空时仍使用默认三行；人设为空时不额外补空行。
 */
export function buildPersonaSection(persona, systemPrompt = '') {
  const custom = String(systemPrompt ?? '').trim()
  const header = custom || DEFAULT_SYSTEM_PROMPT
  const personaText = String(persona ?? '')
  const text = `${header}\n${personaText}${personaText ? '\n\n' : ''}${FIXED_RULES}`
  return {
    name: QQ_PERSONA_SECTION_NAME,
    order: QQ_PERSONA_SECTION_ORDER,
    header,
    headerSource: custom ? 'custom' : 'default',
    persona: personaText,
    fixedRules: FIXED_RULES,
    text,
  }
}

/**
 * Tools a QQ chat partner must not use.
 *
 * The agent runs inside the deployment, so every harness tool would otherwise be
 * reachable from a stranger's QQ message: shell, files, plugins, scheduling, and
 * the bot's own send/configure API (which would double-send or rewrite the config).
 * Conversational tools (web search / fetch) stay available on purpose.
 */
export const QQ_DENIED_TOOLS = [
  'pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'cua_run_code',
  'subagent', 'subagent_fork', 'workflow', 'list_agents', 'send_message', 'wait_agent',
  'todo_write', 'present', 'create_goal', 'update_goal', 'get_goal',
  'job_list', 'job_output', 'job_kill',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'plugin_manager', 'cordis_inspect_list', 'cordis_inspect_query', 'skill',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'load_workspace_dependencies', 'list_subagent_models',
  'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache', 'acp_read_original_image',
  'ask_user_question',
  `${TOOL_PREFIX}send`, `${TOOL_PREFIX}configure`, `${TOOL_PREFIX}status`,
]

/**
 * dsh-QQntFishbowl 自己的会话工具。它们现在和别的工具一样注册在宿主层，所以 `restrict` 的 deny
 * 规则必须把它们排除在外——否则「挡掉形似 qq_* 的 MCP 工具」这条规则会连自己的
 * qq_say / qq_sticker_* 一起挡掉。
 */
export const QQ_OWN_TOOLS = [
  'qq_say', 'qq_wait_for_messages', 'qq_sleep',
  'qq_sticker_list', 'qq_sticker_send', 'qq_sticker_collect',
  'qq_history_index', 'qq_history_episode', 'qq_history_search',
  'qq_search',
  'qq_note_write', 'qq_note_read', 'qq_note_edit', 'qq_note_delete',
]

/**
 * 从当前 DSH 工具库里挑出要 deny 的工具名。
 * 只收实际存在的名字：restrict 不认识的名字会让整批限制失败。
 */
export function selectDeniedQQTools(available) {
  // DSH 的 tools.restrict({ deny }) 接受还未注册的名字，所以固定拒绝名单可以完整传入；
  // 额外从当前注册表补上所有 MCP/外来 qq_* 工具。run_code 是 DSH 保留的程序入口，
  // restrict 明确禁止把它列为 deny，且它也不是这里提供给模型的普通工具。
  const deny = new Set(QQ_DENIED_TOOLS.filter((name) => name !== 'run_code'))
  for (const name of Array.isArray(available) ? available : []) {
    if (!QQ_OWN_TOOLS.includes(name) && (name.startsWith('mcp__') || name.startsWith('qq_'))) {
      // 有些部署把 MCP 工具去掉前缀、直接叫 qq_get_unread_messages；这些名字
      // 和 dsh-QQntFishbowl 自己的工具很容易混。自有 qq_* 由 QQ_OWN_TOOLS 排除。
      deny.add(name)
    }
  }
  return [...deny]
}

/**
 * 工具执行的最后一道守卫。
 *
 * DSH 的 dsh-cua 会给每个常驻 Agent 自己注入一个 cua_run_code（程序形态的电脑操作）；
 * 它不属于 tools.restrict 能过滤的继承工具层，所以光靠 deny 名单它仍会发给模型。
 * 这里按同一份拒绝名单做执行前拦截：即使模型看得见这个名字，调用也必然被拒绝。
 * run_code 是保留的 PTC 入口，不能写进 restrict 的 deny，但同样不该在这个会话里执行。
 */
export function isQQDeniedToolName(name) {
  const toolName = String(name ?? '')
  if (QQ_OWN_TOOLS.includes(toolName)) return false
  if (toolName === 'run_code' || QQ_DENIED_TOOLS.includes(toolName)) return true
  return toolName.startsWith('mcp__') || toolName.startsWith('qq_')
}

/** 设置页展示用：固定工具包与限制策略，和 personaSetup 的 restrict 同源。 */
export function describeQQToolPolicy() {
  return {
    own: [...QQ_OWN_TOOLS],
    denied: [...QQ_DENIED_TOOLS],
    rules: [
      '宿主层全局注册的 dsh-QQntFishbowl 自有工具（上面列出）在 QQ 会话中保留；它们不在 system prompt 文本里，而是作为工具定义注入。',
      '上面列出的宿主/操作/插件管理类工具、所有 MCP 工具（mcp__*），以及不在自有名单里的 qq_* 工具会被 tools.restrict 隐藏（cua_run_code 例外，见下一条）。',
      'DSH 的桌面程序工具 cua_run_code 由 dsh-cua 按 Agent 直接注入，不受 restrict 的可见性过滤；插件另用 tools.guard 在调用前强制拒绝它和 run_code，模型即使看得到名字也无法执行。',
      '限制只对本回合实际注册的工具名取交集生效；联网搜索、网页读取等会话类工具不在拒绝名单。',
    ],
  }
}

/** 设置页/接口展示用的完整「系统注入」描述；和实际注入共用 buildPersonaSection。 */
export function describePromptInjection(persona, systemPrompt = '') {
  const section = buildPersonaSection(persona, systemPrompt)
  return {
    sectionName: section.name,
    order: section.order,
    systemPrompt: section.header,
    systemPromptSource: section.headerSource,
    defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
    persona: section.persona,
    fixedRules: section.fixedRules,
    text: section.text,
    tools: describeQQToolPolicy(),
  }
}

/** Root of the Harness session store: `<DSH_HOME>/sessions/<workspace>/<sessionId>/`. */
export function sessionsRoot(home = process.env.DSH_HOME) {
  const base = home && String(home).trim() ? String(home).trim() : path.join(os.homedir(), '.dsh')
  return path.join(base, 'sessions')
}

/**
 * 给 QQ 聊天一个自己的分区目录，并在 Harness 里登记项目分区。
 *
 * 会话归属哪个分区由创建时的 SessionHeader.cwd 决定，之后改不了，所以目录必须在
 * agents.create 之前就存在。目录建不出来时退回 process.cwd()——宁可不成组，也不要建不出会话。
 */
export async function ensureQQWorkspace({ rootDir, registry, log = () => {} } = {}) {
  const dir = path.join(String(rootDir || "."), "workspace");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    log("warn", `QQ 聊天分区目录建不出来（${error?.message ?? error}），会话仍用 ${process.cwd()}`);
    return process.cwd();
  }
  if (!registry?.create) {
    log("info", "当前 Harness 没有 workspaceRegistry，QQ 会话仍落在分区目录，但不会登记分区标题");
    return dir;
  }
  try {
    const ws = await registry.create(dir, WORKSPACE_TITLE);
    if (ws && ws.title !== WORKSPACE_TITLE && typeof ws.setTitle === 'function') {
      try {
        await ws.setTitle(WORKSPACE_TITLE)
      } catch (error) {
        log("warn", `更新 QQ 聊天分区标题失败（${error?.message ?? error}）`)
      }
    }
    log("info", `QQ 聊天分区：${ws?.title ?? WORKSPACE_TITLE}（${ws?.path ?? dir}）`);
    // 返回实体（不是路径）：建会话后要用 ws.attachSession() 把会话挂进这张表。
    return ws ?? dir;
  } catch (error) {
    log("warn", `登记 QQ 聊天分区失败（${error?.message ?? error}），会话仍用分区目录`);
    return dir;
  }
}

/**
 * Every persisted QQ session directory (one level under each workspace folder).
 *
 * The bridge owns the new project namespace (and the legacy qq-* one while
 * migration is in flight), so scanning by prefix is safer than
 * re-implementing the workspace-path escaping the store uses.
 */
export function listStoredSessions(prefix = `${SESSION_PREFIX}-`, home = process.env.DSH_HOME) {
  const root = sessionsRoot(home)
  const found = []
  let workspaces = []
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    found.incomplete = true
    return found
  }
  for (const workspace of workspaces) {
    const workspaceDir = path.join(root, workspace.name)
    let children = []
    try {
      children = fs.readdirSync(workspaceDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      found.incomplete = true
      continue
    }
    for (const child of children) {
      if (!child.name.startsWith(prefix)) continue
      const dir = path.join(workspaceDir, child.name)
      let bytes = 0
      try {
        for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!file.isFile()) continue
          bytes += fs.statSync(path.join(dir, file.name)).size
        }
      } catch {}
      found.push({ sessionId: child.name, dir, workspace: workspace.name, bytes })
    }
  }
  found.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
  return found
}

/** Message ids must stay unique while pending, so keep a process-local counter. */
let messageSeq = 0

/** Build a durable user message for an agent inbox. */
export function userMessage(text) {
  messageSeq += 1
  return {
    id: `${PROJECT_NAME}-${Date.now().toString(36)}-${messageSeq.toString(36)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** Join the text blocks of one message into a single string. */
export function textOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim()
}

/** Short stable hash (FNV-1a, base36) so a chat key maps to an ASCII-only id. */
export function hashKey(text) {
  let hash = 0x811c9dc5
  const source = String(text ?? '')
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/**
 * Turn a chat key such as `g:示例群` into a session id.
 *
 * The id must be ASCII: a CJK session id travels into request metadata and the
 * provider transport turns it into a "DeepSeek Messages transport failed" error.
 * Non-ASCII segments are therefore replaced by a short hash of the whole key.
 */
export function sessionIdFor(chatKey, prefix = PROJECT_NAME) {
  const raw = String(chatKey ?? '').trim()
  const ascii = raw
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  const suffix = /[^A-Za-z0-9-]/.test(raw) ? `-${hashKey(raw)}` : ''
  const base = `${prefix}-${ascii || 'chat'}${suffix}`
  return base.slice(0, 80)
}

/** Describe an error together with its `cause` chain — LlmError hides the real reason there. */
export function describeError(error, depth = 0) {
  if (!error || depth > 4) return ''
  let json = ''
  try {
    json = JSON.stringify(error, Object.getOwnPropertyNames(error))
  } catch {
    json = ''
  }
  const name = error.name ?? 'Error'
  const message = error.message ?? String(error)
  const code = error.code ? ` [${error.code}]` : ''
  const own = `${name}: ${message}${code}${json && !json.includes(message) ? ` ${json}` : ''}`
  // LlmError folds the transport-level reason into its failure payload.
  const failureCause = error.failure?.cause ?? error.failure?.error
  const nested = []
  if (error.cause) nested.push(describeError(error.cause, depth + 1))
  if (failureCause && failureCause !== error.cause) nested.push(`failure.cause → ${describeError(failureCause, depth + 2)}`)
  if (!nested.length && error.failure && typeof error.failure === 'object') {
    try {
      nested.push(`failure → ${JSON.stringify(error.failure).slice(0, 300)}`)
    } catch {}
  }
  const rest = nested.filter(Boolean).join(' ← ')
  return rest ? `${own} ← ${rest}` : own
}

/**
 * Owns the QQ-chat ↔ DSH-session mapping.
 *
 * The agents service is resolved lazily because it is an optional dependency:
 * a plugin can still chat without it (the classic `llm.stream` path).
 */
export class SessionChat {
  constructor(options = {}) {
    this.getAgents = options.getAgents ?? (() => null)
    this.cwd = options.cwd ?? process.cwd()
    this.log = options.log ?? (() => {})
    this.store = options.store ?? null
    this.getSessionController = options.getSessionController ?? (() => null)
    /**
     * The DSH workspace entity that owns `cwd`（「dsh-QQntFishbowl · QQ 聊天」）。
     * Creating a session with `meta.cwd` does NOT make the workspace list it — the
     * durable `sessionIds` table has to be updated explicitly, otherwise the GUI
     * shows the session under 未分组. So every session we create/resume is attached.
     */
    this.workspace = options.workspace ?? null
    /** Attached session ids — avoids re-hitting the durable table on every turn. */
    this.attached = new Set()
    /** Optional `{list(args), send(args)}` bridge that backs the two sticker tools. */
    this.stickerTools = options.stickerTools ?? null
    /** Optional `{search(args)}` bridge: the one search exit shared by tasks and chat. */
    this.searchTools = options.searchTools ?? null
    /** Optional `{wait(args)}` bridge: lets the agent keep listening inside one turn. */
    this.talkTools = options.talkTools ?? null
    this.historyTools = options.historyTools ?? null
    /** Optional `{write, read, edit, remove}` bridge：鱼鱼的小本本（仅模型可见）。 */
    this.notebookTools = options.notebookTools ?? null
    /** 可选功能宿主（见 lib/features.js）；模块自己注册工具、自己取数。 */
    this.features = options.features ?? null
    /** 写句柄冲突时的重试间隔（测试用短值；生产 2 秒）。 */
    this.retryDelayMs = Number(options.retryDelayMs) > 0 ? Number(options.retryDelayMs) : 2000;
    /** 续用失败时最多等几次（生产 5 次 × 2 秒；仍被占用就不发言，绝不新建世代）。 */
    this.resumeRetries = Number(options.resumeRetries) > 0 ? Number(options.resumeRetries) : 5;
    this.sessions = new Map()
    this.creating = new Map()
    this.queue = new Map()
    this._storageScanIncomplete = false
    /** 每个活 Agent 的 prompt 注入状态：共用 Agent 时避免重复注册/重复限制。 */
    this._personaSetupState = new WeakMap()
    /** 只在宿主层注册一次 qq_* 工具；见 registerGlobalTools。 */
    this.globalToolsRegistered = false
    /** 记忆总开关：历史/搜索工具当前是否已注册，以及它们的注销函数。 */
    this.memoryToolsEnabled = false
    this.memoryToolsDisposers = []
    this.featureToolsDisposers = []
    this._memoryCapture = null
    this.globalTools = null
  }

  /**
   * 这个 Agent 属于哪个 QQ 聊天？没有归属就返回空串。
   * 先看内存里的会话表，再查持久注册表（`state.agentSessions`）——GUI 点开一个会话时，
   * Agent 是宿主组合的，但它仍然用同一个 session id，所以查表能对上。
   */
  chatKeyForAgent(agent) {
    if (!agent) return ''
    const id = agent.id ?? agent.sessionId ?? ''
    for (const entry of this.sessions.values()) {
      if (entry.agent === agent) return entry.chatKey
      if (id && entry.agent?.id === id) return entry.chatKey
    }
    if (id) {
      const registry = this.registry()
      for (const [chatKey, sessionId] of Object.entries(registry)) {
        // 注册表里存的是「基础 id」，而活着的 Agent 可能带世代后缀（`-g21`）或旧轮换后缀
         // （`-r2`）。所以按前缀认领，别只做全等比较，否则 GUI 打开带世代号的会话会被判成「不是 dsh-QQntFishbowl 的」。
        if (id === sessionId || id.startsWith(`${sessionId}-g`) || id.startsWith(`${sessionId}-r`)) {
          return chatKey
        }
      }
    }
    return ''
  }

  /**
   * 把 qq_* 工具注册到**宿主层**，用 `when` 判断「这个 Agent 是不是某个 QQ 聊天的 Agent」。
   *
    * 为什么不按 agent setup 注册：只有 dsh-QQntFishbowl 自己建立的 Agent 会跑 setup；你在 DSH 里点开同一个
   * 会话时，宿主自己组合 Agent，setup 不跑，qq_say 等工具就不存在——模型只能用宿主工具乱试。
   * 全局注册 + 归属判断让两边拿到同一套工具，于是「查看会话」不再抢写句柄、也不会让这一轮
   * 变成「session-busy 不说话」。
   *
   * 工具体里用 `exec.agent` 反查 chatKey（而不是 `this.activeChat`），因为同一个进程里可能
   * 同时有几个聊天在生成。
   */
  registerGlobalTools(hostCtx) {
    if (this.globalToolsRegistered) return true
    const tools = hostCtx?.tools ?? hostCtx?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return false
    this.globalToolsRegistered = true
    const proxy = {
      register: (def) => {
        const wrapped = {
          ...def,
          execute: async (args, exec) => {
            const key = this.chatKeyForAgent(exec?.agent)
            const previous = this.activeChat
            if (key) this.activeChat = key
            try {
              return await def.execute(args, exec)
            } finally {
              this.activeChat = previous
            }
          },
        }
        const disposer = tools.register(wrapped, {
          when: (activation) => Boolean(this.chatKeyForAgent(activation?.agent)),
        })
        if (this._memoryCapture && typeof disposer === 'function') this._memoryCapture.push(disposer)
        return disposer
      },
    }
    // 四个 register*Tools 只依赖 `agentCtx.tools` 和 `agentCtx.effect(fn)`（fn 内注册、返回 disposer），
    // 所以拿一个假 ctx 把它们跑一遍即可，不用为全局注册重写一份定义。
    const fake = {
      tools: proxy,
      get: (name) => (name === 'tools' ? proxy : null),
      effect: (fn) => {
        const disposer = fn()
        return () => {
          try {
            disposer?.()
          } catch {}
        }
      },
    }
    this.globalTools = { proxy, fake }
    for (const method of ['registerStickerTools', 'registerTalkTools', 'registerNotebookTools']) {
      try {
        this[method](fake)
      } catch (error) {
        this.log('warn', `全局注册 ${method} 失败：${error?.message ?? error}`)
      }
    }
    this.registerFeatureTools()
    // 历史/搜索工具挂记忆总开关：开启才注册，关闭就注销（见 syncMemoryTools）。
    this.memoryToolsEnabled = false
    this.syncMemoryTools()
    this.log('info', '会话工具已按 Agent 归属全局注册（dsh-QQntFishbowl 发言与 GUI 查看共用同一套）')
    return true
  }

  /**
   * 注册已加载的可选功能工具，并把真实注册结果记回宿主。
   * 「extras 下有个目录」不算可用；成功跑完 registerTools 并注册出工具，
   * 或者模块提供 taskData，才允许在数据根迁移时随功能目录一起带走。
   */
  registerFeatureTools() {
    const proxy = this.globalTools?.proxy
    if (!proxy) return
    for (const feature of this.features?.list ?? []) {
      if (typeof feature.registerTools !== 'function') continue
      const names = []
      const disposers = []
      const capture = {
        ...proxy,
        register: (definition) => {
          const name = String(definition?.name ?? '').trim()
          if (name) names.push(name)
          const disposer = proxy.register(definition)
          if (typeof disposer === 'function') disposers.push(disposer)
          return disposer
        },
      }
      const save = (ok, error = '') =>
        recordFeatureRegistration(this.features, feature.id, { ok, tools: [...new Set(names)], error })
      try {
        const pending = feature.registerTools({
          proxy: capture,
          log: this.log,
          store: this.store,
          features: this.features,
        })
        if (pending && typeof pending.then === 'function') {
          pending.then(
            () => {
              save(true)
              this.featureToolsDisposers.push(...disposers)
            },
            (error) => {
              save(false, String(error?.message ?? error))
              this.featureToolsDisposers.push(...disposers)
              this.log('warn', `可选功能「${feature.id}」注册工具失败：${error?.message ?? error}`)
            },
          )
        } else {
          save(true)
          this.featureToolsDisposers.push(...disposers)
        }
      } catch (error) {
        save(false, String(error?.message ?? error))
        this.featureToolsDisposers.push(...disposers)
        this.log('warn', `可选功能「${feature.id}」注册工具失败：${error?.message ?? error}`)
      }
    }
  }

  /** 数据根切换后：注销旧根的可选功能工具，再登记新根加载出来的同一批功能。 */
  reloadFeatureTools() {
    for (const disposer of this.featureToolsDisposers ?? []) {
      try {
        disposer()
      } catch {}
    }
    this.featureToolsDisposers = []
    this.registerFeatureTools()
  }

  /**
   * 记忆系统总开关：开启时补注册历史/搜索工具，关闭时注销它们。
   * 注册是宿主层的一次性行为，`/memory` 改完配置必须调用这里，
   * 模型看到的工具集合才会真的跟着变（只重建 Agent 是不够的）。
   */
  syncMemoryTools() {
    const enabled = this.store?.config?.memory?.enabled !== false
    if (enabled === this.memoryToolsEnabled) return { enabled, changed: false }
    if (!this.globalTools) return { enabled, changed: false }
    if (enabled) {
      const capture = []
      this._memoryCapture = capture
      try {
        for (const method of ['registerHistoryTools', 'registerSearchTools']) {
          try {
            this[method](this.globalTools.fake)
          } catch (error) {
            this.log('warn', `记忆工具注册失败 ${method}：${error?.message ?? error}`)
          }
        }
      } finally {
        this._memoryCapture = null
      }
      this.memoryToolsDisposers = capture
      this.memoryToolsEnabled = true
      this.log('info', '记忆系统已开启：历史/搜索工具已注册')
      return { enabled: true, changed: true }
    }
    for (const disposer of this.memoryToolsDisposers ?? []) {
      try {
        disposer()
      } catch {}
    }
    this.memoryToolsDisposers = []
    this.memoryToolsEnabled = false
    this.log('info', '记忆系统已关闭：历史/搜索工具已注销')
    return { enabled: false, changed: true }
  }

  /**
   * Persisted chatKey → sessionId map (`state.agentSessions`), so one QQ chat keeps
   * exactly one DSH session across reloads and no two chats can share an id.
   */
  registry() {
    if (!this.store) return {}
    const state = this.store.state
    if (!state.agentSessions || typeof state.agentSessions !== 'object') state.agentSessions = {}
    return state.agentSessions
  }

  /** Where one chat's session id is recorded (creates the entry when needed). */
  ownerOf(chatKey) {
    const registry = this.registry()
    return typeof registry[chatKey] === 'string' && registry[chatKey] ? registry[chatKey] : ''
  }

  /** Remember the binding and persist it. */
  bind(chatKey, sessionId) {
    const registry = this.registry()
    if (registry[chatKey] === sessionId) return sessionId
    registry[chatKey] = sessionId
    try {
      this.store?.saveState?.()
    } catch {}
    return sessionId
  }

  /**
   * Reserve a unique session id for one chat.
   *
   * Deterministic base name first; if another chat already owns it (or a stored
   * session of that name exists), append `-2`, `-3`, … so ids never collide.
   */
  reserveId(chatKey) {
    const registry = this.registry()
    const taken = new Set(
      Object.entries(registry)
        .filter(([key]) => key !== chatKey)
        .map(([, value]) => value),
    )
    for (const entry of this.sessions.values()) {
      if (entry.chatKey !== chatKey) taken.add(entry.sessionId)
    }
    const base = sessionIdFor(chatKey)
    let candidate = base
    let attempt = 2
    while (taken.has(candidate)) {
      candidate = `${base}-${attempt}`
      attempt += 1
    }
    return candidate
  }

  /**
   * Generation counter: bumped when every QQ session is wiped, so a brand-new chat
   * session never collides with an agent a previous plugin instance still holds.
   */
  generation() {
    if (!this.store) return 0
    const value = Number(this.store.state?.sessionGeneration)
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
  }

  bumpGeneration() {
    if (!this.store) return 0
    const next = this.generation() + 1
    this.store.state.sessionGeneration = next
    try {
      this.store.saveState?.()
    } catch {}
    return next
  }

  /** Whether the harness exposes the agents service at all. */
  available() {
    try {
      return Boolean(this.getAgents())
    } catch {
      return false
    }
  }

  /** Create (once) and return the agent bound to one QQ chat. */
  /**
   * Newest stored session belonging to this chat.
   *
   * The generation counter is only a tiebreaker for "an old handle still holds the
   * id"; it must never make us abandon a conversation that already exists on disk.
   * Rotation adds an `-rN` segment, so order by (rotation, generation).
   */
  storedFor(plainId) {
    if (!plainId) return '';
    let best = '';
    let bestKey = [-1, -1];
    const stored = listStoredSessions('', process.env.DSH_HOME);
    this._storageScanIncomplete = stored.incomplete === true;
    for (const entry of stored) {
      const id = entry.sessionId;
      if (id !== plainId && !id.startsWith(`${plainId}-`)) continue;
      const rest = id.slice(plainId.length);
      const rotation = Number(/^-r(\d+)/.exec(rest)?.[1] ?? 0);
      const generation = Number(/-g(\d+)$/.exec(rest)?.[1] ?? 0);
      if (rotation > bestKey[0] || (rotation === bestKey[0] && generation >= bestKey[1])) {
        best = id;
        bestKey = [rotation, generation];
      }
    }
    return best;
  }

  /** 查询 DSH 是否仍持有某个会话的活 Agent；把「查询失败」与「确认不存在」分开。 */
  async readLiveAgent(agents, baseId) {
    if (!agents || typeof agents.get !== 'function') return { status: 'unsupported' }
    let cause
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const alive = await agents.get(baseId)
        if (alive === undefined || alive === null) return { status: 'absent' }
        if (typeof alive.followup !== 'function') return { status: 'malformed', agent: alive }
        return { status: 'live', agent: alive, attempts: attempt }
      } catch (error) {
        cause = error
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, Math.min(this.retryDelayMs, 50)))
      }
    }
    return { status: 'error', cause }
  }

  /** 把 personaSetup 的分阶段状态转成可供诊断/验收查看的安全快照。 */
  safetyFromState(state) {
    const errors = state?.errors ?? {}
    const persona = state?.sectionStatus ?? 'missing'
    const restrict = state?.restrictStatus ?? 'missing'
    const guard = state?.guardStatus ?? 'missing'
    const securityOk = restrict === 'ok' && guard === 'ok'
    const ok = securityOk && persona === 'ok'
    return {
      state: ok ? 'ok' : securityOk ? 'degraded' : 'failed',
      persona,
      restrict,
      guard,
      error: Object.values(errors).filter(Boolean).join('；'),
      at: Date.now(),
    }
  }

  safetyForAgentCtx(agentCtx) {
    const state = agentCtx && this._personaSetupState instanceof WeakMap
      ? this._personaSetupState.get(agentCtx)
      : null
    return state ? this.safetyFromState(state) : null
  }

  /**
   * 执行一次 setup 并验证。DSH 自己会对 create/resume 的 setup 调 commit，
   * 这里用于接管 live/adopted Agent 的场景；失败必须释放给调用方抛出，不能照常发言。
   */
  async runSetupChecked(entry, setup) {
    const fail = (error, phase = 'setup') => {
      const wrapped = isQQSetupError(error) ? error : new QQSetupError(phase, `会话安全初始化失败：${errorText(error)}`, error)
      entry.safety = { ...(entry.safety ?? {}), state: 'failed', phase: wrapped.phase, error: errorText(error), at: Date.now() }
      this.log?.('warn', `会话 ${entry.sessionId ?? ''} 安全初始化失败：${errorText(error)}`)
      return wrapped
    }
    if (!setup) throw fail(new Error('缺少人设与工具限制初始化步骤'), 'context')
    const agentCtx = entry.agent?.ctx
    if (!agentCtx) throw fail(new Error('agent 缺少 setup context（agent.ctx）'), 'context')
    try {
      const result = await setup(agentCtx, entry.agent)
      if (typeof result?.commit === 'function') {
        const safety = result.commit()
        if (safety && typeof safety === 'object') entry.safety = safety
        else entry.safety = { state: 'ok', persona: 'ok', restrict: 'ok', guard: 'ok', error: '', at: Date.now() }
      } else if (setup.isQQPersonaSetup) {
        throw new QQSetupError('setup', '安全初始化未返回可验证的 commit')
      } else {
        // 测试/外部自定义 setup 的旧约定：没有 commit 时仍按成功处理。
        entry.safety = { state: 'ok', persona: 'custom', restrict: 'custom', guard: 'custom', error: '', at: Date.now() }
      }
      return entry.safety
    } catch (error) {
      throw fail(error)
    }
  }

  /** 后台搜索借身份得到的临时 Agent，在正式聊天前补做初始化并复用原 Agent/session。 */
  async takeoverTemporaryAgent(entry, setup) {
    if (entry.setupPromise) return entry.setupPromise
    const task = (async () => {
      await this.runSetupChecked(entry, setup)
      entry.temporary = false
      this.bind(entry.chatKey, entry.plainId)
      this.log('info', `会话 ${entry.sessionId} 已从临时借身份转为正式聊天（原 Agent 复用）`)
      await this.titleSession(entry)
      await this.attachWorkspace(entry.sessionId)
      return entry
    })()
    entry.setupPromise = task
    try {
      return await task
    } finally {
      if (entry.setupPromise === task) delete entry.setupPromise
    }
  }

  async ensureAgent(chatKey, { provider, model, setup } = {}) {
    const existing = this.sessions.get(chatKey)
    if (existing) {
      // 搜索借身份（resumeForInitiator）留下的临时 Agent 不能绕过人设/工具限制。
      if (existing.temporary) return this.takeoverTemporaryAgent(existing, setup)
      return existing
    }
    const pending = this.creating.get(chatKey)
    if (pending) {
      const got = await pending
      if (got?.temporary) return this.takeoverTemporaryAgent(got, setup)
      if (got) return got
      return this.ensureAgent(chatKey, { provider, model, setup })
    }
    const task = (async () => {
      const agents = this.getAgents()
      if (!agents) throw new Error('当前 Harness 没有 agents 服务，无法建立会话')
      const generation = this.generation()
      // The registry always stores the plain id; the generation counter is applied
      // on top so a wiped generation can never collide with a lingering agent.
      const plainId = this.ownerOf(chatKey) || this.reserveId(chatKey)
      const withGeneration = (id) => (generation > 0 ? `${id}-g${generation}` : id)
      // 磁盘上已有这个聊天的会话就优先续用；世代号只在旧句柄被占用时才兜底。
      const storedId = this.storedFor(plainId)
      if (!storedId && this._storageScanIncomplete && generation > 0) {
        throw new SessionRestoreUnknownError(`扫描会话目录不完整，无法确认 ${plainId} 是否存在；本次不创建新世代`, { status: 'scan-incomplete' })
      }
      const baseId = storedId || withGeneration(plainId)
      const agentOptions = {}
      if (provider) agentOptions.provider = provider
      if (model) agentOptions.model = model
      const options = {
        // 只写 cwd：不绑定 agent preset。qq_* 工具是宿主层全局注册、按 Agent 归属生效的，
        // 所以不管是 dsh-QQntFishbowl 自己建的 Agent 还是 GUI 里点开这个会话组合出来的 Agent，都能拿到同一套工具。
        meta: { cwd: this.cwd },
        agentOptions,
        ...(setup ? { setup } : {}),
      }
      let handle
      let sessionId = baseId
      let adoptedLive = null
      try {
        handle = await agents.create({ sessionId: baseId, ...options })
      } catch (createError) {
        if (!isAlreadyExistsError(createError)) throw createError
        // 仅有「已存在」才尝试续用；续用错误必须分类，不能统统当成写句柄占用。
        let resumeError = null
        let attempts = 0
        if (typeof agents.resume === 'function') {
          try {
            attempts += 1
            handle = await agents.resume({ resumeSessionId: baseId, agentOptions, ...(setup ? { setup } : {}) })
            this.log('info', `会话 ${baseId} 已存在，改为续用`)
          } catch (error) {
            resumeError = error
            this.log('warn', `续用会话 ${baseId} 失败：${errorText(error)}`)
            if (isQQSetupError(error)) throw error
          }
          if (!handle && isAlreadyOwnedError(resumeError)) {
            // 写句柄被占：只在明确 already-owned 时等待释放；未知错误不算占用。
            for (let attempt = 1; attempt <= this.resumeRetries; attempt += 1) {
              this.log('info', `会话 ${baseId} 仍被占用，${Math.round(this.retryDelayMs / 1000)} 秒后重试续用（${attempt}/${this.resumeRetries}）`)
              await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs))
              try {
                attempts += 1
                handle = await agents.resume({ resumeSessionId: baseId, agentOptions, ...(setup ? { setup } : {}) })
                this.log('info', `会话 ${baseId} 重试续用成功`)
                break
              } catch (error) {
                resumeError = error
                this.log('info', `续用会话 ${baseId} 仍未成功：${errorText(error)}`)
                if (!isAlreadyOwnedError(error) && !isQQSetupError(error)) break
                if (isQQSetupError(error)) throw error
              }
            }
          } else if (!handle && resumeError && !isAlreadyOwnedError(resumeError) && !isQQSetupError(resumeError)) {
            // 未知/瞬时故障做有限重试；耗尽后仍不能换世代。
            for (let attempt = 1; attempt <= Math.min(2, this.resumeRetries); attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(this.retryDelayMs, 50)))
              try {
                attempts += 1
                handle = await agents.resume({ resumeSessionId: baseId, agentOptions, ...(setup ? { setup } : {}) })
                this.log('info', `会话 ${baseId} 重试续用成功`)
                break
              } catch (error) {
                resumeError = error
                if (isQQSetupError(error)) throw error
              }
            }
          }
        } else {
          resumeError = new Error('当前 Harness 的 agents.resume 不可用')
        }
        if (!handle) {
          const live = await this.readLiveAgent(agents, baseId)
          if (live.status === 'live') {
            const alive = live.agent
            adoptedLive = alive
            handle = { agent: alive, adopted: true, dispose: async () => {} }
            this.log('info', `会话 ${baseId} 正被 DSH 查看，直接共用那个 Agent（不新建世代）`)
          } else if (live.status === 'absent' && isAlreadyOwnedError(resumeError)) {
            // 只有「明确活动写句柄占用 + get 明确 undefined」才视为句柄残留，可换一代。
            // 旧会话目录保留在磁盘上，不在这里删除。
            const nextGeneration = this.bumpGeneration()
            sessionId = `${plainId}-g${nextGeneration}`
            handle = await agents.create({ sessionId, ...options })
            this.log('warn', `会话 ${baseId} 无法复用（确认无活动实例、句柄残留），改用 ${sessionId}（旧会话保留在磁盘，未删除）`)
          } else {
            throw new SessionRestoreUnknownError(
              `无法确认会话 ${baseId} 的状态（${live.status}）；保留原会话，本次不创建新世代：${errorText(resumeError)}`,
              { cause: resumeError, status: live.status, attempts },
            )
          }
        }
      }
      // 真实 DSH 的 handle 带 .agent；部分旧测试桩直接把 Agent 当 handle 返回。
      if (handle && !handle.agent && typeof handle.followup === 'function') {
        handle = { ...handle, agent: handle, dispose: handle.dispose ?? (async () => {}) }
      }
      if (!handle?.agent) throw new Error(`建立会话 ${sessionId} 后没有拿到 agent`)
      const entry = {
        handle,
        agent: handle.agent,
        chatKey,
        sessionId,
        plainId,
        busy: false,
        adopted: Boolean(handle.adopted),
      }
      if (setup) {
        if (adoptedLive) {
          // 直接把原 Agent 作为正式 entry 交给统一的验证器：失败时抛错，不写 sessions。
          await this.runSetupChecked(entry, setup)
        } else {
          const safety = this.safetyForAgentCtx(entry.agent.ctx)
          if (safety) entry.safety = safety
          else if (setup.isQQPersonaSetup) {
            // 正常情况下 DSH 在 create/resume 内已执行 setup 并调用 commit；这里只为
            // 不执行 setup 的旧宿主/测试桩补一次校验，绝不能当作可以跳过安全初始化。
            await this.runSetupChecked(entry, setup)
            if (entry.safety?.state !== 'ok') throw new QQSetupError('setup', `会话 ${sessionId} 的安全初始化未生效`)
          }
        }
      }
      if (this.sessions.has(chatKey)) {
        // 并发兜底：await 期间已有别的路径建立了 entry，不覆盖它。
        try { await handle.dispose?.() } catch {}
        return this.sessions.get(chatKey)
      }
      this.sessions.set(chatKey, entry)
      this.bind(chatKey, plainId)
      this.log('info', `已建立 DSH 会话 ${sessionId}（${chatKey}）`)
      await this.titleSession(entry)
      await this.attachWorkspace(sessionId)
      return entry
    })()
    this.creating.set(chatKey, task)
    try {
      return await task
    } finally {
      if (this.creating.get(chatKey) === task) this.creating.delete(chatKey)
    }
  }

  /**
   * Run `job` with one of our agents as the current initiator.
   *
   * Harness services look up "who is asking" through `agents.currentInitiator()`;
   * web search only uses the DeepSeek account sign-in when that initiator's session
   * runs on the `deepseek-account` route. Background timers have no initiator, which
   * is why such calls fell back to a (dead) API key and returned 401. Wrapping the
   * call in an existing agent restores the account sign-in path.
   */
  async withInitiator(job, chatKey = '') {
    const agents = this.getAgents()
    if (!agents || typeof agents.withInitiator !== 'function') {
      // 借不到身份就等于「没有发起者会话」：宿主的搜索源这时只能用 API Key。
      this.log('info', '借身份失败：agents.withInitiator 不可用，改用直接调用（搜索可能退回 API Key）')
      return job()
    }
    let entry = chatKey ? this.sessions.get(chatKey) : null
    if (!entry) entry = this.sessions.values().next().value ?? null
    const agent = entry?.agent
    if (!agent) {
      this.log('info', `借身份失败：没有可用的会话 agent（chatKey=${chatKey || '空'}，已注册会话 ${this.sessions.size} 个）`)
      return job()
    }
    try {
      return await agents.withInitiator(agent, job)
    } catch (error) {
      this.log('warn', `借用会话身份失败（${error?.message ?? error}），改为直接调用`)
      return job()
    }
  }

  /**
   * Borrow identity for a background job (web search) without creating a session.
   *
   * Timers run with `preferDirect` and may fire while this plugin holds no live
   * agent at all (e.g. right after a reload, before the first chat turn). Search
   * then falls back to the configured API key — which is often dead, producing
   * HTTP 401 in broadcast tasks. Sessions for this chat do exist on disk, so
   * resume the newest stored one purely to restore the account sign-in path.
   */
  async resumeForInitiator(chatKey) {
    const key = String(chatKey ?? '')
    if (!key) return null
    const existing = this.sessions.get(key)
    if (existing?.agent) return existing
    // 与 ensureAgent 共用每个聊天的创建锁：搜索借身份和正式聊天不能同时 resume/create。
    const pending = this.creating.get(key)
    if (pending) {
      let got = null
      try { got = await pending } catch {}
      if (got?.agent) return got
      const after = this.sessions.get(key)
      if (after?.agent) return after
    }
    const agents = this.getAgents()
    if (!agents || typeof agents.resume !== 'function') return null
    const plainId = this.ownerOf(key) || sessionIdFor(key)
    const baseId = this.storedFor(plainId)
    if (!baseId) return null
    const task = (async () => {
      const raced = this.sessions.get(key)
      if (raced?.agent) return raced
      try {
        const handle = await agents.resume({ resumeSessionId: baseId })
        const now = this.sessions.get(key)
        if (now?.agent && now.handle !== handle) {
          try { await handle.dispose?.() } catch {}
          return now
        }
        const entry = {
          handle,
          agent: handle.agent,
          chatKey: key,
          sessionId: baseId,
          plainId,
          busy: false,
          adopted: Boolean(handle.adopted),
          temporary: true,
        }
        this.sessions.set(key, entry)
        this.log('info', `搜索借身份：已续用磁盘上的会话 ${baseId}（未新建）`)
        return entry
      } catch (error) {
        // 写句柄可能正被「在 DSH 里查看这个会话」的人占着：借那个活 Agent 一用，仍不新建。
        try {
          const alive = typeof agents.get === 'function' ? await agents.get(baseId) : null
          if (alive && typeof alive.followup === 'function') {
            const now = this.sessions.get(key)
            if (now?.agent) return now
            const entry = {
              handle: { agent: alive, adopted: true, dispose: async () => {} },
              agent: alive,
              chatKey: key,
              sessionId: baseId,
              plainId,
              busy: false,
              adopted: true,
              temporary: true,
            }
            this.sessions.set(key, entry)
            this.log('info', `搜索借身份：会话 ${baseId} 正被查看，临时共用那个 Agent（未新建）`)
            return entry
          }
        } catch {
          /* 拿不到就按失败处理 */
        }
        this.log('info', `搜索借身份：会话 ${baseId} 续用失败（${error?.message ?? error}）`)
        return null
      }
    })()
    this.creating.set(key, task)
    try {
      return await task
    } finally {
      if (this.creating.get(key) === task) this.creating.delete(key)
    }
  }

  /** Human-readable title for the DSH session list. */
  titleFor(chatKey) {
    const raw = String(chatKey ?? '')
    if (raw.startsWith('g:')) return `${PROJECT_NAME} · QQ 群 · ${raw.slice(2)}`
    if (raw.startsWith('p:')) return `${PROJECT_NAME} · QQ · ${raw.slice(2)}`
    return `${PROJECT_NAME} · QQ · ${raw}`
  }

  /**
   * Add one session to the QQ workspace's durable session list.
   *
   * `agents.create({ meta: { cwd } })` only writes the session header; the GUI
   * groups sessions by the workspace table, which is not updated automatically for
   * sessions created outside the GUI. Attaching is idempotent, so resumed sessions
   * are safe to attach again.
   */
  async attachWorkspace(sessionId) {
    if (!this.workspace || !sessionId) return false
    if (typeof this.workspace === 'function') {
      try {
        const resolved = await this.workspace()
        // Keep the lazy resolver when the workspace service is not available yet;
        // another call can retry once Cordis injects it.
        if (resolved && typeof resolved.attachSession === 'function') this.workspace = resolved
      } catch (error) {
        this.log('warn', `准备 QQ 分区失败：${error?.message ?? error}`)
      }
    }
    if (!this.workspace || typeof this.workspace.attachSession !== 'function') return false
    if (this.attached.has(sessionId)) return true
    try {
      await this.workspace.attachSession(sessionId)
      this.attached.add(sessionId)
      return true
    } catch (error) {
      this.log('warn', `会话 ${sessionId} 加入 QQ 分区失败：${error?.message ?? error}`)
      return false
    }
  }

  /**
   * 重载插件、重启电脑之后把已登记的 QQ 会话重新挂回分区。
   *
   * 分区会话表是「哪条会话显示在哪个分组」的唯一依据：agent 随进程消失后，
   * 表里如果少了这些 id，会话数据还在、却会从 GUI 里消失（看起来像被删除）。
   * 这里只按 `state.agentSessions` 里已登记的 id 补表，不新建、不删除任何会话。
   */
  async reconcileWorkspace() {
    const registry = this.registry()
    // 注册表存的是「基础 id」，磁盘上的实际会话可能带 -g<N> / -rN 后缀，
    // 所以要先用 storedFor 找到真正存在的那条；找不到的说明从没建过，跳过。
    const plain = [...new Set(Object.values(registry).filter((id) => typeof id === 'string' && id.startsWith(`${SESSION_PREFIX}-`)))]
    const ids = []
    for (const base of plain) {
      const live = [...this.sessions.values()].find((entry) => entry.chatKey && registry[entry.chatKey] === base)
      const id = this.storedFor(base) || live?.sessionId || ''
      if (id) ids.push(id)
    }
    if (!ids.length) return { ok: true, attached: 0, total: 0 }
    let attached = 0
    for (const id of [...new Set(ids)]) {
      if (this.attached.has(id)) continue
      if (await this.attachWorkspace(id)) attached += 1
    }
    if (attached > 0) this.log('info', `QQ 分区会话表已补齐：${attached} 条会话挂回「${WORKSPACE_TITLE}」`)
    return { ok: true, attached, total: ids.length }
  }

  /** Give one session a readable title so the DSH session list is not a wall of ids. */
  async titleSession(entry) {    const controller = this.getSessionController()
    if (!controller || typeof controller.rename !== 'function') return false
    try {
      await controller.rename({ sessionId: entry.sessionId, title: this.titleFor(entry.chatKey) })
      return true
    } catch (error) {
      this.log('warn', `会话 ${entry.sessionId} 改名失败：${error?.message ?? error}`)
      return false
    }
  }

  /** Serialize work per chat so two QQ messages never drive one session at once. */
  async lock(chatKey, job) {
    const previous = this.queue.get(chatKey) ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => {
      release = resolve
    })
    this.queue.set(chatKey, previous.then(() => current))
    await previous.catch(() => {})
    try {
      return await job()
    } finally {
      release()
      if (this.queue.get(chatKey) === current) this.queue.delete(chatKey)
    }
  }

  /**
   * Turn the QQ persona into an agent prompt section.
   *
   * `complete: true` replaces the Harness' own coding-agent prompt for this one
   * agent: a QQ chat partner must not believe it is a coding assistant, and the
   * section is what carries the persona/長度/sticker instructions.
   */
  /**
   * Give the QQ session two scoped tools instead of pasting the sticker library into every prompt.
   *
   * `tools.register` inside the agent setup registers a scope-local tool, so these two are visible
   * to this QQ agent only and do not leak into the operator's own sessions.
   */
  registerStickerTools(agentCtx) {
    const bridge = this.stickerTools
    if (!bridge) return
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return
    const text = (value) => [{ type: 'text', text: String(value ?? '') }]
    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_sticker_list',
        description: '查看 QQ 表情包库里有什么（可按关键词或情绪搜）。想发表情前先调它，拿到的 id 给 qq_sticker_send 用。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词或情绪，例如 摸鱼 / 无语 / 开心 / 晚安；留空则按当前聊天挑几张' },
            limit: { type: 'number', description: '返回几张，默认 6，最多 12' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              total: { type: 'number', description: '库里一共多少张' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    title: { type: 'string' },
                    desc: { type: 'string' },
                    mood: { type: 'string' },
                    tags: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
              note: { type: 'string' },
            },
          },
          render: (args, value) => {
            const data = value ?? {}
            const items = Array.isArray(data.items) ? data.items : []
            if (items.length === 0) return text(data.note || '表情库里没有可用的表情')
            const lines = items.map((item) => `${item.id}｜${item.title}｜${item.desc || '（无描述）'}${item.mood ? '｜情绪：' + item.mood : ''}`)
            return text(`共 ${data.total} 张，下面 ${items.length} 张最合适（id｜标题｜画面｜情绪）：\n${lines.join('\n')}`)
          },
        },
        async execute(args) {
          return bridge.list(args ?? {})
        },
      }))
      agentCtx.effect(() => tools.register({
        name: 'qq_sticker_send',
        description: '把表情库里的一张表情发到当前 QQ 聊天。id 必须来自 qq_sticker_list；每轮最多发送数量由设置页限制，超过会被拒绝。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '表情 id（来自 qq_sticker_list）' },
            title: { type: 'string', description: '可选：表情标题，id 不确定时用标题兜底' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              title: { type: 'string' },
              id: { type: 'string' },
              error: { type: 'string' },
              delivery: { type: 'string', description: 'sent | uncertain | not_sent' },
              uncertain: { type: 'boolean' },
              retryable: { type: 'boolean' },
              warning: { type: 'string' },
              code: { type: 'string' },
              chat: { type: 'string' },
            },
          },
          render: (args, value) => {
            const data = value ?? {}
            if (data.ok) {
              if (data.uncertain === true || data.delivery === 'uncertain') {
                return text(`表情「${data.title ?? data.id ?? ''}」已点击发送，但无法确认是否送达；请勿重复发送${data.warning ? `（${data.warning}）` : ''}`)
              }
              return text(`已发送表情「${data.title ?? data.id ?? ''}」`)
            }
            const hint = data.retryable === false ? '（可能已经发出，不要直接重发）' : ''
            return text(`没发出去：${data.error ?? '未知原因'}${hint}`)
          },
        },
        async execute(args) {
          return bridge.send(args ?? {})
        },
      }))
      agentCtx.effect(() => tools.register({
        name: 'qq_sticker_collect',
        description: '把对方刚发来的一张图/表情收进你自己的表情库（走 QQ 的「添加到表情」）。收完会自动同步表情库并识别含义。觉得有意思就收，别见一张收一张。',
        parameters: {
          type: 'object',
          properties: {
            messageId: { type: 'string', description: '要收的那条消息的 messageId；不传就收最近一条带图的' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              title: { type: 'string' },
              desc: { type: 'string' },
              hash: { type: 'string' },
              error: { type: 'string' },
            },
          },
          render: (args, value) => {
            const data = value ?? {}
            if (data.ok) {
              const name = data.title || data.hash || ''
              return text(data.desc ? `已收进表情库「${name}」：${data.desc}` : `已收进表情库「${name}」（含义识别中）`)
            }
            return text(`没收成：${data.error ?? '未知原因'}`)
          },
        },
        async execute(args) {
          return bridge.collect(args ?? {})
        },
      }))
    } catch (error) {
      this.log('warn', `注册表情包工具失败：${error?.message ?? error}`)
    }
  }

  /**
   * 旧对话检索：会话里只带最近 10 轮，更早的都留在 `chats/<会话>.jsonl` 里，
   * 模型想看再调这三个只读工具 —— 先看目录（省 token），再决定拉哪一轮原文。
   */
  registerHistoryTools(agentCtx) {
    const bridge = this.historyTools
    if (!bridge) return
    // 工具调用时拿得到的是会话，不是引擎的"当前聊天"，所以在这里补上 chatKey。
    const withChat = (args) => ({ ...(args ?? {}), chatKey: (args ?? {}).chatKey || this.activeChat || '' })
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return
    const text = (value) => [{ type: 'text', text: String(value ?? '') }]
    const clock = (ts) => {
      const n = Number(ts)
      if (!Number.isFinite(n) || n <= 0) return '?'
      const d = new Date(n)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
    const day = (ts) => {
      const n = Number(ts)
      if (!Number.isFinite(n) || n <= 0) return ''
      const d = new Date(n)
      return `${d.getMonth() + 1}/${d.getDate()} `
    }
    // 轮次目录里时间跨度可能是好几天，只写 HH:MM 会让人分不清哪轮是哪天，所以带上月-日。
    const stamp = (ts) => {
      const n = Number(ts)
      if (!Number.isFinite(n) || n <= 0) return '?'
      const d = new Date(n)
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      return `${mm}-${dd} ${clock(n)}`
    }
    const rowLine = (row) => {
      const who = `${row.name ?? '?'}${row.uin ? `(#${row.uin})` : ''}`
      const raw = String(row.text ?? '').replace(/\s+/g, ' ')
      const key = String(row.chat ?? '')
      const chatType = row.chatType || (key.startsWith('g:') ? 'group' : key.startsWith('p:') ? 'private' : '')
      const rendered = withQuote(raw.slice(0, 300), row.quote, {
        selfName: this.config?.persona?.name ?? '',
        chatType,
        chatLabel: row.target || key.replace(/^[gp]:/, ''),
        replyKind: row.kind ?? 'text',
        replySpeaker: row.dir === 'out' ? (this.config?.persona?.name ?? '') : (row.name ?? ''),
        replySelf: row.dir === 'out',
      })
      return `${day(row.ts)}${clock(row.ts)} ${who}：${rendered}`
    }
    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_history_index',
        description: '看这个聊天以前聊过哪些轮次（每轮=一次唤醒到静默），每轮带一句摘要。默认只看最近几轮；想往前翻就传 before=<当前最早那轮的编号>，想从头看就传 from=1。想看某轮原文再用 qq_history_episode。摘要只在这个目录里出现，关键词搜索不匹配摘要。',
        parameters: {
          type: 'object',
          properties: {
            last: { type: 'number', description: '这次看多少轮，默认 10，最多 50' },
            before: { type: 'number', description: '可选：只看这个编号之前的轮次（翻更早的记录就用它，编号等于上一次看到的最早一轮）' },
            from: { type: 'number', description: '可选：起始轮次编号（含）；从头看就传 1' },
            to: { type: 'number', description: '可选：结束轮次编号（含）' },
            chatKey: { type: 'string', description: '可选：会话 key，默认当前聊天' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              chatKey: { type: 'string' },
              count: { type: 'number' },
              total: { type: 'number', description: '这个会话一共记了多少轮' },
              first: { type: 'number', description: '最早一轮的编号' },
              latest: { type: 'number', description: '最新一轮的编号' },
              episodes: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    episode: { type: 'number' },
                    wakeAt: { type: 'number' },
                    sleepAt: { type: 'number' },
                    replies: { type: 'number' },
                    speakers: { type: 'array', items: { type: 'string' } },
                    reason: { type: 'string' },
                    summary: { type: 'string', description: '这一轮的一句话摘要（可能为空）' },
                  },
                },
              },
              error: { type: 'string' },
            },
          },
          render: (args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`查不到：${data.error ?? '未知原因'}`)
            const list = Array.isArray(data.episodes) ? data.episodes : []
            const total = Number(data.total)
            if (list.length === 0) return text(Number.isFinite(total) && total > 0 ? `这个会话一共 ${total} 轮，这一段没有记录。` : '还没有更早的轮次记录。')
            const lines = list.map((item) => {
              // 6 天前的那一轮和今天的那一轮都是 07:45，只给 HH:MM 会让模型以为记录是乱的，所以带上日期。
              const span = `${stamp(item.wakeAt)}–${clock(item.sleepAt)}`
              const who = (item.speakers ?? []).join('、') || '（没人开口）'
              const summary = String(item.summary ?? '').trim()
              const tail = summary ? `｜摘要：${summary.length > 80 ? `${summary.slice(0, 79)}…` : summary}` : '｜摘要：—'
              return `第 ${item.episode} 轮｜${span}｜我说了 ${item.replies ?? 0} 句｜在场：${who}${item.reason ? `｜${item.reason}` : ''}${tail}`
            })
            const head = Number.isFinite(total) && total > 0
              ? `共 ${total} 轮（第 ${data.first ?? '?'}–${data.latest ?? '?'} 轮），这次显示第 ${list[0].episode}–${list[list.length - 1].episode} 轮：`
              : `这次显示 ${list.length} 轮：`
            const hints = []
            if (Number.isFinite(Number(data.first)) && Number(list[0].episode) > Number(data.first)) {
              hints.push(`想看更早的：再调一次，before=${list[0].episode}`)
              hints.push(`想从头看：from=1`)
            }
            if (Number.isFinite(Number(data.latest)) && Number(list[list.length - 1].episode) < Number(data.latest)) {
              hints.push(`想看更晚的：from=${list[list.length - 1].episode}`)
            }
            const foot = hints.length ? `\n（${hints.join('；')}）` : ''
            return text(`${head}\n${lines.join('\n')}${foot}\n想看哪轮的原文，就调 qq_history_episode（from=轮次号）。`)
          },
        },
        async execute(args) {
          return bridge.index(withChat(args))
        },
      }))
      agentCtx.effect(() => tools.register({
        name: 'qq_history_episode',
        description: '取以前某几轮的完整原文（先用 qq_history_index 看有哪些轮）。',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'number', description: '起始轮次，例如 26' },
            to: { type: 'number', description: '结束轮次，默认和 from 相同' },
            chatKey: { type: 'string', description: '可选：会话 key，默认当前聊天' },
          },
          required: ['from'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              chatKey: { type: 'string' },
              count: { type: 'number' },
              rows: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    ts: { type: 'number' }, name: { type: 'string' }, text: { type: 'string' }, dir: { type: 'string' },
                    quote: TOOL_QUOTE_SCHEMA,
                  },
                },
              },
              error: { type: 'string' },
            },
          },
          render: (args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`取不到：${data.error ?? '未知原因'}`)
            const rows = Array.isArray(data.rows) ? data.rows : []
            if (rows.length === 0) return text('这几轮没有记录。')
            return text(`${rows.length} 条记录：\n${rows.map(rowLine).join('\n')}`)
          },
        },
        async execute(args) {
          return bridge.episodes(withChat(args))
        },
      }))
      agentCtx.effect(() => tools.register({
        name: 'qq_history_search',
        description: '在以前的聊天记录里搜关键词（人名、话题、约定过的事都能搜）。只匹配原文，不匹配摘要；想看每轮的摘要用 qq_history_index。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词，多个词用空格分开' },
            limit: { type: 'number', description: '返回几条，默认 8，最多 30' },
            chatKey: { type: 'string', description: '可选：会话 key，默认当前聊天' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              chatKey: { type: 'string' },
              count: { type: 'number' },
              hits: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    ts: { type: 'number' }, name: { type: 'string' }, text: { type: 'string' },
                    episode: { type: 'number' }, summary: { type: 'string' },
                    quote: TOOL_QUOTE_SCHEMA,
                  },
                },
              },
              error: { type: 'string' },
            },
          },
          render: (args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`搜不到：${data.error ?? '未知原因'}`)
            const hits = Array.isArray(data.hits) ? data.hits : []
            if (hits.length === 0) return text('没搜到相关记录。')
            const lines = hits.map((row) => {
              const summary = String(row.summary ?? '').trim()
              const where = `${row.episode ? `第${row.episode}轮 ` : ''}${rowLine(row)}`
              return summary ? `${where}\n　（这一轮摘要：${summary.length > 80 ? `${summary.slice(0, 79)}…` : summary}）` : where
            })
            return text(`搜到 ${hits.length} 条：\n${lines.join('\n')}`)
          },
        },
        async execute(args) {
          return bridge.search(withChat(args))
        },
      }))
    } catch (error) {
      this.log('warn', `注册历史检索工具失败：${error?.message ?? error}`)
    }
  }

  /**
   * 会话内等待：`qq_wait_for_messages` 让模型在同一个 turn 里等群里继续说。
   *
   * QQ-bridge 的二代仿真靠「等待工具」把一轮对话撑开，模型一边听一边决定什么时候开口；
   * 映射到 DSH 会话就是这样一个阻塞工具 —— 它返回这段时间刚到的新消息，或者超时说明没人说话。
   */
  /**
   * 联网检索工具：qq_search。
   *
   * 这是任务与聊天共用的唯一搜索出口 —— 天气、热点、查查XXX 都用它，只是查询内容不同。
   * 聊天里模型拿到结果后自己整理成一句话用 qq_say 发出去，不把原始摘要甩给对方。
   */
  registerSearchTools(agentCtx) {
    const bridge = this.searchTools
    if (!bridge) return
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return
    const text = (value) => [{ type: 'text', text: String(value ?? '') }]

    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_search',
        description:
          '联网搜索。对方让你查东西（「查查…」「搜一下…」「这个多少钱」「最近怎么了」）时先搜再回答；查询词就写要查的内容本身。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要查的内容，例如「显卡价格」「明天北京天气」「今天的新闻」' },
            limit: { type: 'number', description: '最多几条结果，默认 5（1~8）' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              query: { type: 'string' },
              text: { type: 'string' },
              error: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text('没查到：' + String(data.error ?? '未知原因'))
            const body = String(data.text ?? '')
            return text('搜索「' + String(data.query ?? '') + '」的结果：\n' + body.slice(0, 1200))
          },
        },
        async execute(args) {
          try {
            return await bridge.search(args ?? {})
          } catch (error) {
            this.log?.('warn', `qq_search 执行失败：${error?.message ?? error}`)
            return { ok: false, error: String(error?.message ?? error) }
          }
        },
      }))
    } catch (error) {
      this.log('warn', `注册 qq_search 失败：${error?.message ?? error}`)
    }
  }

  /**
   * 鱼鱼的小本本：模型自己管理的加密记录本。
   *
     * 只有 dsh-QQntFishbowl 的 QQ 会话能看到这四个工具；设置页、HTTP 接口都不碰它。
   * 内容不会进唤醒包，读也只按日期/范围或一页 10 条给，绝不整本倾倒。
   */
  registerNotebookTools(agentCtx) {
    const bridge = this.notebookTools
    if (!bridge) return
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return
    const text = (value) => [{ type: 'text', text: String(value ?? '') }]
    const failText = (error) => {
      this.log?.('debug', `小本本：${error?.message ?? error}`)
      return { ok: false, error: String(error?.message ?? error) }
    }
    const lineText = (line) => `${line.date} ${line.at ?? ''} #${line.id} ${line.text}`.replace(/\s+/g, ' ').trim()

    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_note_write',
        description:
          '在自己的小本本上记一行（日期 + 一句话）。想记就记，不用问；写完不要把内容念出来。第一次写要先选一种加密方式：cipher="random"（随机密钥）或 cipher="passphrase"（口令模式，还要给 passphrase，至少 6 位）。之后正常写不用再传 cipher。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要记的一句话，最多 200 字' },
            date: { type: 'string', description: '可选：YYYY-MM-DD，默认今天（本地时间）' },
            cipher: { type: 'string', enum: ['random', 'passphrase'], description: '仅第一次写入必填：选择加密方式' },
            passphrase: { type: 'string', description: 'cipher="passphrase" 时必填：本子的口令' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              id: { type: 'number' },
              date: { type: 'string' },
              total: { type: 'number' },
              error: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`没记上：${data.error ?? '未知原因'}`)
            return text(`记好了：${data.date} #${data.id}（本子现在 ${data.total} 行）`)
          },
        },
        async execute(args) {
          try {
            return await bridge.write(args ?? {})
          } catch (error) {
            return failText(error)
          }
        },
      }))

      agentCtx.effect(() => tools.register({
        name: 'qq_note_read',
        description:
          '翻小本本。给 date（YYYY-MM-DD）就回当天全部；给 from/to 就回这个日期范围内全部；都不给就按时间顺序一页 10 条，用 page 翻（默认第 1 页）。返回的 #id 用来改或删。',
        parameters: {
          type: 'object',
          properties: {
            date: { type: 'string', description: '可选：只看这一天，YYYY-MM-DD' },
            from: { type: 'string', description: '可选：范围起点，YYYY-MM-DD（和 to 搭配）' },
            to: { type: 'string', description: '可选：范围终点，YYYY-MM-DD' },
            page: { type: 'number', description: '可选：没给日期时翻到第几页，默认 1；每页 10 条' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              mode: { type: 'string' },
              page: { type: 'number' },
              pages: { type: 'number' },
              total: { type: 'number' },
              hasNext: { type: 'boolean' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'number' },
                    date: { type: 'string' },
                    at: { type: 'string' },
                    text: { type: 'string' },
                  },
                },
              },
              error: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`翻不动：${data.error ?? '未知原因'}`)
            const items = Array.isArray(data.items) ? data.items : []
            if (items.length === 0) return text('这一段没有记过东西。')
            const head =
              data.mode === 'page'
                ? `第 ${data.page}/${data.pages} 页（共 ${data.total} 行）`
                : `共 ${data.total} 行`
            return text(`${head}：\n${items.map(lineText).join('\n')}`)
          },
        },
        async execute(args) {
          try {
            return await bridge.read(args ?? {})
          } catch (error) {
            return failText(error)
          }
        },
      }))

      agentCtx.effect(() => tools.register({
        name: 'qq_note_edit',
        description: '改小本本里的某一行：用 read 拿到的 #id 指明是哪一行，给新的 text。日期保持不变。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'number', description: '要改的行号（read 返回的 #id）' },
            text: { type: 'string', description: '新的内容，最多 200 字' },
          },
          required: ['id', 'text'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              id: { type: 'number' },
              date: { type: 'string' },
              error: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`没改成：${data.error ?? '未知原因'}`)
            return text(`改好了：#${data.id}（${data.date}）`)
          },
        },
        async execute(args) {
          try {
            return await bridge.edit(args ?? {})
          } catch (error) {
            return failText(error)
          }
        },
      }))

      agentCtx.effect(() => tools.register({
        name: 'qq_note_delete',
        description:
          '收拾小本本：删掉指定的几行（ids 数组，行号来自 read），或者删掉 from/to 日期范围内的所有行。删之前先 read 确认。',
        parameters: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'number' }, description: '要删的行号列表' },
            from: { type: 'string', description: '可选：范围起点，YYYY-MM-DD' },
            to: { type: 'string', description: '可选：范围终点，YYYY-MM-DD' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              removed: { type: 'number' },
              total: { type: 'number' },
              error: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) return text(`没删成：${data.error ?? '未知原因'}`)
            return text(`删掉了 ${data.removed ?? 0} 行（本子现在 ${data.total ?? 0} 行）`)
          },
        },
        async execute(args) {
          try {
            return await bridge.remove(args ?? {})
          } catch (error) {
            return failText(error)
          }
        },
      }))
    } catch (error) {
      this.log('warn', `注册小本本工具失败：${error?.message ?? error}`)
    }
  }

  registerTalkTools(agentCtx) {
    const bridge = this.talkTools
    if (!bridge) return
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return
    const text = (value) => [{ type: 'text', text: String(value ?? '') }]
    // 工具执行时的 `this` 是定义对象本身，所以先把当前轮次的 chatKey 捕获成闭包。
    const currentChat = () => this.activeChat || ''
    const guard = (name) => (error) => {
      this.log('warn', `${name} 执行失败：${error?.message ?? error}`)
      return { ok: false, error: String(error?.message ?? error) }
    }

    // 1) 发言：默认一条；确实要补充时一次可传多条，插件按 gap 逐条发。
    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_say',
        description:
          '在 QQ 里发言。默认一条就够：一句话把意思说清，别把一句话拆成好几条。确实需要补充时才可以一次传多条（条数上限按设置页「一次发言最多几条」来，默认 3），插件按间隔逐条发出。一条里的换行会保留为同一个 QQ 气泡里的多行（最多一行一条，别用换行冒充多条）。要真正 @群友，在正文写 @昵称（后面接空格或标点；昵称含空格时写 @{昵称}）；插件会从 QQ 的 @候选列表里选中同名成员。不想触发 @ 可写 \\@。发送前会自动清空输入框里残留的旧草稿。',
        parameters: {
          type: 'object',
          properties: {
            messages: {
              type: 'array',
              items: { type: 'string' },
              description: '要发的消息：默认只发一条；确实要补充时最多 3 条，每条会作为一条独立的 QQ 消息发出。每条字符串里的换行会保留为同一气泡内的多行。@昵称 会触发真实的 QQ @提及（找不到同名候选时这一条不会发送）',
            },
            gapMs: { type: 'number', description: '条与条之间的间隔毫秒，默认 1200（0~10000）' },
          },
          required: ['messages'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              count: { type: 'number' },
              sent: { type: 'array', items: { type: 'string' } },
              error: { type: 'string' },
              delivery: { type: 'string', description: 'sent | uncertain | not_sent' },
              uncertain: { type: 'boolean' },
              retryable: { type: 'boolean' },
              confirmed: { type: 'boolean' },
              chat: { type: 'string' },
              chatType: { type: 'string' },
              target: { type: 'string' },
              code: { type: 'string' },
              stale: { type: 'boolean' },
              warnings: { type: 'array', items: { type: 'string' } },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) {
              const hint = data.delivery === 'uncertain' ? '（结果未知，可能已经发出；不要直接重发，先确认聊天里有没有）' : ''
              return text(`没发出去：${data.error ?? '未知原因'}${hint}`)
            }
            const list = Array.isArray(data.sent) ? data.sent : []
            const lines = [`已发出 ${data.count ?? list.length} 条：\n${list.map((line, i) => `${i + 1}. ${line}`).join('\n')}`]
            if (data.uncertain === true || data.delivery === 'uncertain') {
              lines.push('注意：消息已提交但无法完全确认送达。不要重发同一条，可以先等对方回应或稍后确认。')
            }
            const warnings = Array.isArray(data.warnings) ? data.warnings.filter(Boolean) : []
            if (warnings.length) lines.push(`提醒：${warnings.join('；')}`)
            return text(lines.join('\n'))
          },
        },
        async execute(args) {
          try {
            return await bridge.say(args ?? {}, currentChat())
          } catch (error) {
            return guard('qq_say')(error)
          }
        },
      }))
    } catch (error) {
      this.log('warn', `注册发言工具失败：${error?.message ?? error}`)
    }

    // 2) 等待：先等新消息，再等安静下来；语义对齐 QQ-bridge 二代。
    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_wait_for_messages',
        description:
          '等 QQ 里出现新消息，或等到群里安静下来。purpose="reply" 用于「刚说完，等对方接话」（安静 10 秒就算说完）；purpose="messages" 用于「想继续在场观察」（先等到新消息，再等安静）。返回新消息、当前观望次数 observationCount 和现在能否退场 sleepReady。看到消息却判断不接时不要结束本轮，继续调用本工具；每次看到消息后判断不接会累计观望，达到设置里的「不接话观望次数」（默认 3 次）或一次等到超时仍没人说话后 sleepReady 为 true；成功 qq_say 后清零。',
        parameters: {
          type: 'object',
          properties: {
            purpose: {
              type: 'string',
              enum: ['reply', 'messages'],
              description: 'reply = 等对方回我；messages = 继续观察（默认）',
            },
            timeoutMs: { type: 'number', description: '最多等多久，默认 60000，上限 600000；不必填满观察期，现在能否退场看返回的 sleepReady' },
            quietMs: { type: 'number', description: '要安静多久才算说完，默认 reply 10000 / messages 8000' },
            minNew: { type: 'number', description: '至少等到几条新消息，默认 1' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              purpose: { type: 'string' },
              arrived: { type: 'boolean' },
              quiet: { type: 'boolean' },
              speakerLikelyDone: { type: 'boolean' },
              lastMessageUnfinished: { type: 'boolean' },
              timedOut: { type: 'boolean' },
              waitedMs: { type: 'number' },
              newMessages: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    seq: { type: 'number' },
                    name: { type: 'string' },
                    uin: { type: 'string' },
                    text: { type: 'string', description: '有引用时先【引用原文】再【回复】；有画面描述时随后带【这条回复里的图】或引用图说明' },
                    quote: TOOL_QUOTE_SCHEMA,
                    picture: { type: 'boolean', description: '是否有图片画面描述（普通图片或引用图片）' },
                    at: { type: 'number' },
                  },
                },
              },
              readThroughSeq: { type: 'number' },
              unreadCount: { type: 'number' },
              observationCount: { type: 'number', description: '同一次长回合里，看到消息但判断不接已经累计的次数；成功 qq_say 后清零' },
              observationLimit: { type: 'number', description: '设置里的「不接话观望次数」，默认 3' },
              sleepReady: { type: 'boolean', description: '现在是否可以用 qq_sleep 退场（观望次数已够，或刚等到一次空超时，或对方说了晚安等）' },
              hint: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            const list = Array.isArray(data.newMessages) ? data.newMessages : []
            const head = `等了 ${Math.round((data.waitedMs ?? 0) / 1000)} 秒`
            if (list.length === 0) {
              const tail = data.sleepReady
                ? '：这期间没人说话，可以退场（qq_sleep）。'
                : '：没人说话。'
              return text(head + tail)
            }
            const lines = list.map((item) => `${item.name ?? '某人'}(${item.seq ?? '?'})：${item.text ?? ''}`)
            const state = data.speakerLikelyDone ? '看起来说完了' : '可能还没说完'
            const gate = `当前不接话观望 ${data.observationCount ?? 0}/${data.observationLimit ?? 3} 次；${data.sleepReady ? '现在如果判断不接，可以 qq_sleep 退场。' : '如果判断不接，不要结束本轮，继续 qq_wait_for_messages；成功 qq_say 会清零。'}`
            return text(`${head}，新消息 ${list.length} 条（${state}）：\n${lines.join('\n')}\n${gate}`)
          },
        },
        async execute(args) {
          try {
            return await bridge.wait(args ?? {}, currentChat())
          } catch (error) {
            return guard('qq_wait_for_messages')(error)
          }
        },
      }))
    } catch (error) {
      this.log('warn', `注册等待工具失败：${error?.message ?? error}`)
    }

    // 3) 退场：同一次长回合里的“不接话观望”攒够次数，或等到一次空超时，才允许睡。
    try {
      agentCtx.effect(() => tools.register({
        name: 'qq_sleep',
        description:
          '退场休息（进入潜水，等下次被叫到再醒）。同一次长回合里，看到消息却判断不接时每次观望累计一次；达到设置里的「不接话观望次数」（默认 3 次）后可以退场，或一次等待超时仍没人说话也可以退场。成功 qq_say 会清零观望；没攒够就退场会被拒绝（对方明确说晚安/拜拜/不聊了可以不等）。',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: '退场原因，一句话（比如「对方说晚安了」）' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              sleeping: { type: 'boolean' },
              readThroughSeq: { type: 'number' },
              needObserve: { type: 'boolean' },
              observationCount: { type: 'number' },
              observationLimit: { type: 'number' },
              sleepReady: { type: 'boolean' },
              waitedMs: { type: 'number' },
              error: { type: 'string' },
            },
          },
          render: (_args, value) => {
            const data = value ?? {}
            if (data.ok === false) {
              return text(`还不能退场：${data.error ?? '需要先观察'}`)
            }
            return text(`已退场休息（已读到 seq ${data.readThroughSeq ?? '?'}，下次有新消息再醒）。`)
          },
        },
        async execute(args) {
          try {
            return await bridge.sleep(args ?? {}, currentChat())
          } catch (error) {
            return guard('qq_sleep')(error)
          }
        },
      }))
    } catch (error) {
      this.log('warn', `注册退场工具失败：${error?.message ?? error}`)
    }
  }

  personaSetup(persona, systemPrompt = '') {
    // 用户改过的系统注入词优先；没配（空）才用默认。固定行为规则永远拼在最末尾，用户改不掉。
    const section = buildPersonaSection(persona, systemPrompt)
    const setup = (agentCtx) => {
      // 同一 Agent 重复执行 setup（例如重建时共用了正在 DSH 里打开的会话）时，
      // 文本没变且已成功就不重复注册；文本变了才注册新的同名节（DSH 以最新注册为准）。
      // 每个阶段都记录结果，commit() 据此阻止权限初始化失败的 Agent 正式发言。
      const states = this._personaSetupState instanceof WeakMap
        ? this._personaSetupState
        : (this._personaSetupState = new WeakMap())
      let state = agentCtx && typeof agentCtx === 'object' ? states.get(agentCtx) : null
      if (agentCtx && typeof agentCtx === 'object' && !state) {
        state = {
          sectionText: '',
          sectionStatus: 'pending',
          toolsApplied: false,
          restrictStatus: 'pending',
          guardApplied: false,
          guardStatus: 'pending',
          errors: {},
        }
        states.set(agentCtx, state)
      }
      const registry = agentCtx?.systemPrompt ?? agentCtx?.get?.('systemPrompt')
      if (!state) {
        // 不抛出：旧测试直接调用 setup 时可能只测到前面步骤；正式路径由 commit 阻断。
      } else if (registry && typeof registry.section === 'function') {
        if (state.sectionStatus !== 'ok' || state.sectionText !== section.text) {
          // Harness 自带的编码提示压不住（`complete` section 实测也不生效），人设只作为
          // system prompt 的一节存在。说话/退场/表情包这些固定规则以前每轮塞在唤醒包里，
          // 现在跟着会话头只出现一次：省 token，也让缓存前缀保持稳定。
          try {
            agentCtx.effect(() => registry.section({ name: section.name, order: section.order, text: section.text }))
            state.sectionText = section.text
            state.sectionStatus = 'ok'
            delete state.errors.section
          } catch (error) {
            state.sectionStatus = 'failed'
            state.errors.section = errorText(error)
            this.log?.('warn', `注入 QQ 会话人设失败：${errorText(error)}`)
          }
        }
      } else {
        state.sectionStatus = 'failed'
        state.errors.section = 'systemPrompt.section 不可用'
      }
      // qq_* 工具不在这里注册：它们在宿主层全局注册、按 Agent 归属生效（registerGlobalTools），
      // 这样 GUI 里点开同一个会话组合出来的 Agent 也能拿到同一套工具，而不是只有 setup 跑的 Agent 才有。
      // A QQ chat partner must not touch files, run commands or drive the bot API:
      // keep the conversational tools and deny everything that mutates the machine.
      // MCP servers (SnowLuma 的 qq_get_unread_messages 之类) 也一并挡掉：它们看起来像“读消息”，
      // 实测会被模型误当成 dsh-QQntFishbowl 自己的工具去调，然后抛出「获取未读消息失败：fetch failed」。
      const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
      if (state && !tools) {
        state.restrictStatus = 'failed'
        state.guardStatus = 'failed'
        state.errors.restrict = 'tools 不可用'
        state.errors.guard = 'tools 不可用'
        this.log?.('warn', '安装 QQ 会话工具限制/执行守卫失败：tools 不可用')
      } else if (state && state.restrictStatus !== 'ok') {
        try {
          // 实际 DSH 工具服务提供的是 getAll()；definitions() 只留给旧测试夹具。
          const available = typeof tools.getAll === 'function'
            ? tools.getAll().map((definition) => definition.name)
            : typeof tools.definitions === 'function'
              ? tools.definitions().map((definition) => definition.name)
              : null
          if (available === null || typeof tools.restrict !== 'function' || typeof agentCtx.effect !== 'function') {
            throw new Error(typeof tools.restrict === 'function' ? '无法枚举工具或 effect 不可用' : 'tools.restrict 不可用')
          }
          const deny = selectDeniedQQTools(available)
          if (deny.length && !state.toolsApplied) {
            agentCtx.effect(() => {
              const disposer = tools.restrict({ deny })
              if (typeof disposer !== 'function') throw new Error('tools.restrict 未返回解除函数')
              return disposer
            })
            state.toolsApplied = true
          }
          state.restrictStatus = 'ok'
          delete state.errors.restrict
        } catch (error) {
          state.restrictStatus = 'failed'
          state.errors.restrict = errorText(error)
          this.log?.('warn', `限制 QQ 会话工具失败：${errorText(error)}`)
        }
      }
      // 有些 DSH 工具由提供方直接注入 Agent 自己的作用域（实测 dsh-cua 的 cua_run_code），
      // restrict 的 deny 只能过滤继承的工具层。guard 是单调拒绝：无论工具层怎么组合、名字
      // 是否可见，都在执行前按同一份拒绝策略再挡一次。
      if (state && tools && state.guardStatus !== 'ok') {
        try {
          if (typeof tools.guard !== 'function' || typeof agentCtx.effect !== 'function') throw new Error('tools.guard 不可用')
          if (!state.guardApplied) {
            agentCtx.effect(() => {
              const disposer = tools.guard((execution) => {
                const name = String(execution?.name ?? '')
                if (!isQQDeniedToolName(name)) return undefined
                return `工具 ${name} 已在当前 QQ 会话中禁用。请只使用 QQ 会话提供的 qq_* 工具。`
              })
              if (typeof disposer !== 'function') throw new Error('tools.guard 未返回解除函数')
              return disposer
            })
            state.guardApplied = true
          }
          state.guardStatus = 'ok'
          delete state.errors.guard
        } catch (error) {
          state.guardStatus = 'failed'
          state.errors.guard = errorText(error)
          this.log?.('warn', `安装 QQ 会话工具执行守卫失败：${errorText(error)}`)
        }
      }
      const snapshot = () => this.safetyFromState(state)
      return {
        commit: () => {
          if (!state) throw new QQSetupError('context', '人设/工具安全初始化缺少 agentCtx')
          if (state.sectionStatus !== 'ok') {
            throw new QQSetupError('persona', `人设注入未生效：${state.errors.section || state.sectionStatus}`)
          }
          if (state.restrictStatus !== 'ok') {
            throw new QQSetupError('restrict', `工具限制未生效：${state.errors.restrict || state.restrictStatus}`)
          }
          if (state.guardStatus !== 'ok') {
            throw new QQSetupError('guard', `工具执行守卫未生效：${state.errors.guard || state.guardStatus}`)
          }
          return snapshot()
        },
        snapshot,
      }
    }
    setup.isQQPersonaSetup = true
    return setup
  }

  /**
   * 找任一活着的 agent（不算「这个聊天」，只用来借账号登录态）。
   *
   * 定时任务可能在某个会话还没建过、或 chatKey 传空的时候搜索：只要手里还有
   * 任何一个活着的 agent，宿主的搜索源就能用登录态，不必退回 API Key。
   * 只复用已有会话，**不会为了搜索新建会话**。
   */
  anyAgent() {
    for (const entry of this.sessions.values()) {
      if (entry?.agent) return entry.agent
    }
    return null
  }

  /**
   * 复用这个聊天**已经存在**的 agent，供联网搜索借账号登录态。
   *
   * 只复用、不新建：会话是「真的聊过天」才有的东西，为了搜一次就凭空造一个 DSH 会话
   * 属于副作用。没有可复用的会话时，搜索按预期退回 API Key（可能失败），由调用方如实上报。
   */
  existingAgent(chatKey) {
    const key = String(chatKey ?? '')
    if (!key) return null
    const entry = this.sessions.get(key)
    return entry?.agent ?? null
  }

  /**
   * Ask one session and wait for the turn to finish.
   * @returns {Promise<{ok: boolean, text: string, error: string, turns: number, ms: number, session: string}>}
   */
  async ask(chatKey, text, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.max(options.timeoutMs, 1) : MAX_TURN_MS
    if (timeoutMs >= MAX_TURN_MS) this.log?.('debug', `会话 ${chatKey} 不设产品级时间上限，只在 ${Math.round(MAX_TURN_MS / 3600000)} 小时的安全阈值处兜底`)
    const entry = await this.ensureAgent(chatKey, {
      provider: options.provider,
      model: options.model,
      setup: options.setup ?? this.personaSetup(options.persona, options.systemPrompt),
    })
    if (entry.temporary || entry.safety?.state === 'failed') {
      const detail = entry.safety?.error || '临时 Agent 尚未完成正式初始化'
      throw new QQSetupError(entry.safety?.phase || 'setup', `会话 ${entry.sessionId ?? chatKey} 未通过安全初始化：${detail}`)
    }
    const agent = entry.agent
    return this.lock(chatKey, async () => {
      // 让 qq_wait_for_messages 知道这一轮属于哪个会话。
      this.activeChat = chatKey
      const startedAt = Date.now()
      const packetAt = Number.isFinite(options.packetAt) ? Number(options.packetAt) : startedAt
      // 宿主不会在回合超时的时候停下模型：上一轮可能还在这台 Agent 上跑。
      // 这时 if 直接把唤醒包投进去，它会被 DSH 排成「下一回合」，等旧回合结束才投递，
      // 内容已经过期，模型就会对着过期上下文接话（2026-12-12 11:16:44 的错位）。
      const idle = await this.waitForIdle(agent, 60_000)
      if (!idle) {
        this.log('warn', `${chatKey} 上一回合还在跑（等了 60s 没空闲），这次先不投递`)
        return {
          ok: false, stale: true, turns: 0,
          error: '上一回合还在跑，唤醒包先不投递',
          ms: Date.now() - startedAt, session: entry.sessionId,
        }
      }
      const age = Date.now() - packetAt
      if (age > 90_000) {
        this.log('warn', `${chatKey} 唤醒包已经放了 ${Math.round(age / 1000)}s，过期不投递`)
        return {
          ok: false, stale: true, turns: 0,
          error: `唤醒包已经过期（${Math.round(age / 1000)}s）`,
          ms: Date.now() - startedAt, session: entry.sessionId,
        }
      }
      const before = agent.session.snapshotEvents().length
      const finished = this.waitForTurn(agent, before, timeoutMs)
      if (typeof agent.followup !== 'function') throw new Error('agent 不支持 followup（接口变化）')
      agent.followup(userMessage(text))
      const result = await finished
      if (!result.ok && /等待会话回合超时/.test(String(result.error ?? ''))) {
        // 插件侧放弃等待之后，宿主里的回合还在跑：尽力中止它，再等它真正收尾，
        // 否则下一条消息又会撞上同一个「包排到旧回合后面」的问题。
        const aborted = await this.abort(chatKey)
        const nowIdle = await this.waitForIdle(agent, 30_000)
        const how = aborted.ok ? aborted.via : aborted.unsupported ? '宿主不支持中止' : (aborted.error || '中止失败')
        this.log('warn', `${chatKey} 回合超时，尝试中止：${how}；${nowIdle ? '已空闲' : '30s 内仍忙'}`)
        result.aborted = Boolean(aborted.ok)
        result.idle = nowIdle
      }
      return { ...result, ms: Date.now() - startedAt, session: entry.sessionId }
    })
  }

  /** 扫描事件尾巴判断这台 Agent 是不是还在回合里（turn/start 比 turn/end 新就是）。 */
  isAgentRunning(agent) {
    if (!agent) return false
    try {
      if (String(agent.status ?? '') === 'running') return true
      const events = agent.session?.snapshotEvents?.() ?? []
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const type = events[i]?.type
        if (type === 'turn/end') return false
        if (type === 'turn/start') return true
      }
      return false
    } catch {
      return false
    }
  }

  /** 等 Agent 回到空闲（最多 timeoutMs），返回最终是否空闲。 */
  async waitForIdle(agent, timeoutMs = 60_000) {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    if (!this.isAgentRunning(agent)) return true
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      if (!this.isAgentRunning(agent)) return true
    }
    return !this.isAgentRunning(agent)
  }

  /**
   * 尽力中止正在进行的回合（被叫安静时用）。
   *
   * 宿主的会话句柄没有公开的 cancel：这里按形状逐个试 agent.session.cancel / abort /
   * interrupt 与 agent.cancel / abort，找到哪个用哪个；全都不可用时返回 unsupported，
   * 由引擎那边的 live.muted 标记让本轮自然收尾。
   */
  async abort(chatKey = '') {
    const key = chatKey || this.activeChat || ''
    const entry = key ? this.sessions.get(key) : null
    const agent = entry?.agent
    if (!agent) return { ok: false, skipped: '没有打开中的会话' }
    // 当前 DSH（0.3.x）的 Agent 取消入口明确要求带 kind 的 AgentCancelCause。
    // 不用空对象 {}，否则会被当成非法 cause；旧宿主仍保留下面的形状兼容 fallback。
    if (typeof agent.cancel === 'function') {
      try {
        await agent.cancel({ kind: 'user' })
        if (typeof agent.whenIdle === 'function') await agent.whenIdle()
        return { ok: true, via: 'agent.cancel' }
      } catch (error) {
        this.log?.('warn', `agent.cancel 中止失败：${error?.message ?? error}`)
      }
    }
    const attempts = [
      ['session.cancel', agent.session, agent.session?.cancel],
      ['session.abort', agent.session, agent.session?.abort],
      ['session.interrupt', agent.session, agent.session?.interrupt],
      ['agent.abort', agent, agent.abort],
      ['agent.interrupt', agent, agent.interrupt],
    ]
    for (const [label, target, fn] of attempts) {
      if (typeof fn !== 'function') continue
      try {
        await fn.call(target, {})
        return { ok: true, via: label }
      } catch (error) {
        return { ok: false, via: label, error: String(error?.message ?? error) }
      }
    }
    return { ok: false, unsupported: true }
  }

  /** Resolve when the agent finished the turn that started after `fromEventCount`. */
  waitForTurn(agent, fromEventCount, timeoutMs) {    return new Promise((resolve) => {
      let seenRunning = false
      let settled = false
      const agentErrors = []
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (typeof off === 'function') off()
        if (typeof offError === 'function') offError()
        resolve(result)
      }
      const timer = setTimeout(() => {
        finish({ ok: false, text: '', error: `等待会话回合超时（${Math.round(timeoutMs / 1000)}s）`, turns: 0 })
      }, timeoutMs)
      timer.unref?.()
      const offError = agent.ctx?.on?.('agent/error', (payload) => {
        agentErrors.push(describeError(payload?.error))
      })
      const off = agent.ctx?.on?.('agent/status', (payload) => {
        const status = payload?.status
        if (status === 'running') {
          seenRunning = true
          return
        }
        if (status !== 'idle') return
        if (!seenRunning && agent.status !== 'running') return
        const events = agent.session.snapshotEvents().slice(fromEventCount)
        const turnEnd = [...events].reverse().find((event) => event.type === 'turn/end')
        const reason = turnEnd?.data?.reason
        const assistant = [...events].reverse().find((event) => event.type === 'assistant/message')
        const output = assistant ? textOfMessage(assistant.data?.message) : ''
        const turns = events.filter((event) => event.type === 'turn/end').length
        if (reason && reason.kind && reason.kind !== 'completed') {
          let detail = ''
          if (reason.kind === 'aborted') detail = reason.reason
          else if (reason.failure) {
            const failure = reason.failure
            detail = failure.message ?? failure.code ?? ''
            if (failure.code && failure.code !== failure.message) detail += ` [${failure.code}]`
            if (failure.status) detail += ` HTTP ${failure.status}`
          }
          if (!detail) detail = agentErrors.join('；') || JSON.stringify(reason).slice(0, 400)
          if (agentErrors.length) detail = `${detail}｜agent/error: ${agentErrors.join(' | ')}`
          finish({ ok: false, text: output, error: `回合结束于 ${reason.kind}：${detail}`, turns })
          return
        }
        finish({ ok: Boolean(output), text: output, error: output ? '' : '会话没有产出文本', turns })
      })
    })
  }


  /** Drop one chat's session (used when the mapping or model changes). */
  async dispose(chatKey) {
    const entry = this.sessions.get(chatKey)
    if (!entry) return false
    this.sessions.delete(chatKey)
    try {
      await entry.handle.dispose()
    } catch {}
    return true
  }

  /** 重建所有已注册的聊天（记忆总开关切换后用）：下一个回合按新配置注册工具。 */
  async invalidateAll() {
    const keys = [...this.sessions.keys()]
    const results = []
    for (const key of keys) results.push({ key, disposed: await this.dispose(key) })
    return results
  }

  /**
   * 重建一个聊天的 Agent：system prompt 那一节只在建 Agent 时注册，改完提示词必须重来一次。
   *
   * 用同一个 DSH 会话 id 续（storedFor 会找回磁盘上的会话），聊天历史不丢。
   */
  async rebuild(chatKey, options = {}) {
    const key = String(chatKey ?? '')
    if (!key) throw new Error('缺少 chatKey')
    await this.dispose(key)
    return this.ensureAgent(key, {
      provider: options.provider,
      model: options.model,
      setup: this.personaSetup(options.persona ?? '', options.systemPrompt ?? ''),
    })
  }

  /** Snapshot for the settings page: live bindings plus what is stored on disk. */
  inventory() {
    const registry = this.registry()
    const live = [...this.sessions.values()].map((entry) => ({
      chatKey: entry.chatKey,
      sessionId: entry.sessionId,
      busy: Boolean(entry.busy),
    }))
    return {
      registry: { ...registry },
      live,
      stored: listStoredSessions(),
      root: sessionsRoot(),
    }
  }


  /**
   * 磁盘上不属于任何已登记聊天的 QQ 会话（只读，不删）。
   *
   * 保护集 = registry 里所有登记 id（连同 `-gN` / `-rN` 世代）+ 活着的 entry。
   * 前缀对得上任何已登记 id 的磁盘会话都算「有主」，绝不删登记行。
   */
  orphanIds() {
    const registered = Object.values(this.registry()).filter((id) => typeof id === "string" && id);
    const live = [...this.sessions.values()].map((entry) => entry.sessionId);
    const protectedIds = new Set(live);
    for (const id of registered) protectedIds.add(id);
    return listStoredSessions(`${SESSION_PREFIX}-`, process.env.DSH_HOME)
      .map((entry) => entry.sessionId)
      .filter((sessionId) => (registered.some((plain) => sessionId === plain || sessionId.startsWith(`${plain}-`)) ? false : !protectedIds.has(sessionId)));
  }

  /**
   * 清理孤儿会话：只删「前缀对不上任何已登记聊天」的当前项目会话目录。
   *
   * 语义与旧 keepOnly 完全不同：绝不 dispose 其它聊天的 agent、绝不删登记行；
   * dryRun 默认 true，先给预览，人确认后才落盘。
   */
  async sweepOrphans({ dryRun = true, deleteFiles = true } = {}) {
    const stored = listStoredSessions(`${SESSION_PREFIX}-`, process.env.DSH_HOME).map((entry) => entry.sessionId);
    const orphanSet = new Set(this.orphanIds());
    const orphans = stored.filter((sessionId) => orphanSet.has(sessionId));
    const kept = stored.filter((sessionId) => !orphanSet.has(sessionId));
    const removed = [];
    const failed = [];
    if (!dryRun) {
      for (const sessionId of orphans) {
        let hit = false;
        for (const entry of listStoredSessions("", process.env.DSH_HOME)) {
          if (entry.sessionId !== sessionId) continue;
          try {
            if (deleteFiles) fs.rmSync(entry.dir, { recursive: true, force: true });
            hit = true;
          } catch (error) {
            failed.push(`${sessionId}：${error?.message ?? error}`);
          }
        }
        if (hit) removed.push(sessionId);
      }
    }
    const registered = Object.keys(this.registry()).length;
    this.log("info", dryRun
      ? `孤儿会话预览：登记 ${registered} 个聊天、磁盘 ${stored.length} 个 QQ 会话、孤儿 ${orphans.length} 个（没有删除任何东西）`
      : `清理孤儿会话：删除 ${removed.length} 个、保留 ${kept.length} 个${failed.length ? `、失败 ${failed.length} 个` : ""}`);
    return { kept, orphans, removed, failed, dryRun: Boolean(dryRun), deleteFiles: Boolean(deleteFiles) };
  }

  /** 旧接口名保留：语义已改为「只清孤儿」，且默认先预览。 */
  async keepOnly() {
    return this.sweepOrphans({ dryRun: true });
  }

  /** The plain (registry) id currently bound to one chat. */
  boundId(chatKey) {    const entry = this.sessions.get(chatKey)
    if (entry) return entry.sessionId
    const plain = this.registry()[chatKey]
    if (!plain) return ''
    // A recovered binding may point at an exact generation (for example the
    // original long session after a migration repair). Do not append another
    // `-gN` on top of it.
    const suffix = this.generation() > 0 && !/-g\d+$/.test(plain) ? `-g${this.generation()}` : ''
    return plain + suffix
  }

  async purge({ ids = [], prefix = '', ungrouped = false, cwdIncludes = '', keep = [], dryRun = true, deleteFiles = true } = {}) {
    const agents = this.getAgents()
    const current = String(agents?.currentInitiator?.()?.id ?? '')
    const wanted = new Set(ids)
    const stored = listStoredSessions('', process.env.DSH_HOME)
    let catalog = []
    let catalogOk = true
    const controller = this.getSessionController()
    if (controller?.list) {
      try {
        const value = await controller.list({}, AbortSignal.timeout(15_000))
        catalog = (value?.items ?? []).map((item) => ({
          sessionId: String(item.sessionId ?? ''),
          cwd: item.cwd ?? '',
          blank: Boolean(item.blank),
          running: Boolean(item.running),
          agentAvailable: Boolean(item.agentAvailable),
        }))
      } catch (error) {
        catalogOk = false
        this.log('warn', `读取会话列表失败：${error?.message ?? error}`)
      }
    } else {
      catalogOk = false
    }
    const matches = new Set()
    const ignored = []
    const owned = (sessionId) => String(sessionId || '').startsWith(`${SESSION_PREFIX}-`)
    const consider = (sessionId) => {
      if (!sessionId || !owned(sessionId)) return false
      matches.add(sessionId)
      return true
    }
    for (const sessionId of wanted) {
      if (!consider(sessionId) && sessionId) ignored.push(sessionId)
    }
    for (const entry of catalog) if (entry.sessionId) {
      if (prefix && entry.sessionId.startsWith(prefix)) consider(entry.sessionId)
      if (ungrouped && !entry.cwd) consider(entry.sessionId)
      if (cwdIncludes && String(entry.cwd || '').includes(cwdIncludes)) consider(entry.sessionId)
    }
    // A session directory on disk carries no cwd, so `cwdIncludes` can only match
    // through the catalog above; prefix matching works for both sources.
    for (const entry of stored) {
      if (prefix && entry.sessionId.startsWith(prefix)) consider(entry.sessionId)
    }
    if (!prefix && !ungrouped && !cwdIncludes && wanted.size === 0) {
      return { matched: 0, removed: [], failed: [], skipped: [], ignored, dryRun, refused: '没有指定要清空的会话（需要 ids / prefix / ungrouped / cwdIncludes）' }
    }
    if (!dryRun && !catalogOk) {
      return { matched: matches.size, removed: [], failed: [], skipped: [...matches], ignored, dryRun, refused: '无法读取会话列表，不能确认哪些会话仍在运行；未删除任何会话，请先预览' }
    }
    const keepSet = new Set(keep.map(String).filter(Boolean))
    const activeIds = new Set(
      catalog.filter((entry) => entry.running || entry.agentAvailable).map((entry) => entry.sessionId),
    )
    for (const entry of this.sessions.values()) {
      if (entry.sessionId) activeIds.add(entry.sessionId)
      if (entry.plainId) activeIds.add(entry.plainId)
    }
    const removed = []
    const failed = []
    const skipped = []
    const memoryOnly = []
    for (const sessionId of matches) {
      if (sessionId === current || keepSet.has(sessionId) || activeIds.has(sessionId)) {
        skipped.push(sessionId)
        continue
      }
      if (dryRun) {
        removed.push(sessionId)
        continue
      }
      // Release our own agent first so its write handle does not keep the files busy.
      for (const [chatKey, entry] of [...this.sessions.entries()]) {
        if (entry.sessionId !== sessionId && entry.plainId !== sessionId) continue
        await this.disposeEntry(chatKey)
      }
      if (!deleteFiles) {
        removed.push(sessionId)
        continue
      }
      let hit = false
      for (const entry of listStoredSessions('', process.env.DSH_HOME)) {
        if (entry.sessionId !== sessionId) continue
        try {
          fs.rmSync(entry.dir, { recursive: true, force: true })
          hit = true
        } catch (error) {
          failed.push(`${sessionId}：${error?.message ?? error}`)
        }
      }
      if (hit) removed.push(sessionId)
      // Still listed by the Harness but gone from disk: a live agent left behind by
      // an older plugin instance. Only a Harness restart drops it.
      else if (!failed.some((line) => line.startsWith(sessionId))) memoryOnly.push(sessionId)
    }
    this.log('info', `清空会话：匹配 ${matches.size} 个，删除 ${removed.length} 个${memoryOnly.length ? `，内存残留 ${memoryOnly.length} 个（要重启 DSH 才会消失）` : ''}${skipped.length ? `，跳过活动/受保护会话 ${skipped.length} 个` : ''}${ignored.length ? `，忽略非本插件会话 ${ignored.length} 个` : ''}${failed.length ? `，失败 ${failed.length} 个` : ''}`)
    return { matched: matches.size, removed, failed, skipped, ignored, memoryOnly, dryRun, current, keep: [...keepSet] }
  }

  async disposeEntry(chatKey, { forget = true } = {}) {
    const entry = this.sessions.get(chatKey)
    if (!entry) return false
    this.sessions.delete(chatKey)
    try {
      await entry.handle?.dispose?.()
    } catch (error) {
      this.log('warn', `释放会话 ${entry.sessionId} 失败：${error?.message ?? error}`)
    }
    // 插件卸载时只是放手，不能忘掉绑定：否则下次激活会「沿用最新会话」，
    // 把轮换后的 `-rN` 弄丢（之前每次重载都退回到老会话，就是这个原因）。
    const registry = this.registry()
    if (forget && registry[chatKey] === entry.plainId) {
      delete registry[chatKey]
      try {
        this.store?.saveState?.()
      } catch {}
    }
    return true
  }

  async disposeAll() {
    // 只释放句柄，保留 registry 绑定（重载后接着用同一个会话）。
    const keys = [...this.sessions.keys()]
    let disposed = 0
    for (const key of keys) {
      if (await this.disposeEntry(key, { forget: false })) disposed += 1
    }
    return disposed
  }

  async reset({ deleteFiles = true } = {}) {
    const disposed = await this.disposeAll()
    const registry = this.registry()
    const bound = Object.keys(registry).length
    for (const key of Object.keys(registry)) delete registry[key]
    this.queue.clear()
    this.creating.clear()
    // New sessions must not reuse an identity a lingering agent may still hold.
    const generation = this.bumpGeneration()
    let removed = 0
    const failed = []
    if (deleteFiles) {
      for (const item of listStoredSessions()) {
        try {
          fs.rmSync(item.dir, { recursive: true, force: true })
          removed += 1
        } catch (error) {
          failed.push(`${item.sessionId}: ${error?.message ?? error}`)
        }
      }
    }
    try {
      this.store?.saveState?.()
    } catch {}
    this.log('info', `已清空 QQ 会话：释放 ${disposed} 个连接、删除 ${removed} 个会话目录${bound ? `（原绑定 ${bound} 个）` : ''}，新会话代号 g${generation}`)
    if (failed.length) this.log('warn', `有会话目录没删掉：${failed.slice(0, 3).join('；')}`)
    return { disposed, removed, bound, failed, generation }
  }
}
