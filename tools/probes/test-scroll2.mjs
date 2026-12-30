import { spawn } from 'node:child_process'

const DRIVER = 'resources/qqnt-driver.ps1';
const mode = process.argv[2] || 'wheel'
const notches = Number(process.argv[3] || -3)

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
      continue
    }
    if (parsed.ev === 'ready') {
      console.log('ready', parsed.pid)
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
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    pending.set(id, (value) => {
      clearTimeout(timer)
      resolve(value)
    })
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n')
  })
}

const res = await call('scroll', { notches, mode })
const before = (res.result?.before ?? []).map((it) => it.y)
const after = (res.result?.after ?? []).map((it) => it.y)
console.log('mode', mode, 'notches', notches)
console.log('beforeY', before.slice(0, 6).join(','))
console.log('afterY ', after.slice(0, 6).join(','))
console.log('moved', JSON.stringify(before.slice(0, 5)) !== JSON.stringify(after.slice(0, 5)))
console.log('titles before', (res.result?.before ?? []).slice(0, 5).map((it) => it.t).join('|'))
console.log('titles after ', (res.result?.after ?? []).slice(0, 5).map((it) => it.t).join('|'))
await call('quit', {}, 5000)
child.kill()
