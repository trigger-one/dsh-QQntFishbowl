/**
 * 对方明确说晚安/拜拜时，qq_sleep 免等观望；
 * 否则仍必须累计观望次数或空等超时（硬规则不放）。
 */
import { ChatEngine, saysGoodnight } from '../lib/engine.js'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`PASS ${name}`) }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

check('识别「晚安鱼鱼」', saysGoodnight('晚安鱼鱼') === '晚安')
check('识别「好，睡觉去了，晚安鱼鱼」', Boolean(saysGoodnight('好，睡觉去了，晚安鱼鱼')))
check('识别「拜拜」', Boolean(saysGoodnight('拜拜')))
check('识别「不聊了，下次再聊」', Boolean(saysGoodnight('不聊了，下次再聊')))
check('不误伤「晚安这个词挺土的」', saysGoodnight('晚安这个词挺土的') === '晚安')
check('不误伤普通聊天', saysGoodnight('今天吃了吗') === '')

const store = {
  dir: process.cwd(),
  state: { chats: {}, tasks: {}, stats: {}, bot: { selfId: '1' } },
  config: {
    enabled: true,
    qqnt: { pollMs: 1000 },
    talk: { preSleepWaitMs: 60000, turnTimeoutMs: 600000 },
    auto: { burstMax: 8, burstGapMinMs: 10, burstGapMaxMs: 20, longGapProbability: 0, maxReplyChars: 300 },
    sticker: { enabled: false },
    persona: { name: '鱼鱼' },
    proactive: { enabled: false },
    debug: { dryRun: false },
    model: {},
    quiet: { enabled: false, peak: { enabled: false }, slots: [] },
    access: { allowAll: true },
  },
  chatState(key) { return (this.state.chats[key] ??= { messages: [] }) },
  saveState() {},
  patchConfig() {},
  saveConfig() {},
  publicConfig() { return this.config },
  log() {},
  bumpStat() {},
  touchChat() {},
}

const key = 'p:好友甲'
const engine = new ChatEngine({ store, log: () => {} })
const chat = engine.chatState(key)
const live = engine.liveState(key)
live.startedAt = Date.now() - 60_000
chat.messages.push({ fromSelf: false, nickname: '好友甲', text: '我去睡了，晚安鱼鱼', receivedAt: Date.now() - 30_000 })

const allowed = await engine.sleepInTurn({ reason: '对方睡了' }, key)
check('说了晚安就能直接退场', allowed.ok === true && allowed.sleeping === true, JSON.stringify(allowed))
check('退场后 phase=sleep', chat.phase === 'sleep', String(chat.phase))
check('写了已读游标', Number.isFinite(allowed.readThroughSeq), String(allowed.readThroughSeq))

const key2 = 'p:另一个人'
const engine2 = new ChatEngine({ store, log: () => {} })
const chat2 = engine2.chatState(key2)
engine2.liveState(key2).startedAt = Date.now() - 60_000
chat2.messages.push({ fromSelf: false, nickname: '另一个', text: '今天天气不错', receivedAt: Date.now() - 30_000 })
const refused = await engine2.sleepInTurn({ reason: '想睡' }, key2)
check('没晚安就仍然不许走', refused.ok === false && refused.needObserve === true, JSON.stringify(refused))
check('拒绝文案提到可以免等', /晚安/u.test(String(refused.error)), String(refused.error))

const key3 = 'p:观察完'
const engine3 = new ChatEngine({ store, log: () => {} })
const chat3 = engine3.chatState(key3)
engine3.liveState(key3).startedAt = Date.now() - 60_000
engine3.liveState(key3).observations = 3
chat3.messages.push({ fromSelf: false, nickname: 'x', text: '今天天气不错', receivedAt: Date.now() - 30_000 })
const ok3 = await engine3.sleepInTurn({}, key3)
check('正常观察够也能走', ok3.ok === true, JSON.stringify(ok3))

const key4 = 'p:旧消息'
const engine4 = new ChatEngine({ store, log: () => {} })
const chat4 = engine4.chatState(key4)
engine4.liveState(key4).startedAt = Date.now() - 10_000
chat4.messages.push({ fromSelf: false, nickname: 'x', text: '晚安', receivedAt: Date.now() - 3_600_000 })
const refused4 = await engine4.sleepInTurn({}, key4)
check('上一轮的晚安不算', refused4.ok === false, JSON.stringify(refused4))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
