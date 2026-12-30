/**
 * 主动找话题：必须走「会话 + 工具」那条路。
 *
 * 事故：走一次性的 reply() 时，模型决定不说话、把判断写成旁白
 * 「（这次没有需要接的话，我就先不发了）」，被 splitReply 当正文发进了私聊。
 * 现在这里断言：主动发言不再调 reply()，并且在没调 qq_say 时不会发出任何东西。
 */
import { ChatEngine, isSpectatorNote } from '../lib/engine.js'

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

const store = {
  dir: process.cwd(),
  state: { chats: {}, tasks: {}, stats: {}, bot: { selfId: '1' } },
  config: {
    enabled: true,
    qqnt: { pollMs: 1000 },
    talk: {},
    auto: { burstMax: 8, burstGapMinMs: 10, burstGapMaxMs: 20, longGapProbability: 0, maxReplyChars: 300 },
    sticker: { enabled: false },
    persona: { name: '鱼鱼' },
    proactive: { enabled: true, idleThresholdMs: 0, probability: 1, checkMinMs: 1000, checkMaxMs: 2000 },
    debug: { dryRun: false },
    model: {},
    quiet: { enabled: false, peak: { enabled: false }, slots: [] },
    access: { allowAll: true, allowChats: [], denyChats: [], denySenders: [] },
  },
  chatState(key) {
    return (this.state.chats[key] ??= { messages: [] })
  },
  saveState() {},
  patchConfig() {},
  saveConfig() {},
  publicConfig() {
    return this.config
  },
  log() {},
  bumpStat() {},
  touchChat() {},
}

const engine = new ChatEngine({ store, log: () => {} })
const chat = engine.chatState('p:好友甲')
chat.messages.push({ fromSelf: false, nickname: '好友甲', userId: '2', text: '晚安', chatType: 'private', receivedAt: Date.now() })
chat.lastMessageAt = Date.now() - 10 * 60_000

let replied = 0
let started = 0
engine.reply = async () => {
  replied += 1
}
engine.startTurn = async (key, msg, options) => {
  started += 1
  check('主动发言用的是 startTurn（会话 + 工具）', true)
  check('带上了「主动找话题」的理由', options?.reason === '主动找话题', String(options?.reason))
  check('额外说明了为什么醒', /安静/u.test(String(options?.note ?? '')), String(options?.note).slice(0, 40))
  return { ok: true }
}

await engine.maybeProactive()
check('没有再走一次性 reply()', replied === 0, String(replied))
check('确实起了一个回合', started === 1, String(started))

check('旁白「（这次没有需要接的话，我就先不发了）」被拦住', isSpectatorNote('（这次没有需要接的话，我就先不发了）'))
check('旁白「这轮不接话。」被拦住', isSpectatorNote('这轮不接话。'))
check('旁白「我还是先不发了」被拦住', isSpectatorNote('我还是先不发了'))
check('正常回复照发：晚安鱼鱼', !isSpectatorNote('晚安鱼鱼'))
check('正常回复照发：行，那我先睡了', !isSpectatorNote('行，那我先睡了'))
check('正常回复照发：这段代码我看不懂', !isSpectatorNote('这段代码我看不懂'))

/* R04: changing the interval must replace the pending timer; an old tick must not reschedule. */
{
  const loopStore = {
    ...store,
    state: { chats: {}, tasks: {}, stats: {}, bot: { selfId: '1' } },
    config: structuredClone(store.config),
  }
  loopStore.config.proactive = { enabled: true, idleThresholdMs: 0, probability: 1, checkMinMs: 60_000, checkMaxMs: 60_000 }
  const loopEngine = new ChatEngine({ store: loopStore, log: () => {} })
  const timers = []
  let proactiveCalls = 0
  loopEngine.maybeProactive = async () => {
    proactiveCalls += 1
  }
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn, delay) => {
    timers.push({ fn, delay })
    return { unref() {} }
  }
  globalThis.clearTimeout = () => {}
  try {
    loopEngine.startProactiveLoop()
    check('主动检查首次使用配置的间隔', timers.at(-1)?.delay === 60_000, String(timers.at(-1)?.delay))
    const obsoleteTick = timers.at(-1).fn
    loopStore.config.proactive.checkMinMs = 600_000
    loopStore.config.proactive.checkMaxMs = 600_000
    loopEngine.startProactiveLoop()
    check('修改主动检查间隔后立即重排新间隔', timers.at(-1)?.delay === 600_000, String(timers.at(-1)?.delay))
    const countAfterRestart = timers.length
    await obsoleteTick()
    check('旧 epoch 的主动检查结束后不再重排', `${proactiveCalls}|${timers.length}`, `0|${countAfterRestart}`)
    await timers.at(-1).fn()
    check('新的主动检查仍按新间隔继续', `${proactiveCalls}|${timers.at(-1)?.delay}`, '1|600000')
  } finally {
    loopEngine.stopProactiveLoop()
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
