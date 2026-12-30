/**
 * 联网搜索的「借身份」逻辑：Harness 只在「调用带发起者会话」时才用账号登录态，
 * 否则退回 API Key（此号环境里那把 key 是失效的，会 401）。
 *
 * 关键约定：**只复用已经存在的 DSH 会话，不为了搜索新建会话**。会话是「真的聊过天」
 * 才有的东西；一个会话都没有时，搜索失败是符合预期的行为，不是 bug。
 */

import { ChatEngine } from '../lib/engine.js'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const logs = []
const makeStore = () => ({
  dir: process.cwd(),
  state: { chats: {} },
  config: { qqnt: {}, talk: {}, sticker: {}, persona: { name: '鱼鱼' }, auto: {}, model: {} },
  chatState(key) {
    return (this.state.chats[key] ??= { messages: [] })
  },
  saveState() {},
  patchConfig() {},
  saveConfig() {},
  publicConfig() {
    return this.config
  },
  addLog() {},
})

/**
 * 假会话层：sessions 里放的就是「已经存在的会话」，测试会在每个用例里显式给出。
 * withInitiator 期间把 inside 置 true，模拟「有发起者」；ensureAgent 若被调用说明
 * 有人想为搜索新建会话——这正是要禁止的副作用，用例会断言它没被调用。
 */
const makeChat = ({ keys = [], agent = { id: 'fake-agent' } } = {}) => {
  const state = { inside: false, calls: 0, created: 0, wrapped: 0 }
  const sessions = new Map()
  for (const key of keys) sessions.set(key, { chatKey: key, agent, sessionId: `s-${key}` })
  return {
    state,
    sessions,
    existingAgent(key) {
      return sessions.get(key)?.agent ?? null
    },
    anyAgent() {
      for (const entry of sessions.values()) if (entry.agent) return entry.agent
      return null
    },
    async ensureAgent() {
      state.created += 1
      throw new Error('测试：不应该为搜索新建会话')
    },
    async withInitiator(job, key) {
      // 与真实实现一致：借不到 agent 就直接调用，不进入发起者边界。
      const entry = sessions.get(key) ?? sessions.values().next().value ?? null
      if (!entry?.agent) {
        state.calls += 1
        state.key = key
        return job()
      }
      state.inside = true
      state.calls += 1
      state.key = key
      try {
        return await job()
      } finally {
        state.inside = false
      }
    },
  }
}

const makeEngine = ({ chat, search }) => {
  const store = makeStore()
  const engine = new ChatEngine({ store, log: (level, text) => logs.push(`${level} ${text}`) })
  engine.getSessionChat = () => chat
  engine.getWeb = () => ({
    async search(request) {
      return search({ ...request, inside: chat?.state?.inside === true })
    },
  })
  engine.resolveModel = () => ({ provider: 'deepseek-account', model: 'deepseek-flash' })
  engine.client = { status: () => ({ chat: '', chatKind: '' }) }
  engine.currentChatKey = ''
  return engine
}

// 1) 这个聊天已有会话：复用它的身份去搜，不新建会话
{
  logs.length = 0
  const chat = makeChat({ keys: ['p:示例好友'] })
  const seen = []
  const engine = makeEngine({
    chat,
    search: (request) => {
      seen.push(request)
      return { content: '示例市今天多云，26 到 34 度', sources: [{ title: '天气网', snippet: '多云' }] }
    },
  })
  const found = await engine.lookup({ kind: 'weather', query: '示例市今天天气', chatKey: 'p:示例好友' })
  check('有会话时能拿到结果', found.text.includes('示例市'), JSON.stringify(found).slice(0, 80))
  check('搜索发生在发起者边界里', seen[0]?.inside === true)
  check('把模型路由一起传下去', seen[0]?.llmProvider === 'deepseek-account', String(seen[0]?.llmProvider))
  check('日志写明借了哪个会话', logs.some((line) => line.includes('借用会话「p:示例好友」')), logs.join(' / '))
  check('没有为搜索新建会话', chat.state.created === 0, String(chat.state.created))
}

// 2) 这个聊天没有会话，但别的聊天有：借那个（搜索不挑是哪个会话）
{
  logs.length = 0
  const chat = makeChat({ keys: ['g:示例群'] })
  const seen = []
  const engine = makeEngine({
    chat,
    search: (request) => {
      seen.push(request)
      return { content: '早间新闻若干', sources: [] }
    },
  })
  const found = await engine.lookup({ kind: 'news', query: '今日热点新闻', chatKey: 'p:示例好友' })
  check('借别的会话也能搜到', seen[0]?.inside === true && found.text.includes('新闻'))
  check('借别的会话时日志如实写', logs.some((line) => line.includes('借用会话')), logs.join(' / '))
  check('这种情况同样不新建会话', chat.state.created === 0)
}

// 3) 一个会话都没有：按预期退回直连，日志说清楚「不为搜索新建会话」
{
  logs.length = 0
  const chat = makeChat({ keys: [] })
  const seen = []
  const engine = makeEngine({
    chat,
    search: (request) => {
      seen.push(request)
      return { content: '', sources: [] }
    },
  })
  const found = await engine.lookup({ kind: 'lookup', query: '显卡价格', chatKey: 'p:示例好友' })
  check('没有会话时不报错崩溃，仍调用搜索', seen.length === 1)
  check('没有会话时不在发起者边界里', seen[0]?.inside === false)
  check('没有会话时搜索按预期失败', found.text === '' && Boolean(found.error), JSON.stringify(found).slice(0, 80))
  check('日志写明没有可借用会话', logs.some((line) => line.includes('没有可借用的会话')), logs.join(' / '))
  check('绝不为了搜索新建会话', chat.state.created === 0)
}

// 4) 完全没有会话层（会话服务不可用）：直连，日志说明
{
  logs.length = 0
  const seen = []
  const engine = makeEngine({
    chat: null,
    search: (request) => {
      seen.push(request)
      return { content: '直连也查到了', sources: [] }
    },
  })
  const found = await engine.lookup({ kind: 'lookup', query: '汇率', chatKey: 'p:示例好友' })
  check('没有会话层时仍尝试直连', seen.length === 1 && found.text.includes('直连'))
  check('没有会话层会记一条 info', logs.some((line) => line.includes('没有会话层可用')), logs.join(' / '))
}

// 5) 鉴权失败 -> 冷却 2 分钟；冷却期内跳过；force 能穿透
{
  logs.length = 0
  const chat = makeChat({ keys: ['p:示例好友'] })
  let attempts = 0
  const engine = makeEngine({
    chat,
    search: () => {
      attempts += 1
      throw new Error('DeepSeek API error (HTTP 401): Authentication Fails, Your api key: ****165d is invalid')
    },
  })
  const first = await engine.lookup({ kind: 'lookup', query: '天气', chatKey: 'p:示例好友' })
  check('401 时如实报错', first.text === '' && /401/.test(first.error), JSON.stringify(first).slice(0, 100))
  const coolMs = (engine.searchBrokenUntil ?? 0) - Date.now()
  check('冷却时间约 2 分钟', coolMs > 60_000 && coolMs <= 121_000, String(coolMs))
  const second = await engine.lookup({ kind: 'lookup', query: '天气', chatKey: 'p:示例好友' })
  check('冷却期内直接跳过，不再打接口', second.search?.skipped === true && attempts === 1, JSON.stringify(second.search))
  const forced = await engine.lookup({ kind: 'lookup', query: '天气', chatKey: 'p:示例好友', force: true })
  check('force 能穿透冷却', forced.search?.skipped !== true && attempts === 2)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
