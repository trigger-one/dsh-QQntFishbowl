/**
 * 可选功能宿主。
 *
 * 开源包本身不带任何具体功能（比如天气查询）；用户把功能模块放到
 * `<数据根>/extras/<名字>/index.mjs`，这里在启动时按需加载。模块接口：
 *
 *   export default {
 *     id: 'weather',                      // 必填，唯一
 *     title: '天气查询',                   // 可选，给设置页/日志看
 *     async registerTools({ proxy, log, store }) {},   // 可选：注册模型工具
 *     async taskData({ kind, text, task }) {           // 可选：给定时任务提供外部数据
 *       return { text: '【天气数据】…' } 或 { error: '原因' }
 *     },
 *   }
 *
 * 模块加载失败只记警告，绝不影响 dsh-QQntFishbowl 本体启动。
 *
 * 信任边界（A24 / M18）：extras 在插件进程内、以 DSH 的权限执行，不是沙箱；这里只做
 * 入口路径 containment 与单模块加载超时，避免误放的 junction/symlink 把入口指到数据根外，
 * 或某个模块顶层 await 永远不返回时拖住后续模块。真正的隔离需要独立进程，不在本次范围。
 *
 * 加载选项：`{ rootDir, log, timeoutMs = 5000 }`。任何单个模块的路径越界、导入失败或超时
 * 都记入 `host.errors`（`{ name, error }`，同时落一条 warn 日志），继续加载其余模块。
 * 路径规则：extras 根的真实路径必须在数据根内；子目录与 index.mjs 的真实路径必须在 extras 根内。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const FEATURES_DIR = 'extras'
/** 单个 extras 模块的默认加载超时（毫秒）。 */
export const FEATURE_TIMEOUT_MS = 5000

function errorText(error) {
  return String(error?.message ?? error)
}

/**
 * 真实路径是否位于 parent 之内（不解析符号链接，调用方必须先 realpath）。
 * Windows 路径大小写不敏感，统一小写后比较，避免盘符/目录大小写不同误判。
 */
function isWithin(child, parent, { allowEqual = false } = {}) {
  const normalize = (value) => {
    const resolved = path.resolve(String(value))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const normalizedChild = normalize(child)
  const normalizedParent = normalize(parent)
  if (normalizedChild === normalizedParent) return allowEqual
  const prefix = normalizedParent.endsWith(path.sep) ? normalizedParent : `${normalizedParent}${path.sep}`
  return normalizedChild.startsWith(prefix)
}

export async function loadFeatures({ rootDir, log = () => {}, timeoutMs = FEATURE_TIMEOUT_MS } = {}) {
  const base = rootDir ? path.join(rootDir, FEATURES_DIR) : ''
  const list = []
  const errors = []
  const result = { dir: base, list, errors, byId: new Map(), registrations: new Map() }
  if (!base || !fs.existsSync(base)) return result

  const safeLog = (level, message) => {
    try {
      log(level, message)
    } catch {
      /* 日志回调异常也不能影响宿主启动 */
    }
  }
  const recordError = (name, message) => {
    errors.push({ name, error: message })
    safeLog('warn', `可选功能「${name}」加载失败：${message}`)
  }

  // 1) extras 根必须真实地落在数据根内：根目录本身是 junction/symlink 指向外面时直接拒绝。
  let realRoot
  let realBase
  try {
    realRoot = fs.realpathSync(rootDir)
  } catch (error) {
    recordError('(extras)', `无法解析数据根目录：${errorText(error)}`)
    return result
  }
  try {
    realBase = fs.realpathSync(base)
  } catch (error) {
    recordError('(extras)', `无法解析 extras 目录：${errorText(error)}`)
    return result
  }
  if (!isWithin(realBase, realRoot)) {
    recordError('(extras)', `extras 目录越出数据根（疑似 junction/symlink 逃逸）：${realBase}`)
    return result
  }

  let entries = []
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch (error) {
    recordError('(extras)', `无法读取 extras 目录：${errorText(error)}`)
    return result
  }

  // 2) 逐个候选项做 realpath containment：子目录必须在 extras 根内，index.mjs 也必须在 extras 根内。
  //    不依赖 Dirent.isDirectory()（Windows junction 在 readdir 里是 symlink 而不是 directory）。
  const candidates = []
  const names = entries.map((entry) => entry.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const name of names) {
    const dirent = entries.find((entry) => entry.name === name)
    const dir = path.join(base, name)
    let realDir
    try {
      realDir = fs.realpathSync(dir)
    } catch (error) {
      // 普通文件不是模块；只有目录/链接解析失败才值得记一条。
      if (dirent?.isSymbolicLink() || dirent?.isDirectory()) {
        recordError(name, `无法解析模块目录：${errorText(error)}`)
      }
      continue
    }
    let dirStat
    try {
      dirStat = fs.statSync(realDir)
    } catch (error) {
      if (dirent?.isSymbolicLink()) recordError(name, `无法读取模块目录：${errorText(error)}`)
      continue
    }
    if (!dirStat.isDirectory()) continue
    if (!isWithin(realDir, realBase)) {
      recordError(name, `模块目录越出 extras 根（疑似 junction/symlink 逃逸）：${realDir}`)
      continue
    }
    const entryPath = path.join(dir, 'index.mjs')
    let realEntry
    try {
      realEntry = fs.realpathSync(entryPath)
    } catch {
      // 没有 index.mjs（或链接目标不存在）：按旧行为静默跳过，不是候选模块。
      continue
    }
    if (!isWithin(realEntry, realBase)) {
      recordError(name, `入口 index.mjs 越出 extras 根（疑似 junction/symlink 逃逸）：${realEntry}`)
      continue
    }
    let entryStat
    try {
      entryStat = fs.statSync(realEntry)
    } catch (error) {
      recordError(name, `无法读取入口 index.mjs：${errorText(error)}`)
      continue
    }
    if (!entryStat.isFile()) {
      recordError(name, '入口 index.mjs 不是文件')
      continue
    }
    candidates.push({ name, dir, realEntry })
  }

  const requestedTimeout = Number(timeoutMs)
  const limitMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : FEATURE_TIMEOUT_MS

  for (const candidate of candidates) {
    const { name, dir, realEntry } = candidate
    let timer = null
    let timedOut = false
    try {
      // 插件热重载时同一个模块 URL 会被 ESM 缓存；用 mtime 作版本参数才能读入更新后的 extras。
      // 导入的是已经 realpath 校验过的真实入口，避免校验后仍被链接换目标。
      const entry = realEntry
      const version = encodeURIComponent(String(fs.statSync(entry).mtimeMs))
      const loading = import(`${pathToFileURL(entry).href}?v=${version}`)
      // 超时后模块才拒绝时也必须被消费，否则会成为 unhandledRejection 影响宿主进程。
      loading.catch((error) => {
        if (timedOut) safeLog('warn', `可选功能「${name}」超时后仍报错：${errorText(error)}`)
      })
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error(`加载超时（${limitMs}ms）`))
        }, limitMs)
      })
      const mod = await Promise.race([loading, timeout])
      const feature = mod.default ?? mod.feature
      if (!feature || typeof feature.id !== 'string' || !feature.id.trim()) throw new Error('缺少 id')
      const id = feature.id.trim()
      if (list.some((item) => item.id === id)) throw new Error(`id 重复：${id}`)
      // 只有声明了实际入口的模块才算有效可选功能；空壳模块不能进列表，更不能被当成已加载。
      if (typeof feature.registerTools !== 'function' && typeof feature.taskData !== 'function') {
        throw new Error('没有可用的 registerTools 或 taskData')
      }
      feature.__dir = dir
      feature.__name = name
      list.push(feature)
      safeLog('info', `可选功能已加载：${id}（${feature.title ?? name}）`)
    } catch (error) {
      recordError(name, errorText(error))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return { dir: base, list, errors, byId: new Map(list.map((item) => [item.id, item])), registrations: new Map() }
}

/**
 * 记录宿主对某个可选功能的工具注册结果。它和「模块能 import」是两件事：
 * 只有真正注册出工具（或提供 taskData）的功能，迁移数据根时才值得带走。
 */
export function recordFeatureRegistration(host, featureOrId, { ok = false, tools = [], error = '' } = {}) {
  if (!host || typeof host !== 'object') return
  const id = String(typeof featureOrId === 'string' ? featureOrId : featureOrId?.id ?? '').trim()
  if (!id) return
  if (!(host.registrations instanceof Map)) host.registrations = new Map()
  const names = Array.isArray(tools) ? [...new Set(tools.map((name) => String(name ?? '').trim()).filter(Boolean))] : []
  host.registrations.set(id, { ok: ok === true, tools: names, error: String(error ?? '') })
}

/** 已加载的模块是否确实有可用入口；仅「有 index.mjs」不算。 */
export function featureIsUsable(host, feature) {
  if (!feature || typeof feature !== 'object') return false
  const state = host?.registrations?.get?.(String(feature.id ?? '').trim())
  if (state?.ok && state.tools?.length) return true
  return typeof feature.taskData === 'function'
}

function hasOnlyRegularFiles(dir) {
  let files = 0
  let bytes = 0
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        throw new Error(`包含符号链接或特殊文件：${entry.name}`)
      }
      if (stat.isDirectory()) walk(full)
      else {
        files += 1
        bytes += stat.size
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

/**
 * 从当前实际加载的可选功能中选出可随数据根迁移的目录。
 *
 * 不按功能名字、更不只凭 extras 下存在文件夹来判断：必须模块已成功加载，
 * 且注册工具成功或确实提供 taskData。它的模块与数据都必须留在数据根的
 * extras/<目录> 内；有符号链接/特殊文件时宁可跳过，避免把根外数据算进来。
 */
export function migratableFeatureDirs({ rootDir, host } = {}) {
  const items = []
  const skipped = []
  if (!rootDir) return { items, skipped }
  const sourceRoot = path.resolve(rootDir)
  const sourceExtras = path.join(sourceRoot, FEATURES_DIR)
  let realRoot
  let realExtras
  try {
    realRoot = fs.realpathSync(sourceRoot)
    realExtras = fs.realpathSync(sourceExtras)
  } catch (error) {
    if (fs.existsSync(sourceExtras)) skipped.push({ id: '(extras)', reason: `无法解析目录：${errorText(error)}` })
    return { items, skipped }
  }
  if (!isWithin(realExtras, realRoot)) {
    skipped.push({ id: '(extras)', reason: 'extras 目录越出数据根，拒绝迁移' })
    return { items, skipped }
  }
  for (const feature of host?.list ?? []) {
    const id = String(feature?.id ?? '')
    if (!featureIsUsable(host, feature)) {
      skipped.push({ id, reason: '未确认可用（没有注册出工具，也没有 taskData）' })
      continue
    }
    const name = String(feature.__name ?? '')
    if (!name || name !== path.basename(name)) {
      skipped.push({ id, reason: '模块目录名无效' })
      continue
    }
    const sourceDir = path.join(sourceExtras, name)
    try {
      const stat = fs.lstatSync(sourceDir)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('模块目录不是普通目录')
      const realDir = fs.realpathSync(sourceDir)
      const loadedDir = fs.realpathSync(String(feature.__dir ?? ''))
      if (!isWithin(realDir, realExtras) || realDir === realExtras) throw new Error('模块目录越出 extras 根')
      if (realDir.toLowerCase() !== loadedDir.toLowerCase()) throw new Error('模块目录与实际加载位置不一致')
      const counts = hasOnlyRegularFiles(sourceDir)
      items.push({
        id,
        name,
        sourceDir,
        relativeDir: `${FEATURES_DIR}/${name}`,
        files: counts.files,
        bytes: counts.bytes,
      })
    } catch (error) {
      skipped.push({ id, reason: errorText(error) })
    }
  }
  return { items, skipped }
}

/** 给 /features 这类只读接口用的摘要，不暴露模块内部数据。 */
export function describeFeatures(host) {
  const list = (host?.list ?? []).map((feature) => ({
    id: feature.id,
    title: feature.title ?? feature.id,
    dir: feature.__dir ?? '',
    tools: typeof feature.registerTools === 'function',
    taskData: typeof feature.taskData === 'function',
  }))
  return { dir: host?.dir ?? '', list, errors: host?.errors ?? [] }
}
