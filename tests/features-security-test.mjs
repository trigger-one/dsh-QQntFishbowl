/**
 * 可选功能宿主（extras）的安全加载回归（M18 / A24）：
 *   1. 正常 extras（含异步初始化）照常加载；
 *   2. extras 子目录 / extras 根 / index.mjs 通过 junction 或 symlink 逃出 extras 根时被拒绝，
 *      且不影响同一 extras 根里的正常模块；
 *   3. 单个模块顶层 await 挂死只记超时错误，后续模块继续加载；
 *   4. 超时后才拒绝的模块不会留下 unhandledRejection（`.catch` 兜底）；
 *   5. 无权限创建 junction/symlink 时对应子用例合理跳过，而不是误报失败。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FEATURES_DIR, FEATURE_TIMEOUT_MS, describeFeatures, loadFeatures } from '../lib/features.js'

let pass = 0
let fail = 0
let skip = 0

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
function skipped(name, reason) {
  skip += 1
  console.log(`SKIP  ${name}（${reason}）`)
}

const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-features-sec-'))
let counter = 0
function tempRoot(name) {
  counter += 1
  const root = path.join(tempBase, `${counter}-${name}`)
  fs.mkdirSync(root, { recursive: true })
  return root
}

function makeModule(dir, source) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.mjs'), source, 'utf8')
  return dir
}

const FEATURE_SOURCE = (id) => `export default {
  id: ${JSON.stringify(id)},
  title: ${JSON.stringify(`模块 ${id}`)},
  registerTools({ proxy }) {
    proxy.register({ name: ${JSON.stringify(`tool_${id}`)}, description: 'test', parameters: {} }, async () => ({ ok: true }))
  },
}
`

/** Windows 上建 junction 不需要管理员；建不了（权限/文件系统不支持）时返回 false，由调用方跳过。 */
function tryCreateDirLink(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function tryCreateFileLink(target, link) {
  try {
    fs.symlinkSync(target, link, 'file')
    return true
  } catch {
    return false
  }
}

/** 删除链接本身（不能递归跟进去删目标）。 */
function removeLink(link) {
  try {
    fs.unlinkSync(link)
  } catch {
    try {
      fs.rmdirSync(link)
    } catch {
      /* 已经不存在 */
    }
  }
}

check('默认超时常量为 5000ms', () => {
  assert.equal(FEATURE_TIMEOUT_MS, 5000)
})

await checkAsync('正常 extras（含异步初始化）照常加载', async () => {
  const root = tempRoot('normal')
  makeModule(
    path.join(root, FEATURES_DIR, 'async-good'),
    `await new Promise((resolve) => setTimeout(resolve, 20))
export default {
  id: 'async-good',
  title: '异步好模块',
  registerTools() {},
}
`,
  )
  makeModule(path.join(root, FEATURES_DIR, 'plain-good'), FEATURE_SOURCE('plain-good'))

  const logs = []
  const host = await loadFeatures({ rootDir: root, timeoutMs: 500, log: (level, message) => logs.push(`${level}:${message}`) })
  assert.deepEqual(host.list.map((item) => item.id), ['async-good', 'plain-good'])
  assert.deepEqual(host.errors, [])
  assert.equal(host.dir, path.join(root, FEATURES_DIR))
  assert.equal(host.list[0].__dir, path.join(root, FEATURES_DIR, 'async-good'))
  assert.equal(host.byId.has('plain-good'), true)
  assert.equal(describeFeatures(host).list.length, 2)
  assert.equal(logs.filter((line) => line.includes('可选功能已加载')).length, 2)
})

await checkAsync('extras 子目录 junction 指向数据根外：拒绝加载并记录错误，正常模块仍加载', async () => {
  const base = tempRoot('escape-subdir')
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(root, { recursive: true })
  makeModule(path.join(root, FEATURES_DIR, 'ok'), FEATURE_SOURCE('ok'))
  makeModule(path.join(outside, 'escaped'), FEATURE_SOURCE('escaped'))
  const link = path.join(root, FEATURES_DIR, 'escape')
  if (!tryCreateDirLink(path.join(outside, 'escaped'), link)) {
    skipped('extras 子目录 junction 逃逸', '当前环境无法创建 junction/symlink')
    return
  }
  try {
    const host = await loadFeatures({ rootDir: root, timeoutMs: 500 })
    assert.deepEqual(host.list.map((item) => item.id), ['ok'], '逃出 extras 根的子目录不能被加载')
    const escapeError = host.errors.find((entry) => entry.name === 'escape')
    assert.ok(escapeError, `应记录 escape 的错误：${JSON.stringify(host.errors)}`)
    assert.match(escapeError.error, /越出 extras 根/u)
    assert.equal(host.errors.some((entry) => entry.name === 'ok'), false)
  } finally {
    removeLink(link)
  }
})

await checkAsync('extras 根自身是指向数据根外的 junction：整目录拒绝', async () => {
  const base = tempRoot('escape-root')
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(root, { recursive: true })
  makeModule(path.join(outside, 'escaped'), FEATURE_SOURCE('escaped'))
  const link = path.join(root, FEATURES_DIR)
  if (!tryCreateDirLink(outside, link)) {
    skipped('extras 根 junction 逃逸', '当前环境无法创建 junction/symlink')
    return
  }
  try {
    const host = await loadFeatures({ rootDir: root, timeoutMs: 500 })
    assert.deepEqual(host.list, [], 'extras 根逃出数据根时一个模块都不能加载')
    const rootError = host.errors.find((entry) => entry.name === '(extras)')
    assert.ok(rootError, `应记录 (extras) 错误：${JSON.stringify(host.errors)}`)
    assert.match(rootError.error, /越出数据根/u)
  } finally {
    removeLink(link)
  }
})

await checkAsync('index.mjs 是指向 extras 根外目录的 junction：拒绝加载', async () => {
  const base = tempRoot('escape-entry-dir')
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  const moduleDir = path.join(root, FEATURES_DIR, 'linked-entry')
  fs.mkdirSync(moduleDir, { recursive: true })
  makeModule(path.join(outside, 'target'), FEATURE_SOURCE('escaped-entry'))
  const link = path.join(moduleDir, 'index.mjs')
  if (!tryCreateDirLink(path.join(outside, 'target'), link)) {
    skipped('index.mjs junction 逃逸', '当前环境无法创建 junction/symlink')
    return
  }
  try {
    const host = await loadFeatures({ rootDir: root, timeoutMs: 500 })
    assert.deepEqual(host.list, [])
    const entryError = host.errors.find((entry) => entry.name === 'linked-entry')
    assert.ok(entryError, `应记录 linked-entry 的错误：${JSON.stringify(host.errors)}`)
    assert.match(entryError.error, /入口 index\.mjs 越出 extras 根/u)
  } finally {
    removeLink(link)
  }
})

await checkAsync('index.mjs 是指向 extras 根外文件的 symlink：拒绝加载（无权限时跳过）', async () => {
  const base = tempRoot('escape-entry-file')
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  const moduleDir = path.join(root, FEATURES_DIR, 'linked-file')
  fs.mkdirSync(moduleDir, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  const outsideFile = path.join(outside, 'evil.mjs')
  fs.writeFileSync(outsideFile, FEATURE_SOURCE('escaped-file'), 'utf8')
  const link = path.join(moduleDir, 'index.mjs')
  if (!tryCreateFileLink(outsideFile, link)) {
    skipped('index.mjs 文件 symlink 逃逸', '当前环境无创建文件 symlink 的权限')
    return
  }
  try {
    const host = await loadFeatures({ rootDir: root, timeoutMs: 500 })
    assert.deepEqual(host.list, [])
    const entryError = host.errors.find((entry) => entry.name === 'linked-file')
    assert.ok(entryError, `应记录 linked-file 的错误：${JSON.stringify(host.errors)}`)
    assert.match(entryError.error, /入口 index\.mjs 越出 extras 根/u)
  } finally {
    removeLink(link)
  }
})

await checkAsync('顶层 await 挂死：只记超时错误并继续加载后续模块', async () => {
  const root = tempRoot('timeout')
  makeModule(
    path.join(root, FEATURES_DIR, 'a-hang'),
    `await new Promise(() => {})
export default { id: 'hang', registerTools() {} }
`,
  )
  makeModule(path.join(root, FEATURES_DIR, 'b-after'), FEATURE_SOURCE('after'))
  makeModule(path.join(root, FEATURES_DIR, 'c-also'), FEATURE_SOURCE('also'))
  const logs = []
  const started = Date.now()
  const host = await loadFeatures({
    rootDir: root,
    timeoutMs: 80,
    log: (level, message) => logs.push(`${level}:${message}`),
  })
  const elapsed = Date.now() - started

  assert.deepEqual(host.list.map((item) => item.id), ['after', 'also'], '挂死模块之后的模块必须继续加载')
  const timeoutError = host.errors.find((entry) => entry.name === 'a-hang')
  assert.ok(timeoutError, `应记录 a-hang 的超时错误：${JSON.stringify(host.errors)}`)
  assert.match(timeoutError.error, /超时/u)
  assert.match(timeoutError.error, /80ms/u)
  assert.equal(host.errors.length, 1, '超时模块只记一条错误，不拖累后续模块')
  assert.equal(logs.some((line) => line.startsWith('warn:') && line.includes('a-hang')), true)
  assert.ok(elapsed >= 70, `应至少等到超时（实际 ${elapsed}ms）`)
  assert.ok(elapsed < 3000, `超时后不应继续卡住（实际 ${elapsed}ms）`)
})

await checkAsync('超时后才拒绝的模块不会触发 unhandledRejection', async () => {
  const root = tempRoot('late-reject')
  makeModule(
    path.join(root, FEATURES_DIR, 'a-late-reject'),
    `await new Promise((resolve) => setTimeout(resolve, 120))
throw new Error('late boom')
`,
  )
  makeModule(path.join(root, FEATURES_DIR, 'b-next'), FEATURE_SOURCE('next'))
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  const logs = []
  try {
    const host = await loadFeatures({
      rootDir: root,
      timeoutMs: 40,
      log: (level, message) => logs.push(`${level}:${message}`),
    })
    assert.deepEqual(host.list.map((item) => item.id), ['next'])
    const timeoutError = host.errors.find((entry) => entry.name === 'a-late-reject')
    assert.ok(timeoutError, `应记录超时错误：${JSON.stringify(host.errors)}`)
    assert.match(timeoutError.error, /超时/u)
    // 等迟到的模块真正抛错（120ms）并多留一点事件循环时间。
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(unhandled.length, 0, `不能有 unhandledRejection：${unhandled.map(String).join('; ')}`)
    assert.equal(
      logs.some((line) => line.startsWith('warn:') && line.includes('超时后仍报错') && line.includes('late boom')),
      true,
      '迟到的错误应被记录到日志，而不是静默丢失',
    )
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

await checkAsync('日志回调抛错不影响 extras 加载与错误记录', async () => {
  const root = tempRoot('bad-log')
  makeModule(path.join(root, FEATURES_DIR, 'good'), FEATURE_SOURCE('good'))
  makeModule(path.join(root, FEATURES_DIR, 'broken'), `throw new Error('broken for log test')\n`)
  const host = await loadFeatures({
    rootDir: root,
    timeoutMs: 500,
    log: () => {
      throw new Error('log callback exploded')
    },
  })
  assert.deepEqual(host.list.map((item) => item.id), ['good'])
  assert.equal(host.errors.some((entry) => entry.name === 'broken'), true)
})

fs.rmSync(tempBase, { recursive: true, force: true })

console.log('')
if (fail > 0) {
  console.error(`${fail} 项失败`)
  process.exit(1)
}
console.log(`${pass} 项通过${skip ? `，${skip} 项跳过` : ''}`)
