/**
 * 可选功能宿主（experimental extras）单元测试。
 *
 * 覆盖：
 * 1. loadFeatures 扫描 extras/<name>/index.mjs，合并多个模块，坏模块只报错不拖垮加载；
 * 2. describeFeatures 给管理页/排查用的摘要；
 * 3. 天气模块（extras/weather，不随包发布，存在时才算）的纯函数：城市解析、天数解析；
 * 4. 模块的 registerTools 通过宿主拿到 tools 服务，注册的工具名正确。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { loadFeatures, describeFeatures, FEATURES_DIR } from '../lib/features.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    fail += 1
    console.error(`FAIL  ${name}\n      ${error?.message ?? error}`)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    fail += 1
    console.error(`FAIL  ${name}\n      ${error?.message ?? error}`)
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-features-'))
function makeModule(name, source) {
  const dir = path.join(tempRoot, FEATURES_DIR, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.mjs'), source, 'utf8')
  return dir
}

// 一个正常模块：注册两个工具、提供 taskData
makeModule(
  'good',
  `export default {
  id: 'good',
  title: '好模块',
  registerTools({ proxy }) {
    proxy.register({ name: 'good_echo', description: 'echo', parameters: {} }, async () => ({ ok: true }))
    proxy.register({ name: 'good_mark', description: 'mark', parameters: {} }, async () => ({ ok: true }))
  },
  async taskData() { return { text: '数据' } },
}
`,
)
// 一个坏模块：加载时抛错
makeModule('broken', `throw new Error('broken on purpose')\n`)
// 目录里没有 index.mjs 的模块
fs.mkdirSync(path.join(tempRoot, FEATURES_DIR, 'empty'), { recursive: true })
// 缺 id 的模块
makeModule('noid', `export default { title: '无 id' }\n`)
// 有 id 但没有实际入口的模块：不是有效可选功能
makeModule('nohooks', `export default { id: 'nohooks', title: '空壳' }\n`)

console.log(`fixtures: ${tempRoot}`)

const warnings = []
const log = (level, message) => warnings.push(`${level}:${message}`)

const host = await loadFeatures({ rootDir: tempRoot, log })
check('只有一个有效模块（坏模块/缺 id 不进 list）', () => {
  assert.equal(host.list.length, 1)
  assert.equal(host.list[0].id, 'good')
})
check('坏模块、缺 id、无入口模块各记一条错误', () => {
  const names = host.errors.map((entry) => entry.name).sort()
  assert.deepEqual(names, ['broken', 'nohooks', 'noid'])
  assert.match(host.errors.find((entry) => entry.name === 'broken').error, /broken on purpose/)
  assert.match(host.errors.find((entry) => entry.name === 'noid').error, /id/)
  assert.match(host.errors.find((entry) => entry.name === 'nohooks').error, /registerTools 或 taskData/)
})
check('模块带 dir/name，便于排查', () => {
  const good = host.list[0]
  assert.equal(good.__dir, path.join(tempRoot, FEATURES_DIR, 'good'))
  assert.equal(good.__name, 'good')
  assert.ok(host.byId.has('good'))
})
check('describeFeatures 摘要形状（tools/taskData 为布尔）', () => {
  const summary = describeFeatures(host)
  assert.equal(summary.dir, path.join(tempRoot, FEATURES_DIR))
  assert.equal(summary.list.length, 1)
  assert.deepEqual(summary.list[0], {
    id: 'good',
    title: '好模块',
    dir: path.join(tempRoot, FEATURES_DIR, 'good'),
    tools: true,
    taskData: true,
  })
})
await checkAsync('registerTools 通过宿主注册工具', async () => {
  const registered = []
  const proxy = {
    register(tool) {
      registered.push(tool.name)
      return () => {}
    },
  }
  await host.list[0].registerTools({ proxy, log, features: host })
  assert.deepEqual(registered, ['good_echo', 'good_mark'])
})

// ---------- 天气模块（不随包发布；代码在时才算） ----------
const weatherPath = path.join(ROOT, 'extras', 'weather', 'index.mjs')
const hasWeather = fs.existsSync(weatherPath)
if (hasWeather) {
  const weather = await import(pathToFileURL(weatherPath).href)
  check('城市名精确/模糊匹配到 adcode', () => {
    const beijing = weather.lookupCity('北京')
    assert.ok(beijing.some(([city, adcode]) => city === '北京' && adcode === '110000'))
    assert.ok(weather.lookupCity('北京市').some(([, adcode]) => adcode === '110000'))
    assert.ok(weather.lookupCity('不存在的城市').length === 0)
  })
  check('从任务文本里提取最长城市名', () => {
    assert.equal(weather.extractCity('查一下北京今天的天气预报'), '北京')
    assert.equal(weather.extractCity('今天天气怎么样'), '')
  })
  check('天数从任务文本解析', () => {
    assert.equal(weather.parseDays('只要今天', 1), 1)
    assert.equal(weather.parseDays('明天的天气', 1), 2)
    assert.equal(weather.parseDays('后天', 1), 3)
    assert.equal(weather.parseDays('未来三天', 1), 3)
    assert.equal(weather.parseDays('未来一周', 1), 4)
    assert.equal(weather.parseDays('没有提到时间', 7), 7)
  })
  check('registerTools 注册 weather_city_code / weather_query', () => {
    const registered = []
    const proxy = { register(tool) { registered.push(tool) } }
    weather.default.registerTools({ proxy, log, store: { config: {} }, features: { dir: path.dirname(weatherPath) } })
    assert.deepEqual(registered.map((tool) => tool.name), ['weather_city_code', 'weather_query'])
    for (const tool of registered) {
      assert.ok(tool.output && typeof tool.output.render === 'function', `${tool.name} 必须提供 DSH output.render`)
      assert.equal(tool.output.schema.type, 'object', `${tool.name} output.schema 应为对象`)
      assert.match(tool.output.render({}, { ok: false, error: '失败' })[0].text, /失败/)
    }
    const source = fs.readFileSync(weatherPath, 'utf8')
    assert.ok(!source.includes('仅供参考'), '工具与任务天气数据不再附加免责话术')
  })
} else {
  console.log('SKIP  extras/weather 不存在，跳过天气模块测试')
}

fs.rmSync(tempRoot, { recursive: true, force: true })

console.log('')
if (fail > 0) {
  console.error(`${fail} 项失败`)
  process.exit(1)
}
console.log(`${pass} 项全部通过`)
