/**
 * 设置跟着 QQ 账号走：`config.json` 在 `accounts/<uin>/` 里，切账号就切设置。
 *
 * 这里钉住三件事：①每个账号一份配置、互不影响；②新账号没有自己的配置时先沿用已有账号的那份
 * （绝不用默认值顶掉用户已经调好的设置）；③老版本遗留在根目录的共享 `config.json` 会被搬进
 * 当前账号目录并改名，不会被误当成活动配置。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { BotStore } from '../lib/store.js';

let pass = 0;
let fail = 0;

function check(label, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${label}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${label}: ${error?.message ?? error}`);
  }
}

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `qqb-cfg-${tag}-`));
}

function accountDir(root, uin) {
  const dir = path.join(root, 'accounts', uin);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

check('每个账号一份配置，切账号就切设置', () => {
  const root = tmpRoot('per');
  const a = accountDir(root, '111');
  const b = accountDir(root, '222');

  const store = new BotStore(null, { root, dir: a });
  store.patchConfig({ persona: { name: '鱼鱼' }, qqnt: { pollMs: 4000 } });

  assert.equal(fs.existsSync(path.join(a, 'config.json')), true, 'A 账号目录里应该有 config.json');
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false, '根目录不该有活动配置');

  // 切到 B：A 的设置在 B 上不该生效（B 还没有自己的配置 → 沿用 A 的初始值，见下一个用例）
  store.patchConfig({ persona: { name: '二号' } });
  assert.equal(store.config.persona.name, '二号');
  assert.equal(fs.existsSync(path.join(b, 'config.json')), false, '没切过去之前 B 目录是空的');

  store.useDir(b);
  assert.equal(fs.existsSync(path.join(b, 'config.json')), true, '切过去后 B 要落一份自己的配置');
  assert.equal(JSON.parse(fs.readFileSync(path.join(a, 'config.json'), 'utf8')).persona.name, '二号', 'A 的那份被就地更新过');

  // 在 B 上改设置，不能影响 A 的文件
  store.patchConfig({ persona: { name: 'B号' } });
  const bCfg = JSON.parse(fs.readFileSync(path.join(b, 'config.json'), 'utf8'));
  assert.equal(bCfg.persona.name, 'B号');

  store.useDir(a);
  const aCfg = JSON.parse(fs.readFileSync(path.join(a, 'config.json'), 'utf8'));
  assert.equal(aCfg.persona.name, '二号', '切回 A 读到的是 A 自己的设置');
  assert.equal(store.config.qqnt.pollMs, 4000, 'A 的其它设置也在');
});

check('新账号没有配置时沿用已有账号的设置，而不是默认值', () => {
  const root = tmpRoot('seed');
  const a = accountDir(root, '111');
  const fresh = accountDir(root, '333');

  const store = new BotStore(null, { root, dir: a });
  store.patchConfig({ persona: { name: '鱼鱼', prompt: '别太客气' }, talk: { maxRounds: 5 } });

  // 新账号目录是空的：切过去应该继承 A 的配置
  store.useDir(fresh);
  assert.equal(store.config.persona.name, '鱼鱼', '新账号要继承已有设置');
  assert.equal(store.config.persona.prompt, '别太客气');
  assert.equal(store.config.talk.maxRounds, 5);
  assert.equal(fs.existsSync(path.join(fresh, 'config.json')), true, '继承后要落成这个账号自己的文件');
});

check('老版本留在根目录的共享配置会被搬进当前账号并改名', () => {
  const root = tmpRoot('legacy');
  const a = accountDir(root, '111');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ persona: { name: '共享的旧配置' } }), 'utf8');

  const store = new BotStore(null, { root, dir: a });
  assert.equal(store.config.persona.name, '共享的旧配置', '不能把旧设置丢掉');
  assert.equal(fs.existsSync(path.join(a, 'config.json')), true, '搬进账号目录');
  const leftovers = fs.readdirSync(root).filter((name) => name.startsWith('config.migrated-'));
  assert.equal(leftovers.length, 1, '根目录的旧文件要改名留档，避免被当成活动配置');
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false);
});

check('useDir 到同一个目录不重载、不丢内存改动', () => {
  const root = tmpRoot('same');
  const a = accountDir(root, '111');
  const store = new BotStore(null, { root, dir: a });
  store.patchConfig({ qqnt: { pollMs: 6000 } });
  assert.equal(store.useDir(a), false);
  assert.equal(store.config.qqnt.pollMs, 6000);
});

check('没读到配置时绝不覆盖已有的大文件', () => {
  const root = tmpRoot('guard');
  const a = accountDir(root, '111');
  const store = new BotStore(null, { root, dir: a });
  store.patchConfig({ persona: { name: '真实设置' } });
  const before = fs.statSync(path.join(a, 'config.json')).size;
  assert.ok(before > 2048, `默认配置应超过守卫阈值，实际 ${before}`);

  // 模拟「这一次启动没读到配置」：内存是默认值、标记未置位
  store.configLoadedFromDisk = false;
  store.config.enabled = false;
  store.saveConfig();

  const after = fs.readFileSync(path.join(a, 'config.json'), 'utf8');
  assert.equal(JSON.parse(after).persona.name, '真实设置', '原文件不能被默认值覆盖');
  const aside = fs.readdirSync(a).filter((name) => name.startsWith('config.json.fresh-'));
  assert.equal(aside.length, 1, '本次的默认值写到一边');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
