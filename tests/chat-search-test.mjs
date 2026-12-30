/**
 * 聊天里的联网检索：qq_search 与定时任务共用同一个 search 出口（engine.lookup），
 * 只有查询内容不同；结果压成文本交给模型自己整理。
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

const calls = []
const store = {
  dir: process.cwd(),
  state: { chats: {} },
  config: { qqnt: {}, talk: {}, sticker: {}, persona: { name: '鱼鱼' }, auto: {} },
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
}
const engine = new ChatEngine({ store, log: () => {} })
engine.currentChatKey = 'p:洛鱼'
engine.getWeb = () => null
engine.lookup = async (options) => {
  calls.push(options)
  return { text: '显卡 4060 现在 2100 左右，比上周降了一点', query: options.query, error: '', source: 'search' }
}

const out = await engine.searchTool({ query: '显卡价格' })
check('能查到就给文本', out.ok === true && out.text.includes('4060'), JSON.stringify(out).slice(0, 80))
check('查询词原样透传', calls[0]?.query === '显卡价格', JSON.stringify(calls[0]))
check('默认带 5 条结果上限', calls[0]?.maxResults === 5)
check('走的是 lookup 这个唯一出口', calls[0]?.kind === 'lookup' && calls[0]?.force === true)
check('带上当前会话（借登录态用）', calls[0]?.chatKey === 'p:洛鱼', String(calls[0]?.chatKey))
check('结果长度有上限', out.text.length <= 1800)

await engine.searchTool({ query: '今天的新闻', limit: 8 })
check('limit 会被带上且有上限', calls[1]?.maxResults === 8, String(calls[1]?.maxResults))
check('limit 超过 8 会被夹住', (await engine.searchTool({ query: 'x', limit: 99 }), calls[2]?.maxResults === 8))

const empty = await engine.searchTool({ query: '   ' })
check('空查询直接拒绝', empty.ok === false && /没有要查/u.test(empty.error), JSON.stringify(empty))

engine.lookup = async () => ({ text: '', query: 'q', error: '搜索没有返回内容', source: '' })
const miss = await engine.searchTool({ query: '不存在的东西' })
check('查不到时如实返回错误', miss.ok === false && /没有返回/u.test(miss.error), JSON.stringify(miss))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
