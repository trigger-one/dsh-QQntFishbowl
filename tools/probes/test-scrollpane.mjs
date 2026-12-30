import { spawn } from 'node:child_process'

const DRIVER = 'resources/qqnt-driver.ps1';

const child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', DRIVER], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})

let buffer = ''
const pending = new Map()
let seq = 0

child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    index = buffer.indexOf('\n')
    if (!line) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      console.log('RAW:', line)
      continue
    }
    if (parsed.ev === 'ready') {
      console.log('ready pid', parsed.pid)
      continue
    }
    if (parsed.id && pending.has(parsed.id)) {
      pending.get(parsed.id)(parsed)
      pending.delete(parsed.id)
    }
  }
})
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => process.stderr.write(chunk))

function call(cmd, extra = {}, timeoutMs = 120000) {
  const id = ++seq
  const payload = { id, cmd, ...extra }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    pending.set(id, (value) => {
      clearTimeout(timer)
      resolve(value)
    })
    child.stdin.write(JSON.stringify(payload) + '\n')
  })
}

const started = Date.now()
const result = await call('tallpanel', { height: 2400 })
console.log('scrollpane ms=', Date.now() - started)
console.log(JSON.stringify(result, null, 2))
await call('quit', {}, 5000)
child.kill()
