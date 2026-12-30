/**
 * 轻量记忆：一轮结束后给它写一句摘要，写进 chats/<会话>.idx.json 的 summary 字段。
 *
 * 断言四件事：
 * 1. 收尾触发摘要 → 索引里出现 summary，且幂等（第二次不再调模型）；
 * 2. 空轮 / 没到最小句数 / 关闭开关 / 每小时上限 0 时不写；
 * 3. 模型回 JSON、回纯文本、回超长、直接抛错 四种情况都能收场（截断 / 降级 / 记 summaryError）；
 * 4. 触发点顺手回填两轮历史空白，且 qq_history_index / qq_history_search 都能带出摘要。
 */
import { ChatEngine, extractSummaryJson } from '../lib/engine.js'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}${detail ? `  — ${detail}` : ''}`)
  }
}

const CHAT = 'g:测试群'

function makeStore({ episodes = {}, rows = [], memory = {} } = {}) {
  const index = new Map(Object.entries(episodes).map(([key, value]) => [Number(key), { episode: Number(key), ...value }]))
  const patches = []
  const store = {
    patches,
    dir: process.cwd(),
    state: { chats: {}, tasks: {}, stats: {}, bot: { selfId: '1' }, episodes: {} },
    config: {
      enabled: true,
      qqnt: { pollMs: 1000 },
      persona: { name: '鱼鱼' },
      talk: { preSleepWaitMs: 300000, muteKeywords: [], maxRounds: 3 },
      auto: { burstMax: 8, burstGapMinMs: 10, burstGapMaxMs: 20, longGapProbability: 0, maxReplyChars: 300 },
      model: { temperature: 0.7, maxTokens: 200, maxRequestBytes: 0 },
      sticker: { enabled: false },
      proactive: { enabled: false },
      quiet: { enabled: false, peak: { enabled: false }, slots: [] },
      memory: { enabled: true, summaryMaxChars: 150, summaryMinReplies: 1, summaryMaxRows: 60, summaryMaxPerHour: 20, summaryBackfill: 2, ...memory },
      debug: { dryRun: false },
    },
    episodeList(_chatKey, { last } = {}) {
      const all = [...index.values()].sort((a, b) => a.episode - b.episode)
      return last && last > 0 ? all.slice(-last) : all
    },
    episodeText(_chatKey, { from, to } = {}) {
      const lo = Number(from)
      const hi = Number(to ?? from)
      return rows.filter((row) => Number(row.episode) >= lo && Number(row.episode) <= hi)
    },
    patchEpisode(_chatKey, episode, patch) {
      const current = index.get(Number(episode))
      patches.push({ episode: Number(episode), patch })
      if (!current) return null
      Object.assign(current, patch)
      return current
    },
    searchChatLog(_chatKey, { query = '', limit = 8 } = {}) {
      return rows.filter((row) => String(row.text ?? '').includes(query)).slice(0, limit)
    },
    entry(episode) {
      return index.get(Number(episode))
    },
  }
  return store
}

function makeEngine(store, reply) {
  const engine = new ChatEngine({ store, log: () => {}, getLlm: () => null })
  engine.calls = []
  engine.complete = async (system, prompt) => {
    engine.calls.push({ system, prompt })
    return typeof reply === 'function' ? reply(system, prompt) : reply
  }
  return engine
}

const rowsFor = (episode, count = 3) =>
  Array.from({ length: count }, (_, index) => index).flatMap((index) => [
    { episode, dir: 'in', name: '好友甲', text: `第 ${episode} 轮第 ${index + 1} 句` },
    { episode, dir: 'out', name: '鱼鱼', text: '嗯嗯' },
  ])

/* ---------------------------------------------------------------- 1. 正常写摘要 */
{
  const store = makeStore({
    episodes: { 3: { replies: 3, speakers: ['好友甲'], wakeAt: 1, sleepAt: 2 } },
    rows: rowsFor(3),
  })
  const engine = makeEngine(store, '{"summary":"聊了显卡价格，鱼鱼报了 4060 的市价"}')
  await engine.summarizeEpisode(CHAT, 3)
  const entry = store.entry(3)
  check('写入了摘要', entry.summary === '聊了显卡价格，鱼鱼报了 4060 的市价', entry.summary)
  check('摘要模型/行数落盘', entry.summaryModel.includes('/') || entry.summaryModel === '', entry.summaryModel)
  check('摘要调用只发生一次', engine.calls.length === 1, String(engine.calls.length))
  check('提示词里带了聊天原文', engine.calls[0].prompt.includes('第 3 轮第 1 句'))
  check('提示词写明 150 字上限', engine.calls[0].system.includes('150'))

  await engine.summarizeEpisode(CHAT, 3)
  check('已有摘要不再重复生成', engine.calls.length === 1, String(engine.calls.length))
}

/* ---------------------------------------------------------------- 2. 各种跳过 */
{
  const store = makeStore({
    episodes: { 1: { replies: 0, empty: true }, 2: { replies: 1 } },
    rows: rowsFor(1, 0).concat(rowsFor(2, 1)),
  })
  const engine = makeEngine(store, '{"summary":"不该生成"}')
  await engine.summarizeEpisode(CHAT, 1)
  check('空轮不生成摘要', !store.entry(1).summary && engine.calls.length === 0)
}
{
  const store = makeStore({
    episodes: { 2: { replies: 0 } },
    rows: rowsFor(2),
    memory: { summaryMinReplies: 2 },
  })
  const engine = makeEngine(store, '{"summary":"不该生成"}')
  await engine.summarizeEpisode(CHAT, 2)
  check('没到最小句数不生成', !store.entry(2).summary && engine.calls.length === 0)
}
{
  const store = makeStore({
    episodes: { 2: { replies: 2 } },
    rows: rowsFor(2),
    memory: { enabled: false },
  })
  const engine = makeEngine(store, '{"summary":"不该生成"}')
  await engine.summarizeEpisode(CHAT, 2)
  check('关闭开关不生成', !store.entry(2).summary && engine.calls.length === 0)
}
{
  const store = makeStore({
    episodes: { 2: { replies: 2 } },
    rows: rowsFor(2),
    memory: { summaryMaxPerHour: 0 },
  })
  const engine = makeEngine(store, '{"summary":"不该生成"}')
  await engine.summarizeEpisode(CHAT, 2)
  check('每小时上限 0 时不生成', !store.entry(2).summary && engine.calls.length === 0)
}

/* ---------------------------------------------------------------- 3. 输出形态 */
{
  const long = '很'.repeat(400)
  const store = makeStore({ episodes: { 5: { replies: 2 } }, rows: rowsFor(5) })
  const engine = makeEngine(store, JSON.stringify({ summary: long }))
  await engine.summarizeEpisode(CHAT, 5)
  const entry = store.entry(5)
  check('超长摘要被截到上限', entry.summary.length === 150, String(entry.summary.length))
  check('截断后带省略号', entry.summary.endsWith('…'))
  check('截断标记落盘', entry.summaryTruncated === true)
}
{
  const store = makeStore({ episodes: { 6: { replies: 2 } }, rows: rowsFor(6) })
  const engine = makeEngine(store, '摘要：聊了天气，说今天示例市下毛毛雨')
  await engine.summarizeEpisode(CHAT, 6)
  check('非 JSON 回答降级成整段', store.entry(6).summary === '聊了天气，说今天示例市下毛毛雨', store.entry(6).summary)
}
{
  const store = makeStore({ episodes: { 7: { replies: 2 } }, rows: rowsFor(7) })
  const engine = makeEngine(store, '```json\n{"summary":"包在代码块里也能取出来"}\n```')
  await engine.summarizeEpisode(CHAT, 7)
  check('代码块里的 JSON 能解析', store.entry(7).summary === '包在代码块里也能取出来', store.entry(7).summary)
}
{
  const store = makeStore({ episodes: { 8: { replies: 2 } }, rows: rowsFor(8) })
  const engine = makeEngine(store, () => {
    throw new Error('模型挂了')
  })
  await engine.summarizeEpisode(CHAT, 8)
  const entry = store.entry(8)
  check('失败时记 summaryError', String(entry.summaryError ?? '').includes('模型挂了'), entry.summaryError)
  check('失败时不写 summary', !entry.summary)
}
{
  const store = makeStore({ episodes: { 9: { replies: 2 } }, rows: rowsFor(9) })
  const engine = makeEngine(store, '   ')
  await engine.summarizeEpisode(CHAT, 9)
  check('空回答记 summaryError', String(store.entry(9).summaryError ?? '').includes('没有返回内容'), store.entry(9).summaryError)
}

/* ---------------------------------------------------------------- 4. 回填两轮空白 */
{
  const episodes = {}
  const rows = []
  for (let index = 1; index <= 6; index += 1) {
    episodes[index] = { replies: 2, empty: false }
    rows.push(...rowsFor(index, 1))
  }
  episodes[1].summary = '早就写过'
  const store = makeStore({ episodes, rows })
  let counter = 0
  const engine = makeEngine(store, () => JSON.stringify({ summary: `补的第 ${++counter} 段` }))
  const result = await engine.backfillBlankSummaries(CHAT, 2)
  check('回填两轮', result.filled === 2, String(result.filled))
  check('回填的是最近的空白轮（第 5、6 轮）', result.episodes.map((item) => item.episode).join(',') === '5,6', JSON.stringify(result.episodes))
  check('已写过的不重复', store.entry(1).summary === '早就写过')
  check('更老的空白还没补', !store.entry(2).summary)
}

/* ---------------------------------------------------------------- 5. 检索与目录带摘要 */
{
  const rows = [
    { episode: 12, dir: 'in', name: '好友甲', text: '显卡现在多少钱', ts: 1 },
    { episode: 12, dir: 'out', name: '鱼鱼', text: '4060 大概 2400 到 2700', ts: 2 },
  ]
  const store = makeStore({ episodes: { 12: { replies: 1, summary: '聊显卡价格' } }, rows })
  const engine = makeEngine(store, '{}')
  const search = engine.historySearch({ chatKey: CHAT, query: '显卡', limit: 5 })
  check('搜索结果带出摘要', search.hits[0]?.summary === '聊显卡价格', JSON.stringify(search.hits[0]))
  const index = engine.historyIndex({ chatKey: CHAT, last: 5 })
  check('轮次目录带出摘要', index.episodes[0]?.summary === '聊显卡价格', JSON.stringify(index.episodes[0]))
}

/* ---------------------------------------------------------------- 6. 纯函数 */
{
  check('extractSummaryJson 解 JSON', extractSummaryJson('{"summary":"你好"}') === '你好')
  check('extractSummaryJson 解中文键', extractSummaryJson('{"摘要":"你好"}') === '你好')
  check('extractSummaryJson 退回纯文本', extractSummaryJson('聊了天气') === '聊了天气')
  check('extractSummaryJson 空输入', extractSummaryJson('') === '')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
