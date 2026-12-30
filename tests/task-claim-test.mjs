/**
 * 2.6.41：定时任务先占坑再跑。
 * 事故：11-28 20:00 热点资讯播了两遍 —— 一次任务要二十多秒，
 * 跑完才写 lastRunKey，于是下一个 20 秒 tick 又跑了一遍。
 */
import { ChatEngine } from '../lib/engine.js'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`PASS ${name}`) }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

const baseConfig = () => ({
  enabled: true,
  qqnt: { pollMs: 1000 },
  talk: {},
  auto: { burstMax: 8, burstGapMinMs: 10, burstGapMaxMs: 20, longGapProbability: 0, maxReplyChars: 300 },
  sticker: { enabled: false },
  persona: { name: '鱼鱼' },
  proactive: { enabled: false },
  debug: { dryRun: false },
  model: {},
  quiet: { enabled: false, peak: { enabled: false }, slots: [] },
  access: { allowAll: true },
  tasks: [{ id: 't-slow', label: '慢任务', time: '20:00', days: [], prompt: '播报热点', enabled: true, target: '' }],
})

const makeStore = () => ({
  dir: process.cwd(),
  state: { chats: {}, tasks: {}, stats: {}, bot: { selfId: '1' } },
  config: baseConfig(),
  chatState(key) { return (this.state.chats[key] ??= { messages: [] }) },
  saveState() {},
  patchConfig() {},
  saveConfig() {},
  publicConfig() { return this.config },
  log() {},
  bumpStat() {},
  touchChat() {},
  taskState(id) {
    const entry = this.state.tasks?.[id]
    if (!entry) return { lastRunKey: '', lastRunAt: 0, runs: 0, lastManualAt: 0 }
    return { lastRunKey: entry.lastRunKey ?? '', lastRunAt: entry.lastRunAt ?? 0, runs: entry.runs ?? 0, lastManualAt: entry.lastManualAt ?? 0 }
  },
  claimTaskRun(id, runKey) {
    const entry = this.taskState(id)
    this.state.tasks[id] = { lastRunKey: String(runKey), lastRunAt: Date.now(), runs: entry.runs, lastManualAt: entry.lastManualAt }
  },
  noteTaskRun(id, runKey) {
    const entry = this.taskState(id)
    this.state.tasks[id] = { lastRunKey: String(runKey), lastRunAt: Date.now(), runs: entry.runs + 1, lastManualAt: entry.lastManualAt }
  },
  clearTaskRun(id) {
    const entry = this.taskState(id)
    this.state.tasks[id] = { lastRunKey: '', lastRunAt: entry.lastRunAt, runs: entry.runs, lastManualAt: entry.lastManualAt }
  },
  noteTaskManual() {},
})

const slot = new Date('2026-11-28T20:00:05')
const store = makeStore()
const engine = new ChatEngine({ store, log: () => {} })
engine.client = { status: () => ({ running: true, connected: true, chat: '示例群', chatKind: 'group' }), switchTo: async () => true }
let runs = 0
engine.runTask = async (task, options) => {
  runs += 1
  // 模拟「跑二十多秒」：期间调度 tick 会看到 lastRunKey 已经被占住了。
  await new Promise((resolve) => setTimeout(resolve, 120))
  store.noteTaskRun(task.id, options.runKey)
  return { ok: true, sent: 1 }
}

const first = await engine.runDueTasks(slot)
check('第一次 tick 会跑', runs === 1, String(runs))
check('第一次结果里带任务', first.length === 1, String(first.length))

const second = await engine.runDueTasks(new Date('2026-11-28T20:00:25'))
check('同一档第二次 tick 不再跑', runs === 1, String(runs))
check('第二次结果为空', second.length === 0, String(second.length))
check('runs 只加一次', store.taskState('t-slow').runs === 1, String(store.taskState('t-slow').runs))

// 并发保护：任务还在跑的时候，就算 lastRunKey 被清掉也不会开第二份
const store2 = makeStore()
const engine2 = new ChatEngine({ store: store2, log: () => {} })
engine2.client = { status: () => ({ running: true, connected: true, chat: '示例群', chatKind: 'group' }), switchTo: async () => true }
let runs2 = 0
engine2.runTask = async () => {
  runs2 += 1
  await new Promise((resolve) => setTimeout(resolve, 200))
  return { ok: false, error: '假装失败' }
}
const p = engine2.runDueTasks(slot)
const p2 = engine2.runDueTasks(new Date('2026-11-28T20:00:26'))
await Promise.all([p, p2])
check('同一任务不会并发跑两份', runs2 === 1, String(runs2))

// 失败要放开坑位，补跑窗口内还能再来
const store3 = makeStore()
const engine3 = new ChatEngine({ store: store3, log: () => {} })
engine3.client = { status: () => ({ running: true, connected: true, chat: '示例群', chatKind: 'group' }), switchTo: async () => true }
let runs3 = 0
engine3.runTask = async () => { runs3 += 1; return { ok: false, error: '没网' } }
await engine3.runDueTasks(slot)
check('失败后坑位被放开', store3.taskState('t-slow').lastRunKey === '', store3.taskState('t-slow').lastRunKey)
const again = await engine3.runDueTasks(new Date('2026-11-28T20:00:40'))
check('放开后还能补跑一次', runs3 === 2, String(runs3))
check('补跑产生了结果', again.length === 1, String(again.length))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)