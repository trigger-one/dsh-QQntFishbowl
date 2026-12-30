import { spawn } from 'node:child_process';
import readline from 'node:readline';

const driverPath = 'resources/qqnt-driver.ps1';
const proc = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', driverPath], {
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

const pending = new Map();
let seq = 0;
const rl = readline.createInterface({ input: proc.stdout });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { console.log('raw:', line); return; }
  if (msg.ev === 'ready') { console.log('ready pid', msg.pid); return; }
  const entry = pending.get(msg.id);
  if (entry) { pending.delete(msg.id); clearTimeout(entry.timer); entry.resolve(msg); }
});
proc.stderr.on('data', (d) => console.log('stderr:', String(d).slice(0, 400)));

function call(cmd, extra = {}, timeoutMs = 60000) {
  seq += 1;
  const id = seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${cmd}`)); }, timeoutMs);
    pending.set(id, { resolve, timer });
    proc.stdin.write(`${JSON.stringify({ id, cmd, ...extra })}\n`);
  });
}

const t0 = Date.now();
try {
  await call('hello');
  const res = await call('stickers');
  console.log('stickers ok=', res.ok, 'ms=', Date.now() - t0, 'seen=', res.result?.seen, 'items=', res.result?.items?.length, 'dir=', res.result?.dir);
  if (res.result?.items) {
    for (const it of res.result.items) console.log(`  #${it.index} hash=${it.hash} title='${it.title}' ${it.W}x${it.H}`);
  }
  if (res.error) console.log('error:', res.error);
} catch (err) {
  console.log('FAILED', err.message);
} finally {
  try { await call('quit', {}, 5000); } catch {}
  setTimeout(() => { try { proc.kill(); } catch {} process.exit(0); }, 500);
}
