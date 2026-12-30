/**
 * dpi-test.mjs — the geometry plumbing that keeps "分辨率/缩放" honest.
 *
 * Two behaviours are load-bearing and both were bugs in the field:
 *   1. only `hello`/`state` carry rect/scale/dpi/dpiAware; `read`/`send` answer with a partial
 *      state. Merging (not replacing) is what keeps the numbers on screen after the first poll.
 *   2. while QQ is minimised the driver reports dpi=0 and no window; those must not clobber the
 *      last real values, and `minimized` must survive so the UI can say 挂起 instead of 未连接.
 *
 * Run: node dpi-test.mjs
 */
import { QqntUiClient } from '../lib/qqnt.js';

let passed = 0;
const failures = [];
const ok = (name, condition, detail = '') => {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const makeClient = () => {
  const logs = [];
  const client = new QqntUiClient({
    store: { state: {}, saveState() {} },
    onEvent: () => {},
    log: (kind, text) => logs.push({ kind, text }),
    driverPath: 'unused',
  });
  // `connected` is a getter over internal fields; mark the driver as running instead.
  client.child = { pid: process.pid, exitCode: null };
  client.desired = true;
  return { client, logs };
};

console.log('state merge');
{
  const { client } = makeClient();
  client.state = client.normalizeState({
    window: true,
    chat: { Title: '示例群', Kind: 'group' },
    self: '测试号',
    rect: { x: 7, y: 87, w: 464, h: 1190 },
    scale: 1,
    dpi: 96,
    dpiAware: true,
    minimized: false,
  });
  ok('normalizeState keeps geometry', client.state.geometry?.w === 464, JSON.stringify(client.state.geometry));
  ok('normalizeState keeps dpi', client.state.dpi === 96);
  ok('normalizeState keeps dpiAware', client.state.dpiAware === true);

  // What `read` sends back mid-poll: only window/chat.
  const merged = client.mergeState({ window: true, chat: { Title: '示例群', Kind: 'group' } });
  ok('partial reply keeps geometry', merged.geometry?.w === 464, JSON.stringify(merged.geometry));
  ok('partial reply keeps dpi', merged.dpi === 96);
  ok('partial reply keeps dpiAware', merged.dpiAware === true);
  ok('partial reply keeps scale', merged.scale === 1);
  ok('partial reply clears minimized when a window is present', merged.minimized === false);
  ok('partial reply keeps unrelated fields', merged.self === '测试号');
}

console.log('minimised round trip');
{
  const { client } = makeClient();
  client.state = client.mergeState({
    window: true,
    chat: { Title: '示例群', Kind: 'group' },
    rect: { x: 7, y: 87, w: 464, h: 1190 },
    dpi: 96,
    dpiAware: true,
    minimized: false,
  });
  const suspended = client.mergeState({ window: false, minimized: true, chat: null, dpi: 0 });
  ok('suspended marks minimized', suspended.minimized === true);
  ok('suspended clears chat', suspended.chat === null);
  ok('suspended keeps the last geometry', suspended.geometry?.w === 464);
  ok('suspended does not zero dpi', suspended.dpi === 96, String(suspended.dpi));

  const restored = client.mergeState({ window: true, chat: { Title: '示例群', Kind: 'group' }, dpi: 96, minimized: false });
  ok('restore clears minimized', restored.minimized === false);
  ok('restore keeps geometry', restored.geometry?.w === 464);
  ok('restore keeps dpi', restored.dpi === 96);
}

console.log('scale warning');
{
  const { client, logs } = makeClient();
  client.state.scale = 1;
  client.state.dpiAware = true;
  client.status = () => ({});
  client.checkScale();
  ok('100% aware stays quiet', logs.length === 0, JSON.stringify(logs));

  const scaled = makeClient();
  scaled.client.state.scale = 1.25;
  scaled.client.checkScale();
  ok('125% raises a warning', scaled.logs.some((l) => l.kind === 'warn' && l.text.includes('缩放')), JSON.stringify(scaled.logs));
  ok('warning names the ratio', scaled.logs.some((l) => l.text.includes('1.25')));

  const unaware = makeClient();
  unaware.client.state.scale = 1;
  unaware.client.state.dpiAware = false;
  unaware.client.checkScale();
  ok('100% but unaware still warns', unaware.logs.some((l) => l.kind === 'warn'), JSON.stringify(unaware.logs));
}

console.log('');
if (failures.length) {
  console.log(`FAILED ${failures.length}/${passed + failures.length}`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log(`ALL PASS (${passed} checks)`);
