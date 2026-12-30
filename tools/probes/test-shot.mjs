// Standalone driver probe: read the timeline, then crop-capture the first visible image message.
// Usage: node test-shot.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DRIVER = 'resources/qqnt-driver.ps1';

const child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', DRIVER], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
child.stderr.on('data', (b) => process.stdout.write('[stderr] ' + b.toString() + '\n'));

let seq = 0;
const pending = new Map();
let buffer = '';
child.stdout.on('data', (b) => {
  buffer += b.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { console.log('[bad line]', line.slice(0, 200)); continue; }
    if (msg.ev) { console.log('[ev]', JSON.stringify(msg)); continue; }
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  }
});

function request(cmd, extra = {}, timeoutMs = 30000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout ' + cmd)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
}

const run = async () => {
  const hello = await request('hello', {});
  console.log('hello ok=', hello.ok);
  const read = await request('read', { limit: 40 });
  console.log('state=', JSON.stringify(read.state));
  const items = read.items || [];
  console.log('items=', items.length);
  const images = items.filter((it) => it.rect);
  for (const it of items.slice(-6)) {
    console.log(`- ${it.kind} ${it.sender}${it.self ? '(self)' : ''} ${JSON.stringify(it.text)} rect=${it.rect ? JSON.stringify(it.rect) : 'null'}`);
  }
  if (!images.length) { console.log('NO_IMAGE_RECT (roll the chat so an image is visible)'); return; }
  const target = images[images.length - 1];
  const shot = await request('shot', { rect: target.rect });
  console.log('shot=', JSON.stringify(shot.result || shot.error));
  if (shot.ok && shot.result?.path) {
    const stat = fs.statSync(shot.result.path);
    console.log('file bytes=', stat.size, 'path=', shot.result.path);
    const copy = path.join(os.tmpdir(), 'qq-shot-probe.png');
    fs.copyFileSync(shot.result.path, copy);
    console.log('copied to', copy);
  }
};

run()
  .catch((error) => console.error('FAILED', error.message))
  .finally(() => { try { child.stdin.write(JSON.stringify({ id: 999, cmd: 'quit' }) + '\n'); } catch {} setTimeout(() => child.kill(), 500); });
