/**
 * 3.5.0 设置页瘦身与关键开关：默认值、单回合、perSay、系统注入、任务工具移除。
 * Run: & $node tests/settings-350-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChatEngine } from '../lib/engine.js'
import { defaultConfig, resolveActiveRoot, resolveDataDir, sanitizeConfig } from '../lib/store.js'
import {
  DEFAULT_SYSTEM_PROMPT,
  FIXED_RULES,
  SessionChat,
  buildPersonaSection,
  describePromptInjection,
} from '../lib/session.js'

const here = path.dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
const tests = []
const test = (name, fn) => tests.push([name, fn])

test('默认参数：perSay=3、无 turnTimeoutMs、系统注入默认为空、上下文保留无单独开关', () => {
  const config = defaultConfig()
  assert.equal(config.talk.perSay, 3)
  assert.equal(config.talk.turnTimeoutMs, undefined)
  assert.equal(config.persona.systemPrompt, '')
  assert.equal(config.talk.engageWindowMs, 120000)
  assert.equal(config.contextTtl.enabled, undefined)
  const cleaned = sanitizeConfig({ contextTtl: { enabled: false, retentionHours: 48 } })
  assert.equal(cleaned.contextTtl.enabled, undefined)
  assert.equal(cleaned.contextTtl.retentionHours, 48)
})

test('系统注入：默认文本含身份与禁止项，personaSetup 把它放进 systemPrompt.section', () => {
  assert.match(DEFAULT_SYSTEM_PROMPT, /【身份】/)
  assert.match(DEFAULT_SYSTEM_PROMPT, /【禁止】/)
  const sections = []
  const setup = SessionChat.prototype.personaSetup.call(
    { log() {} },
    '自定义人设',
    '',
  )
  setup({
    systemPrompt: { section: (section) => { sections.push(section); return true } },
    effect: (fn) => fn(),
    tools: null,
  })
  assert.equal(sections.length, 1)
  assert.match(sections[0].text, /【身份】/)
  assert.match(sections[0].text, /自定义人设/)
})

test('系统注入：人设清空时固定头仍然注册（回归 if(persona) 那个洞）', () => {
  const sections = []
  const setup = SessionChat.prototype.personaSetup.call({ log() {} }, '', '')
  setup({
    systemPrompt: { section: (section) => { sections.push(section); return true } },
    effect: (fn) => fn(),
    tools: null,
  })
  assert.equal(sections.length, 1)
  assert.match(sections[0].text, /【身份】/)
})

test('系统注入：改过的文案优先于默认，超长被截断到 4000 字', () => {
  const sections = []
  const setup = SessionChat.prototype.personaSetup.call({ log() {} }, '', '  换过的注入  ')
  setup({
    systemPrompt: { section: (section) => { sections.push(section); return true } },
    effect: (fn) => fn(),
    tools: null,
  })
  assert.match(sections[0].text, /^换过的注入/)
  const long = sanitizeConfig({ persona: { systemPrompt: 'x'.repeat(4001) } })
  assert.equal(long.persona.systemPrompt.length, 4000)
})

test('系统注入：展示与实际拼装同源，含固定规则与工具策略', () => {
  const section = buildPersonaSection('自定义人设', '')
  assert.equal(section.text, `${DEFAULT_SYSTEM_PROMPT}\n自定义人设\n\n${FIXED_RULES}`)
  const info = describePromptInjection('自定义人设', '')
  assert.equal(info.sectionName, 'dsh-QQntFishbowl-persona')
  assert.equal(info.order, 900)
  assert.equal(info.systemPrompt, DEFAULT_SYSTEM_PROMPT)
  assert.equal(info.systemPromptSource, 'default')
  assert.equal(info.fixedRules, FIXED_RULES)
  assert.match(info.tools.own.join(','), /qq_say/)
  assert.match(info.tools.denied.join(','), /pwsh/)
  assert.ok(info.tools.rules.some((rule) => rule.includes('mcp__')))
  assert.equal(info.text, section.text)
})

test('系统注入：自定义文案直接显示，源标记为 custom；人设清空不留多余空行', () => {
  const info = describePromptInjection('', '  自定义注入  ')
  assert.equal(info.systemPrompt, '自定义注入')
  assert.equal(info.systemPromptSource, 'custom')
  assert.equal(info.text, `自定义注入\n${FIXED_RULES}`)
})

test('系统注入：同一 Agent 重复 setup 不重复注册，文本变更才重新注册', () => {
  const sections = []
  let restrictCalls = 0
  let guardCalls = 0
  const agentCtx = {
    systemPrompt: { section: (value) => { sections.push(value); return () => {} } },
    tools: {
      definitions: () => [{ name: 'pwsh' }, { name: 'qq_say' }],
      restrict: () => { restrictCalls += 1; return () => {} },
      guard: () => { guardCalls += 1; return () => {} },
    },
    effect: (fn) => fn(),
    get: () => null,
  }
  const session = new SessionChat({ getAgents: () => null, store: { config: {}, state: {} }, log: () => {} })
  session.personaSetup('人设 A', '')(agentCtx)
  session.personaSetup('人设 A', '')(agentCtx)
  assert.equal(sections.length, 1)
  assert.equal(restrictCalls, 1)
  assert.equal(guardCalls, 1)
  session.personaSetup('人设 B', '')(agentCtx)
  assert.equal(sections.length, 2)
  assert.match(sections[1].text, /人设 B/)
  assert.equal(restrictCalls, 1)
  assert.equal(guardCalls, 1)
})

function makeStore(overrides = {}) {
  const config = defaultConfig()
  config.enabled = true
  config.access.allowAll = true
  config.talk.perSay = overrides.perSay ?? 3
  const entries = []
  return {
    config,
    state: { chats: {}, stats: { received: 0, replied: 0, sent: 0, errors: 0 }, usage: {} },
    get logSeq() { return entries.length },
    addLog(kind, text, extra = {}) { entries.push({ seq: entries.length + 1, kind, text, ...extra }); return entries.at(-1) },
    bumpStat(name) { this.state.stats[name] = (this.state.stats[name] ?? 0) + 1 },
    touchChat(key, patch) { this.state.chats[key] = { ...(this.state.chats[key] ?? {}), ...patch } },
    recordUsage() {},
    saveState() {},
    appendChatLog() { return '' },
    entries,
  }
}

function makeEngine(store) {
  return new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => null,
    log: (...args) => store.addLog(...args),
  })
}

test('单回合：已有会话在进行时，另一会话的唤醒只排队、不开新回合', async () => {
  const store = makeStore()
  const engine = makeEngine(store)
  engine.activeTurn = { chatKey: 'g:甲群', startedAt: Date.now() }
  const result = await engine.startTurn('g:乙群', { text: '在吗', nickname: '阿乙' }, { reason: '被叫到', direct: true })
  assert.equal(result.joined, true)
})

test('perSay：一次 qq_say 只发配置的条数，不结束轮次', async () => {
  const store = makeStore({ perSay: 1 })
  const engine = makeEngine(store)
  const sent = []
  engine.client = {
    status: () => ({ chat: '测试群' }),
    sendText: async (_type, _target, text) => { sent.push(text) },
  }
  const chat = engine.chatState('g:测试群')
  chat.title = '测试群'
  chat.phase = 'observe'
  const result = await engine.sayInTurn({ messages: ['第一条', '第二条'], gapMs: 0 }, 'g:测试群')
  assert.equal(result.ok, true)
  assert.deepEqual(sent, ['第一条'])
})

test('数据根：空/默认用默认根，自定义目录按绝对路径解析', () => {
  const fallback = resolveDataDir()
  assert.equal(resolveActiveRoot({}), fallback)
  assert.equal(resolveActiveRoot({ dataRoot: '' }), fallback)
  assert.equal(resolveActiveRoot({ dataRoot: fallback }), fallback)
  const custom = path.resolve(here, '..', 'data-root-probe')
  assert.equal(resolveActiveRoot({ dataRoot: custom }), custom)
})

test('配置清洗：perSay 落在 1–8，旧 turnTimeoutMs 被丢弃', () => {
  const config = sanitizeConfig({ talk: { perSay: 99, turnTimeoutMs: 60000 } })
  assert.equal(config.talk.perSay, 8)
  assert.equal(config.talk.turnTimeoutMs, undefined)
  assert.equal(sanitizeConfig({ talk: { perSay: 0 } }).talk.perSay, 1)
})

test('任务工具已从模型工具中移除', () => {
  const source = fs.readFileSync(path.join(here, '..', 'lib', 'session.js'), 'utf8')
  assert.equal(source.includes("name: 'qq_task_create'"), false)
  assert.equal(source.includes("name: 'qq_task_list'"), false)
})

for (const [name, fn] of tests) {
  try {
    await fn()
    console.log(`PASS ${name}`)
    pass += 1
  } catch (error) {
    console.log(`FAIL ${name} -> ${error?.message ?? error}`)
    fail += 1
  }
}
console.log(`settings-350-test: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
