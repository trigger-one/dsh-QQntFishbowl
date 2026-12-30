/**
 * 清理只清孤儿（sweepOrphans / orphanIds）：
 *   1. 登记行与活着的会话一个都不动；
 *   2. 只删「前缀对不上任何已登记聊天」的项目会话目录；
 *   3. dryRun（默认）只列清单，不落盘；
 *   4. keepOnly() 旧接口名保留，但语义已改为「只预览」；
 *   5. 删完之后登记表原样。
 * Run: & $node session-orphans-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-orphans-'));
process.env.DSH_HOME = tmp;

const { SessionChat } = await import('../lib/session.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const makeSession = (id) => {
  const dir = path.join(tmp, 'sessions', '--workspace--', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zst'), 'x');
  return dir;
};

const dirA = makeSession('dsh-QQntFishbowl-a');
const dirB = makeSession('dsh-QQntFishbowl-b-g1');
const dirC = makeSession('dsh-QQntFishbowl-c');
const dirD = makeSession('dsh-QQntFishbowl-bridge-old');

const state = { agentSessions: { 'g:a': 'dsh-QQntFishbowl-a', 'p:b': 'dsh-QQntFishbowl-b' }, sessionGeneration: 1 };
const store = {
  state,
  saveState() {},
};
const session = new SessionChat({ store, log: () => {} });

/* ----------------------- 1. 预览 ----------------------- */
{
  const orphans = session.orphanIds().sort();
  check('孤儿只有对不上登记的会话', JSON.stringify(orphans) === JSON.stringify(['dsh-QQntFishbowl-bridge-old', 'dsh-QQntFishbowl-c']), JSON.stringify(orphans));
  const preview = await session.sweepOrphans();
  check('dryRun 默认开启', preview.dryRun === true);
  check('预览列出孤儿', JSON.stringify(preview.orphans.slice().sort()) === JSON.stringify(['dsh-QQntFishbowl-bridge-old', 'dsh-QQntFishbowl-c']), JSON.stringify(preview.orphans));
  check('预览不删任何东西', preview.removed.length === 0 && fs.existsSync(dirC), JSON.stringify(preview.removed));
  check('预览保留已登记会话', preview.kept.includes('dsh-QQntFishbowl-a') && preview.kept.includes('dsh-QQntFishbowl-b-g1'), JSON.stringify(preview.kept));
}

/* ----------------------- 2. 旧接口名只预览 ----------------------- */
{
  const before = fs.readdirSync(path.join(tmp, 'sessions', '--workspace--')).length;
  const result = await session.keepOnly();
  const after = fs.readdirSync(path.join(tmp, 'sessions', '--workspace--')).length;
  check('keepOnly 默认只预览', result.dryRun === true && result.removed.length === 0, JSON.stringify(result));
  check('keepOnly 不删目录', before === after && fs.existsSync(dirC), `${before} -> ${after}`);
}

/* ----------------------- 3. 真删 ----------------------- */
{
  const result = await session.sweepOrphans({ dryRun: false });
  check('真删只删孤儿', JSON.stringify(result.removed.slice().sort()) === JSON.stringify(['dsh-QQntFishbowl-bridge-old', 'dsh-QQntFishbowl-c']), JSON.stringify(result.removed));
  check('孤儿目录已消失', !fs.existsSync(dirC) && !fs.existsSync(dirD));
  check('已登记会话目录还在', fs.existsSync(dirA) && fs.existsSync(dirB));
  check('登记表原样', JSON.stringify(state.agentSessions) === JSON.stringify({ 'g:a': 'dsh-QQntFishbowl-a', 'p:b': 'dsh-QQntFishbowl-b' }), JSON.stringify(state.agentSessions));
  check('删完孤儿清单为空', session.orphanIds().length === 0, JSON.stringify(session.orphanIds()));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
