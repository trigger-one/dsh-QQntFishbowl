import { spawn, spawnSync } from 'node:child_process'

const DRIVER = 'resources/qqnt-driver.ps1';

function startDriver() {
  const child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', DRIVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const state = { child, buffer: '', pending: new Map(), seq: 0 }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    state.buffer += chunk
    let index = state.buffer.indexOf('\n')
    while (index >= 0) {
      const line = state.buffer.slice(0, index).trim()
      state.buffer = state.buffer.slice(index + 1)
      index = state.buffer.indexOf('\n')
      if (!line) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed.ev === 'ready') continue
      if (parsed.id && state.pending.has(parsed.id)) {
        state.pending.get(parsed.id)(parsed)
        state.pending.delete(parsed.id)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => process.stderr.write(chunk))
  return state
}

function call(state, cmd, extra = {}, timeoutMs = 120000) {
  const id = ++state.seq
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id)
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    state.pending.set(id, (value) => {
      clearTimeout(timer)
      resolve(value)
    })
    state.child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n')
  })
}

const state = startDriver()
await new Promise((resolve) => setTimeout(resolve, 3500))
const opened = await call(state, 'panelopen')
console.log('panelopen:', JSON.stringify(opened))
const dump = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'qq-probe/qq-panel-tree.ps1'], { encoding: 'utf8' })
console.log(dump.stdout.split('\n').filter((line) => line.trim()).slice(0, 60).join('\n'))
if (dump.stderr) console.log('stderr:', dump.stderr.slice(0, 500))
await call(state, 'panelclose')
await call(state, 'quit', {}, 5000)
state.child.kill()
