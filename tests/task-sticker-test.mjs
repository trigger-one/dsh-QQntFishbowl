/**
 * 定时任务的表情包：
 *   1. 任务内容没提表情包 → 一张都不发；
 *   2. 提了、但没指定 → 按语境挑一张，且避开最近 30 分钟用过的；
 *   3. 提了、也写了指定 → 按「标题完全一致 → 前缀 → 包含」的确定顺序挑，同一任务每次挑到的都是同一张；
 *   4. 指定词搜不到 → 退回按语境挑，并留日志；
 *   5. 发送校验变慢时不重复补发。
 * Run: & $node task-sticker-test.mjs
 */
import { ChatEngine } from '../lib/engine.js'
import { defaultConfig } from '../lib/store.js'

const CANDIDATE = { hash: 'aaa111', title: '语境挑的', fp: 'fp-a', tags: [] }
const EXACT = { hash: 'mouyu99', title: '摸鱼', fp: 'fp-b', tags: ['摸鱼'] }
const FUZZY = { hash: 'fuzzy01', title: '今天摸鱼了', fp: 'fp-c', tags: ['摸鱼'] }
const OLD = { hash: 'old001', title: '旧图', fp: 'fp-d', tags: [], lastUsedAt: Date.now() - 60_000 }
const FRESH = { hash: 'new001', title: '新图', fp: 'fp-e', tags: [] }

function makeStore({ library = [] } = {}) {
  const config = defaultConfig()
  config.enabled = true
  config.access.allowAll = true
  config.persona.prompt = '你是鱼鱼，在 QQ 群聊天。'
  config.quiet.enabled = false
  config.sticker = { ...config.sticker, enabled: true, maxCandidates: 8, maxPerTurn: 5 }
  const entries = []
  const store = {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
    addLog(kind, text, extra = {}) {
      entries.push({ seq: entries.length + 1, kind, text, ...extra })
      return entries[entries.length - 1]
    },
    bumpStat() {},
    touchChat() {},
    recordUsage() {},
    saveState() {},
    appendChatLog() {
      return ''
    },
    noteTaskRun() {},
    noteTaskManual() {},
    listStickers: () => library,
    entries,
  }
  return store
}

function makeEngine(store, { dryRun = false, candidates = [CANDIDATE] } = {}) {
  store.config.debug.dryRun = dryRun
  const sent = []
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (...args) => store.addLog(...args),
  })
  engine.attachClient({
    connected: true,
    status: () => ({ connected: true, chat: '任务测试群', chatKind: 'group' }),
    sendText: async () => ({ ok: true }),
  })
  engine.taskBlocker = () => ''
  engine.lookup = async () => ({ text: '', query: '', error: '' })
  engine.chatState = () => ({ messages: [] })
  engine.generate = async () => ({ text: '早安' })
  engine.deliver = async (args) => ({ sent: args.parts.length, drilled: dryRun })
  engine.stickerCandidates = () => candidates
  engine.sendSticker = async (chatKey, sticker) => {
    sent.push(sticker)
    return true
  }
  return { engine, sent }
}

const task = (prompt) => ({ id: 'task-1', time: '07:00', label: '测试任务', prompt })

let failed = 0
function check(name, ok, detail = '') {
  if (ok) console.log(`PASS ${name}`)
  else {
    failed += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/* 1. 没提表情包：不发 */
{
  const store = makeStore()
  const { engine, sent } = makeEngine(store)
  await engine.runTask(task('每天七点发一句早安'))
  check('没提表情包就不发', sent.length === 0, JSON.stringify(sent))
}

/* 2. 提了、没指定：按语境挑 */
{
  const store = makeStore()
  const { engine, sent } = makeEngine(store)
  await engine.runTask(task('每天七点发一句早安，配个表情包'))
  check('提到表情包才发一张', sent.length === 1 && sent[0].hash === CANDIDATE.hash, JSON.stringify(sent))
}

/* 3. 指定「表情：摸鱼」：标题完全一致优先，不被「今天摸鱼了」抢走 */
{
  const store = makeStore({ library: [FUZZY, EXACT] })
  const { engine, sent } = makeEngine(store)
  await engine.runTask(task('每天七点发一句早安，表情：摸鱼'))
  check('指定表情按完全同名挑', sent.length === 1 && sent[0].hash === EXACT.hash, JSON.stringify(sent))
}

/* 4. 指定词搜不到：退回语境挑一张并留日志 */
{
  const store = makeStore({ library: [EXACT] })
  const { engine, sent } = makeEngine(store)
  await engine.runTask(task('每天七点发一句早安，发个不存在的表情'))
  check('指定搜不到退回语境挑', sent.length === 1 && sent[0].hash === CANDIDATE.hash, JSON.stringify(sent))
  check('留了没找到的日志', store.entries.some((entry) => String(entry.text).includes('没找到')), '')
}

/* 5. 没指定时避开最近 30 分钟用过的 */
{
  const store = makeStore({ library: [OLD, FRESH] })
  const { engine, sent } = makeEngine(store, { candidates: [OLD, FRESH] })
  await engine.runTask(task('早安，配个表情包'))
  check('避开刚用过的表情', sent.length === 1 && sent[0].hash === FRESH.hash, JSON.stringify(sent))
}

/* 5b. 指定词可以直接写表情 id */
{
  const store = makeStore({ library: [EXACT] })
  const { engine, sent } = makeEngine(store)
  await engine.runTask(task('早安，表情：mouyu99'))
  check('指定 id 也能命中', sent.length === 1 && sent[0].hash === EXACT.hash, JSON.stringify(sent))
}

/* 6. 指定词的解析 */
{
  const store = makeStore()
  const { engine } = makeEngine(store)
  check('「表情：摸鱼」解析为摸鱼', engine.taskStickerQuery(task('表情：摸鱼')) === '摸鱼')
  check('「发个小狗表情」解析为小狗', engine.taskStickerQuery(task('发个小狗表情吧')) === '小狗')
  check('「配张开心的表情包」解析为开心', engine.taskStickerQuery(task('配张开心的表情包')) === '开心')
  check('光说「表情包」不算指定', engine.taskStickerQuery(task('配个表情包')) === '')
}

/* 7. 演练模式不发 */
{
  const store = makeStore({ library: [EXACT] })
  const { engine, sent } = makeEngine(store, { dryRun: true })
  await engine.runTask(task('早安，表情：摸鱼'))
  check('演练模式不真的发', sent.length === 0, JSON.stringify(sent))
}

/* 8. 图出现得慢时只发一次（不因为超时再补一张） */
{
  const store = makeStore({ library: [EXACT] })
  const { engine } = makeEngine(store)
  engine.sendSticker = ChatEngine.prototype.sendSticker
  let pictures = 0
  let sends = 0
  engine.client = {
    connected: true,
    status: () => ({ connected: true, chat: '任务测试群', chatKind: 'group' }),
    sendSticker: async () => {
      sends += 1
      setTimeout(() => {
        pictures += 1
      }, 120)
    },
  }
  engine.pictureCount = async () => pictures
  engine.store.noteStickerSent = () => {}
  engine.store.noteStickerChat = () => {}
  engine.store.bumpStat = () => {}
  const ok = await engine.sendSticker('g:任务测试群', EXACT, {})
  check('慢图只发一次', ok === true && sends === 1, `ok=${ok} sends=${sends}`)

  // 图一直没出现在记录里（渲染失败/延迟很久）：也只点一次，不补发
  let missingSends = 0
  engine.client = {
    connected: true,
    status: () => ({ connected: true, chat: '任务测试群', chatKind: 'group' }),
    sendSticker: async () => {
      missingSends += 1
    },
  }
  engine.pictureCount = async () => 0
  engine.waitPictureCount = async () => false
  const ok2 = await ChatEngine.prototype.sendSticker.call(engine, 'g:任务测试群', EXACT, {})
  check('记录里一直看不到图也不再补发', ok2 === true && missingSends === 1, `ok=${ok2} sends=${missingSends}`)
}

if (failed) {
  console.log(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\nALL PASS')
