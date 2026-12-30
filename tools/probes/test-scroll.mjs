/** Diagnostic: does one wheel notch actually move QQ's sticker grid? */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const driver = path.join(here, 'resources', 'qqnt-driver.ps1');

const child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', driver], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write(`[err] ${chunk}`));

let seq = 0;
const pending = new Map();
child.stdout.on('data', (chunk) => {
  for (const line of chunk.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let msg = null;
    try {
      msg = JSON.parse(text);
    } catch {
      console.log('RAW', text.slice(0, 200));
      continue;
    }
    if (msg.ev === 'ready') {
      console.log('ready pid', msg.pid);
      continue;
    }
    const waiting = pending.get(msg.id);
    if (waiting) {
      pending.delete(msg.id);
      waiting(msg);
    }
  }
});

function call(cmd, extra = {}, timeoutMs = 120000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${cmd} 超时`));
    }, timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(`${JSON.stringify({ id, cmd, ...extra })}\n`);
  });
}

try {
  await call('hello');
  const one = await call('scroll', { notches: -2, mode: 'wheel' });
  console.log('ok=', one.ok, one.error ?? '');
  const before = one.result?.before ?? [];
  const after = one.result?.after ?? [];
  console.log(`before cells=${before.length} after cells=${after.length}`);
  for (let i = 0; i < Math.max(before.length, after.length); i += 1) {
    const a = before[i] ?? {};
    const b = after[i] ?? {};
    console.log(`  #${i} ${a.t ?? '-'} (${a.y ?? '-'}) -> ${b.t ?? '-'} (${b.y ?? '-'})`);
  }
  await call('quit', {}, 10000).catch(() => {});
} finally {
  child.stdin.end();
  setTimeout(() => child.kill(), 800);
}
