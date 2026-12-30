/**
 * A09 regression: the destructive /sessions/purge path must stay inside
 * Fishbowl-owned sessions, default to a dry run, and never delete a session
 * that the Harness reports as running or that is live in this process.
 * Run: node session-purge-safety-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-purge-safety-'));
process.env.DSH_HOME = tmp;
const { SessionChat } = await import('../lib/session.js');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
};
const projectDir = path.join(tmp, 'sessions', '--test-workspace--');
const make = (id) => {
  const dir = path.join(projectDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'fixture');
  return dir;
};
const owned = 'dsh-QQntFishbowl-g-safe';
const running = 'dsh-QQntFishbowl-g-running';
const current = 'dsh-QQntFishbowl-g-current';
const foreign = 'unrelated-dsh-session';
const ownedDir = make(owned);
const runningDir = make(running);
const currentDir = make(current);
const foreignDir = make(foreign);
const logs = [];
const fake = {
  sessions: new Map(),
  log: (level, message) => logs.push(`${level}: ${message}`),
  getAgents: () => ({ currentInitiator: () => ({ id: current }) }),
  getSessionController: () => ({
    list: async () => ({ items: [
      { sessionId: owned, running: false, agentAvailable: false, cwd: 'x' },
      { sessionId: running, running: true, agentAvailable: false, cwd: 'x' },
      { sessionId: current, running: true, agentAvailable: false, cwd: 'x' },
      { sessionId: foreign, running: false, agentAvailable: false, cwd: 'x' },
    ] }),
  }),
};
try {
  // 1) no explicit dryRun flag -> preview only.
  const preview = await SessionChat.prototype.purge.call(fake, { ids: [owned, running, current, foreign] });
  check('default is dryRun preview', preview.dryRun === true && preview.removed.includes(owned));
  check('preview does not delete owned file', fs.existsSync(ownedDir));
  check('preview skips running/current/foreign', preview.skipped.includes(running) && preview.skipped.includes(current) && preview.ignored.includes(foreign));

  // 2) real deletion of idle owned session works.
  const result = await SessionChat.prototype.purge.call(fake, { ids: [owned, running, current, foreign], dryRun: false });
  check('idle owned session deleted on explicit dryRun:false', result.removed.includes(owned) && !fs.existsSync(ownedDir));
  check('non-owned session survives purge', fs.existsSync(foreignDir) && result.ignored.includes(foreign));
  check('running/current sessions survive', fs.existsSync(runningDir) && fs.existsSync(currentDir));

  // 3) prefix/cwd may never widen the scope outside Fishbowl's namespace.
  const broad = await SessionChat.prototype.purge.call(fake, { prefix: '', ungrouped: true, dryRun: false });
  check('ungrouped does not match foreign sessions', broad.ignored.includes(foreign) || !broad.removed.includes(foreign));
  check('foreign file remains after broad match', fs.existsSync(foreignDir));

  // 4) cannot prove which sessions run -> refuse to delete.
  const blind = {
    ...fake,
    getSessionController: () => ({ list: async () => { throw new Error('list unavailable'); } }),
  };
  const refused = await SessionChat.prototype.purge.call(blind, { ids: [owned], dryRun: false });
  check('catalog failure fails closed', Boolean(refused.refused) && refused.removed.length === 0);
  const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  check('purge route is preview by default', indexSource.includes('dryRun: body.dryRun !== false'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`session-purge-safety-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
