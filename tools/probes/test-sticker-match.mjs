// Probe: can the on-disk emoji folder be matched to the QQ sticker panel cells?
// Spawns the driver, asks for the visible panel cells (with dHash) and for the emoji folder
// listing (with dHash), then prints the nearest folder match for every cell.
import { spawn } from 'node:child_process';

const DRIVER = 'resources/qqnt-driver.ps1';

function distance(a, b) {
  if (!a || !b) return 64;
  const n = Math.min(a.length, b.length);
  let d = Math.abs(a.length - b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) d += 1;
  return d;
}

const proc = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', DRIVER], {
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
const pending = new Map();
proc.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) {
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* ignore */ }
    }
    nl = buffer.indexOf('\n');
  }
});
proc.stderr.on('data', (d) => process.stderr.write(`[driver] ${d}`));

let seq = 0;
function call(cmd, extra = {}, timeoutMs = 180000) {
  seq += 1;
  const id = seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${cmd}`)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    proc.stdin.write(`${JSON.stringify({ id, cmd, ...extra })}\n`);
  });
}

try {
  await call('hello', {}, 30000);
  const cells = await call('stickers');
  const folder = await call('emojiscan');

  const cellItems = cells?.result?.items ?? [];
  const folderItems = folder?.result?.items ?? [];
  console.log(`cells=${cellItems.length} folder=${folderItems.length} dir=${folder?.result?.dir ?? '?'}`);
  console.log(`panel=${cells?.result?.panel} partial=${cells?.result?.partial}`);

  const withHash = folderItems.filter((f) => f.fp);
  console.log(`folder with fingerprint=${withHash.length}`);

  // correlation fingerprint distance, mirroring QqD.Img.FpDistance
  function fpDistance(a, b) {
    if (!a || !b) return 1000;
    const va = Buffer.from(a, 'base64');
    const vb = Buffer.from(b, 'base64');
    const n = Math.min(va.length, vb.length);
    if (!n) return 1000;
    let ma = 0;
    let mb = 0;
    for (let i = 0; i < n; i += 1) { ma += va[i]; mb += vb[i]; }
    ma /= n; mb /= n;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < n; i += 1) {
      const da = va[i] - ma;
      const db = vb[i] - mb;
      dot += da * db; na += da * da; nb += db * db;
    }
    if (na <= 0 || nb <= 0) return 1000;
    const corr = Math.max(-1, Math.min(1, dot / Math.sqrt(na * nb)));
    return Math.round((1 - corr) * 250);
  }

  const results = [];
  for (const cell of cellItems) {
    if (!cell.fp) continue;
    const scored = withHash
      .map((f) => ({ f, d: fpDistance(cell.fp, f.fp) }))
      .sort((a, b) => a.d - b.d);
    const best = scored[0];
    const second = scored[1];
    results.push({
      title: cell.title || '(无名)',
      best: best.f.file,
      bestDist: best.d,
      secondDist: second ? second.d : -1,
      margin: second ? second.d - best.d : -1,
      dhashDist: distance(cell.dhash, best.f.dhash),
    });
  }
  results.sort((a, b) => a.bestDist - b.bestDist);
  for (const r of results) {
    console.log(`fp=${String(r.bestDist).padStart(3)} (2nd ${String(r.secondDist).padStart(3)}, +${String(r.margin).padStart(3)}) dhash=${String(r.dhashDist).padStart(2)}  ${r.title}  ->  ${r.best}`);
  }
  const ambiguous = results.filter((r) => r.margin < 25 || r.bestDist > 60);
  console.log(`ambiguous=${ambiguous.length}/${results.length}`);
} finally {
  try { await call('quit', {}, 5000); } catch { /* ignore */ }
  proc.kill();
}
