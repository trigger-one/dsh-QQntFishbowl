/**
 * Drives resources/qqnt-driver.ps1 directly to verify chat switching.
 * Usage: & $node test-switch.mjs 示例群 [示例好友 ...]
 * With no arguments it only prints the current state.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const driver = path.join(here, 'resources', 'qqnt-driver.ps1');
const targets = process.argv.slice(2);

const child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', driver], {
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
const pending = new Map();
let nextId = 1;

function request(cmd, extra = {}, timeoutMs = 30000) {
  const id = nextId++;
  const payload = JSON.stringify({ id, cmd, ...extra });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${cmd}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(payload + '\n');
  });
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf('\n');
    if (!line) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      console.log('bad frame:', line.slice(0, 200));
      continue;
    }
    if (frame.ev) {
      console.log('event:', JSON.stringify(frame));
      continue;
    }
    const entry = pending.get(frame.id);
    if (!entry) continue;
    pending.delete(frame.id);
    clearTimeout(entry.timer);
    entry.resolve(frame);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => console.log('stderr:', String(chunk).trim().slice(0, 300)));

try {
  const hello = await request('hello');
  console.log('hello chat:', JSON.stringify(hello.state?.chat), 'self:', hello.state?.self);

  for (const target of targets) {
    const startedAt = Date.now();
    const result = await request('switch', { text: target }, 40000);
    console.log(
      `switch -> ${target}: ok=${result.ok} via=${result.result?.via} title=${result.result?.title} ${Date.now() - startedAt}ms${result.error ? ` error=${result.error}` : ''}`,
    );
    const read = await request('read', { limit: 5 }, 20000);
    console.log('   state chat:', JSON.stringify(read.state?.chat), 'items:', (read.items ?? []).length);
  }
} finally {
  try {
    await request('quit', {}, 5000);
  } catch {}
  child.kill();
}
