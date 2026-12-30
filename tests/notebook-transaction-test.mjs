/**
 * M11 / A17：小本本加密文件初始化事务与崩溃恢复矩阵回归。
 *
 * 盯住：
 *   1) init 先写 notes.key.pending / notes.bin.pending，从磁盘读回验证后才提交；
 *   2) 提交顺序先 key 后 bin；崩溃留下的 pending 按矩阵恢复；
 *   3) 正式 bin 存在但正式 key 缺失必须 fail-closed，绝不拿 pending key 覆盖/补建；
 *   4) pending 损坏/不完整/不匹配隔离成 *.broken-<ts>，不用于恢复；
 *   5) 读取失败/DPAPI 暂时不可用时保留 pending，不隔离、不覆盖；
 *   6) ACL 失败可见（返回结果 + 警告日志），DPAPI 不可用明确弱保护且不改回退语义；
 *   7) 保留原「丢 key 不覆盖 bin / 丢 bin 不重建」与格式兼容。
 *
 * 测试通过 deps 注入 DPAPI / ACL，通过临时替换 fs 方法模拟崩溃与读盘失败。
 * Run: node tests/notebook-transaction-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Notebook } from '../lib/notebook.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-notebook-tx-'));
let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(`${name} — ${error?.message ?? error}`);
    console.log(`FAIL ${name} — ${error?.message ?? error}`);
  }
}

function makeDir(tag) {
  const dir = path.join(root, tag);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const p = (dir, name) => path.join(dir, name);
const files = (dir) => fs.readdirSync(dir).sort();
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const brokenFiles = (dir) => files(dir).filter((name) => name.includes('.broken-'));
const pendingLeft = (dir) => files(dir).filter((name) => name === 'notes.key.pending' || name === 'notes.bin.pending');

function withFsPatch(overrides, fn) {
  const originals = {};
  for (const key of Object.keys(overrides)) {
    originals[key] = fs[key];
    fs[key] = overrides[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(originals)) fs[key] = originals[key];
  }
}

function makeBook(dir, extra = {}) {
  const logs = [];
  const book = new Notebook({ dir, log: (kind, text) => logs.push(`${kind}: ${text}`), ...extra });
  return { book, logs };
}

function throwsWith(fn, pattern) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'expected an error');
  if (pattern) assert.match(String(error.message), pattern);
  return error;
}

/* ------------------------------ 正常初始化 ------------------------------ */

check('正常 init：先 pending 验证再提交，返回 acl/dpapi，无 pending 残留', () => {
  const dir = makeDir('normal');
  const { book, logs } = makeBook(dir);
  const result = book.init('random');
  assert.equal(result.ok, true);
  assert.equal(result.initialized, true);
  assert.equal(result.cipher, 'random');
  assert.equal(typeof result.dpapi, 'boolean');
  assert.equal(typeof result.acl?.ok, 'boolean');
  assert.equal(book.lastAclResult, result.acl);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(pendingLeft(dir).length, 0);
  assert.equal(brokenFiles(dir).length, 0);
  const meta = readJson(p(dir, 'notes.key'));
  assert.equal(meta.version, 1);
  assert.equal(meta.cipher, 'random');
  assert.equal(typeof meta.wrapped, 'string');
  assert.ok(meta.wrapped.length > 0);
  assert.equal(meta.dpapi, result.dpapi);
  if (result.dpapi === false) {
    assert.ok(logs.some((line) => line.includes('DPAPI') && line.includes('弱保护')), 'DPAPI 不可用时必须明确记录弱保护');
  }
  const written = book.write({ text: '第一行', date: '2026-12-19' });
  assert.equal(written.ok, true);
  assert.equal(written.id, 1);
  const fresh = makeBook(dir).book;
  assert.equal(fresh.read().items[0].text, '第一行');
  assert.deepEqual([...pendingLeft(dir), ...brokenFiles(dir)], []);
});

/* ------------------------------ 恢复矩阵 ------------------------------ */

check('矩阵 1：无正式文件 + pending 完整 → 校验后按先 key 后 bin 恢复', () => {
  const dir = makeDir('pending-complete');
  makeBook(dir).book.write({ text: '待恢复', cipher: 'random' });
  fs.renameSync(p(dir, 'notes.key'), p(dir, 'notes.key.pending'));
  fs.renameSync(p(dir, 'notes.bin'), p(dir, 'notes.bin.pending'));
  const { book, logs } = makeBook(dir);
  assert.equal(book.exists(), true);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.key.pending')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), false);
  assert.equal(book.read().items[0].text, '待恢复');
  assert.ok(logs.some((line) => line.includes('恢复') && line.includes('先 key 后 bin')));
  const info = book.info();
  assert.equal(info.initialized, true);
  assert.equal(info.total, 1);
});

check('矩阵 2：正式 key 已提交 + pending bin → 用正式 key 校验后补提交', () => {
  const dir = makeDir('key-pending-bin');
  makeBook(dir).book.write({ text: '补提交', cipher: 'random' });
  fs.renameSync(p(dir, 'notes.bin'), p(dir, 'notes.bin.pending'));
  const keyBefore = fs.readFileSync(p(dir, 'notes.key'));
  const { book, logs } = makeBook(dir);
  assert.equal(book.exists(), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), false);
  assert.deepEqual(fs.readFileSync(p(dir, 'notes.key')), keyBefore, '正式 key 不应被改写');
  assert.equal(book.read().items[0].text, '补提交');
  assert.ok(logs.some((line) => line.includes('恢复') && line.includes('补提交 notes.bin')));
});

check('矩阵 3：正式 bin 在但正式 key 缺失 → fail-closed，绝不拿 pending key 覆盖/补建', () => {
  const dir = makeDir('bin-without-key');
  makeBook(dir).book.write({ text: '唯一数据', cipher: 'random' });
  const binBefore = fs.readFileSync(p(dir, 'notes.bin'));
  const keyBefore = fs.readFileSync(p(dir, 'notes.key'));
  fs.copyFileSync(p(dir, 'notes.key'), p(dir, 'notes.key.pending'));
  fs.copyFileSync(p(dir, 'notes.bin'), p(dir, 'notes.bin.pending'));
  fs.rmSync(p(dir, 'notes.key'));
  const { book, logs } = makeBook(dir);
  const error = throwsWith(() => book.write({ text: '新密钥', cipher: 'random' }), /不可恢复|不会覆盖|不重建/);
  assert.ok(error);
  assert.deepEqual(fs.readFileSync(p(dir, 'notes.bin')), binBefore, 'notes.bin 必须原样保留');
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false, '不能在写入时生成/恢复正式 notes.key');
  assert.equal(fs.readFileSync(p(dir, 'notes.key.pending'), 'utf8'), keyBefore.toString('utf8'), 'pending key 不应被使用或改写');
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), true, 'pending 文件保留现场');
  assert.equal(brokenFiles(dir).length, 0, 'fail-closed 场景不应把 pending 当损坏隔离');
  assert.ok(logs.some((line) => line.includes('fail-closed')));
  assert.ok(throwsWith(() => book.read()));
  assert.deepEqual(fs.readFileSync(p(dir, 'notes.bin')), binBefore);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
});

check('矩阵 4：正式 key + 损坏的 pending bin → 隔离 pending，不重建也不覆盖', () => {
  const dir = makeDir('key-corrupt-pending-bin');
  makeBook(dir).book.write({ text: '原数据', cipher: 'random' });
  const keyBefore = fs.readFileSync(p(dir, 'notes.key'));
  const corrupt = 'not-a-valid-ciphertext-SECRET';
  fs.renameSync(p(dir, 'notes.bin'), p(dir, 'notes.bin.pending'));
  fs.writeFileSync(p(dir, 'notes.bin.pending'), corrupt, 'utf8');
  const { book } = makeBook(dir);
  throwsWith(() => book.read(), /notes\.bin 不见了|不可恢复/);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false, '不能重建 notes.bin');
  assert.deepEqual(fs.readFileSync(p(dir, 'notes.key')), keyBefore);
  const broken = brokenFiles(dir);
  assert.equal(broken.length, 1);
  assert.match(broken[0], /^notes\.bin\.pending\.broken-/);
  assert.equal(fs.readFileSync(p(dir, broken[0]), 'utf8'), corrupt);
  throwsWith(() => book.write({ text: '还想写', cipher: 'random' }), /notes\.bin 不见了|不可恢复|不重建/);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
});

check('矩阵 5：无正式文件 + pending 损坏 → 隔离 .broken-* 后允许全新初始化', () => {
  const dir = makeDir('corrupt-pending');
  fs.writeFileSync(p(dir, 'notes.key.pending'), '{bad key', 'utf8');
  fs.writeFileSync(p(dir, 'notes.bin.pending'), 'garbage bin', 'utf8');
  const { book, logs } = makeBook(dir);
  const written = book.write({ text: '新本子', cipher: 'random' });
  assert.equal(written.ok, true);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(pendingLeft(dir).length, 0);
  const broken = brokenFiles(dir);
  assert.equal(broken.length, 2);
  const brokenKey = broken.find((name) => name.startsWith('notes.key.pending.broken-'));
  const brokenBin = broken.find((name) => name.startsWith('notes.bin.pending.broken-'));
  assert.ok(brokenKey && brokenBin);
  assert.equal(fs.readFileSync(p(dir, brokenKey), 'utf8'), '{bad key');
  assert.equal(fs.readFileSync(p(dir, brokenBin), 'utf8'), 'garbage bin');
  assert.equal(book.read().items[0].text, '新本子');
  assert.ok(logs.some((line) => line.includes('隔离')));
});

check('矩阵 6：pending 不完整（只有 key 或只有 bin）→ 隔离，不用于恢复', () => {
  const keyOnly = makeDir('pending-key-only');
  fs.writeFileSync(p(keyOnly, 'notes.key.pending'), '{"version":1,"cipher":"random","dpapi":false,"wrapped":"x"}', 'utf8');
  const first = makeBook(keyOnly);
  throwsWith(() => first.book.read(), /还没初始化/);
  assert.equal(fs.existsSync(p(keyOnly, 'notes.key')), false);
  assert.equal(fs.existsSync(p(keyOnly, 'notes.bin')), false);
  const brokenKeyOnly = brokenFiles(keyOnly);
  assert.equal(brokenKeyOnly.length, 1);
  assert.match(brokenKeyOnly[0], /^notes\.key\.pending\.broken-/);
  assert.equal(fs.existsSync(p(keyOnly, 'notes.key.pending')), false);
  assert.equal(first.book.write({ text: '重新开始', cipher: 'random' }).ok, true);

  const binOnly = makeDir('pending-bin-only');
  fs.writeFileSync(p(binOnly, 'notes.bin.pending'), 'garbage bin', 'utf8');
  const second = makeBook(binOnly);
  assert.equal(second.book.write({ text: '重新开始', cipher: 'random' }).ok, true);
  assert.equal(brokenFiles(binOnly).length, 1);
  assert.match(brokenFiles(binOnly)[0], /^notes\.bin\.pending\.broken-/);
  assert.equal(fs.readFileSync(p(binOnly, brokenFiles(binOnly)[0]), 'utf8'), 'garbage bin');
});

check('矩阵 7：pending key 与 pending bin 不匹配 → 一起隔离，不提交', () => {
  const dirA = makeDir('mismatch-a');
  const dirB = makeDir('mismatch-b');
  makeBook(dirA).book.write({ text: 'A', cipher: 'random' });
  makeBook(dirB).book.write({ text: 'B', cipher: 'random' });
  const dir = makeDir('mismatch');
  fs.copyFileSync(p(dirA, 'notes.key'), p(dir, 'notes.key.pending'));
  fs.copyFileSync(p(dirB, 'notes.bin'), p(dir, 'notes.bin.pending'));
  const { book } = makeBook(dir);
  const written = book.write({ text: '新', cipher: 'random' });
  assert.equal(written.ok, true);
  assert.equal(pendingLeft(dir).length, 0);
  assert.equal(brokenFiles(dir).length, 2);
  assert.equal(book.read().items[0].text, '新');
});

check('矩阵 8：pending key 元数据不合法（缺 cipher / dpapi）→ 当作损坏隔离', () => {
  const dir = makeDir('bad-pending-meta');
  const wrapped = Buffer.alloc(32, 7).toString('base64');
  fs.writeFileSync(p(dir, 'notes.key.pending'), JSON.stringify({ version: 1, wrapped }), 'utf8');
  fs.writeFileSync(p(dir, 'notes.bin.pending'), 'whatever', 'utf8');
  const { book, logs } = makeBook(dir);
  const written = book.write({ text: '全新开始', cipher: 'random' });
  assert.equal(written.ok, true);
  assert.equal(pendingLeft(dir).length, 0);
  const broken = brokenFiles(dir);
  assert.equal(broken.length, 2);
  const brokenKey = broken.find((name) => name.startsWith('notes.key.pending.broken-'));
  assert.ok(brokenKey);
  assert.equal(fs.readFileSync(p(dir, brokenKey), 'utf8'), JSON.stringify({ version: 1, wrapped }));
  assert.equal(book.read().items[0].text, '全新开始');
  assert.ok(logs.some((line) => line.includes('隔离')));
});

/* ------------------------------ 崩溃点模拟 ------------------------------ */

check('崩溃在 key 提交前：pending 留在原地，下次启动恢复（不丢初始化）', () => {
  const dir = makeDir('crash-key-commit');
  const originalRename = fs.renameSync;
  let error = null;
  const { book } = makeBook(dir);
  withFsPatch(
    {
      renameSync: function patchedRename(from, to) {
        if (String(from).endsWith('notes.key.pending') && String(to).endsWith('notes.key')) {
          const failure = new Error('simulated crash at key commit');
          failure.code = 'EACCES';
          throw failure;
        }
        return originalRename.call(fs, from, to);
      },
    },
    () => {
      try {
        book.write({ text: '崩溃前', cipher: 'random' });
      } catch (caught) {
        error = caught;
      }
    },
  );
  assert.ok(error);
  assert.match(String(error.message), /提交密钥失败/);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.key.pending')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), true);

  const { book: recovered, logs } = makeBook(dir);
  const page = recovered.read();
  assert.equal(page.total, 0);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(pendingLeft(dir).length, 0);
  assert.ok(logs.some((line) => line.includes('恢复') && line.includes('先 key 后 bin')));
});

check('崩溃在 bin 提交前：正式 key + pending bin，下次启动校验后补提交', () => {
  const dir = makeDir('crash-bin-commit');
  const originalRename = fs.renameSync;
  let error = null;
  const { book } = makeBook(dir);
  withFsPatch(
    {
      renameSync: function patchedRename(from, to) {
        if (String(from).endsWith('notes.bin.pending') && String(to).endsWith('notes.bin')) {
          const failure = new Error('simulated crash at bin commit');
          failure.code = 'EACCES';
          throw failure;
        }
        return originalRename.call(fs, from, to);
      },
    },
    () => {
      try {
        book.write({ text: '崩溃前', cipher: 'random' });
      } catch (caught) {
        error = caught;
      }
    },
  );
  assert.ok(error);
  assert.match(String(error.message), /提交密文失败/);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.key.pending')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), true);

  const { book: recovered, logs } = makeBook(dir);
  assert.equal(recovered.read().total, 0);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(pendingLeft(dir).length, 0);
  assert.ok(logs.some((line) => line.includes('恢复') && line.includes('补提交 notes.bin')));
  const after = recovered.write({ text: '恢复后写入', cipher: 'random' });
  assert.equal(after.ok, true);
  assert.equal(recovered.read().items[0].text, '恢复后写入');
});

check('崩溃在 pending key 写入时：不留下正式文件，pending 临时文件清理干净', () => {
  const dir = makeDir('crash-pending-key-write');
  const originalWrite = fs.writeFileSync;
  let error = null;
  const { book } = makeBook(dir);
  withFsPatch(
    {
      writeFileSync: function patchedWrite(target, ...rest) {
        if (String(target).includes('notes.key.pending')) {
          const failure = new Error('simulated write failure');
          failure.code = 'ENOSPC';
          throw failure;
        }
        return originalWrite.call(fs, target, ...rest);
      },
    },
    () => {
      try {
        book.write({ text: '写不进去', cipher: 'random' });
      } catch (caught) {
        error = caught;
      }
    },
  );
  assert.ok(error);
  assert.match(String(error.message), /写 notes\.key\.pending 失败/);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(pendingLeft(dir).length, 0);
  assert.equal(files(dir).filter((name) => name.includes('.tmp-')).length, 0);
  const { book: retry } = makeBook(dir);
  assert.equal(retry.write({ text: '重试成功', cipher: 'random' }).ok, true);
  assert.equal(retry.read().items[0].text, '重试成功');
});

check('崩溃在 pending bin 写入时：pending key 下次被隔离，全新初始化成功', () => {
  const dir = makeDir('crash-pending-bin-write');
  const originalWrite = fs.writeFileSync;
  let error = null;
  const { book } = makeBook(dir);
  withFsPatch(
    {
      writeFileSync: function patchedWrite(target, ...rest) {
        if (String(target).includes('notes.bin.pending')) {
          const failure = new Error('simulated write failure');
          failure.code = 'ENOSPC';
          throw failure;
        }
        return originalWrite.call(fs, target, ...rest);
      },
    },
    () => {
      try {
        book.write({ text: '写不进去', cipher: 'random' });
      } catch (caught) {
        error = caught;
      }
    },
  );
  assert.ok(error);
  assert.match(String(error.message), /写 notes\.bin\.pending 失败/);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.key.pending')), true, 'pending key 留在原地，等下次隔离/恢复');
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), false);
  const { book: next } = makeBook(dir);
  const written = next.write({ text: '全新开始', cipher: 'random' });
  assert.equal(written.ok, true);
  assert.equal(pendingLeft(dir).length, 0);
  assert.equal(brokenFiles(dir).length, 1);
  assert.match(brokenFiles(dir)[0], /^notes\.key\.pending\.broken-/);
  assert.equal(next.read().items[0].text, '全新开始');
});

/* ------------------------------ 读回验证 ------------------------------ */

check('读回验证失败（pending bin 读回无法解密）：隔离 pending 并拒绝提交', () => {
  const dir = makeDir('verify-bin-fail');
  const originalRead = fs.readFileSync;
  const pendingBin = p(dir, 'notes.bin.pending');
  let error = null;
  const { book } = makeBook(dir);
  withFsPatch(
    {
      readFileSync: function patchedRead(target, ...rest) {
        if (path.resolve(String(target)) === path.resolve(pendingBin)) return 'corrupted-on-readback';
        return originalRead.call(fs, target, ...rest);
      },
    },
    () => {
      try {
        book.init('random');
      } catch (caught) {
        error = caught;
      }
    },
  );
  assert.ok(error);
  assert.match(String(error.message), /校验失败/);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(pendingLeft(dir).length, 0, '损坏的 pending 应被隔离');
  assert.equal(brokenFiles(dir).length, 2);
  const { book: retry } = makeBook(dir);
  assert.equal(retry.write({ text: '重试成功', cipher: 'random' }).ok, true);
});

check('DPAPI 解回的 key 与刚生成的 key 不一致：验证失败并隔离 pending', () => {
  const dir = makeDir('verify-key-mismatch');
  const deps = {
    dpapi: (input, direction) => (direction === 'protect' ? 'wrapped-placeholder' : Buffer.alloc(32, 9).toString('base64')),
  };
  const { book, logs } = makeBook(dir, { deps });
  const error = throwsWith(() => book.init('random'), /校验失败/);
  assert.match(String(error.message), /key-mismatch/);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(pendingLeft(dir).length, 0);
  assert.equal(brokenFiles(dir).length, 2);
  assert.ok(logs.some((line) => line.includes('隔离')));
  const { book: retry } = makeBook(dir);
  assert.equal(retry.write({ text: '重试成功', cipher: 'random' }).ok, true);
});

check('恢复时 DPAPI 暂时不可用：保留 pending 不隔离，报错不覆盖', () => {
  const dir = makeDir('recovery-dpapi-down');
  let protectedKey = '';
  const depsUp = {
    dpapi: (input, direction) => {
      if (direction === 'protect') {
        protectedKey = input;
        return 'wrapped-by-test';
      }
      return protectedKey;
    },
  };
  makeBook(dir, { deps: depsUp }).book.write({ text: '需要 DPAPI', cipher: 'random' });
  const meta = readJson(p(dir, 'notes.key'));
  assert.equal(meta.dpapi, true, '测试前提：pending key 应为 DPAPI 模式');
  fs.renameSync(p(dir, 'notes.key'), p(dir, 'notes.key.pending'));
  fs.renameSync(p(dir, 'notes.bin'), p(dir, 'notes.bin.pending'));
  const { book } = makeBook(dir, { deps: { dpapi: () => null } });
  const error = throwsWith(() => book.read(), /恢复未完成|DPAPI/);
  assert.ok(error);
  assert.equal(fs.existsSync(p(dir, 'notes.key')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), false);
  assert.equal(fs.existsSync(p(dir, 'notes.key.pending')), true, '暂时不可用时必须保留 pending');
  assert.equal(fs.existsSync(p(dir, 'notes.bin.pending')), true);
  assert.equal(brokenFiles(dir).length, 0, '暂时不可用不应被当作损坏隔离');
  // DPAPI 恢复后，同一份 pending 还能正常恢复
  const { book: recovered } = makeBook(dir, { deps: depsUp });
  assert.equal(recovered.read().items[0].text, '需要 DPAPI');
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
});

/* ------------------------------ ACL / DPAPI 可见性 ------------------------------ */

check('tightenAcl 失败可见：init 返回 acl 结果、写警告日志、info 暴露 acl、文件仍可用', () => {
  const dir = makeDir('acl-fail');
  const { book, logs } = makeBook(dir, { deps: { tightenAcl: () => ({ ok: false, reason: 'test-denied' }) } });
  const result = book.init('random');
  assert.equal(result.ok, true);
  assert.equal(result.initialized, true);
  assert.equal(result.acl.ok, false);
  assert.equal(result.acl.reason, 'test-denied');
  assert.equal(book.lastAclResult.ok, false);
  assert.ok(logs.some((line) => line.includes('收紧 notes.key 权限失败') && line.includes('test-denied')));
  assert.equal(fs.existsSync(p(dir, 'notes.key')), true);
  assert.equal(fs.existsSync(p(dir, 'notes.bin')), true);
  assert.equal(pendingLeft(dir).length, 0);
  const info = book.info();
  assert.equal(info.initialized, true);
  assert.ok(info.acl && info.acl.ok === false && info.acl.reason === 'test-denied');
  const fresh = makeBook(dir).book;
  assert.equal(fresh.write({ text: 'ACL 失败不影响功能', cipher: 'random' }).ok, true);
  assert.equal(fresh.read().total, 1);
});

check('DPAPI 不可用：保持仅 ACL 回退语义，明确弱保护日志，格式仍可读', () => {
  const dir = makeDir('weak-dpapi');
  const { book, logs } = makeBook(dir, { deps: { dpapi: () => null, tightenAcl: () => ({ ok: true }) } });
  const result = book.init('random');
  assert.equal(result.ok, true);
  assert.equal(result.initialized, true);
  assert.equal(result.dpapi, false);
  assert.equal(result.acl.ok, true);
  const meta = readJson(p(dir, 'notes.key'));
  assert.equal(meta.dpapi, false);
  assert.equal(meta.wrapped, Buffer.from(meta.wrapped, 'base64').toString('base64'));
  assert.equal(Buffer.from(meta.wrapped, 'base64').length, 32);
  assert.ok(logs.some((line) => line.includes('DPAPI') && line.includes('弱保护')));
  assert.ok(logs.some((line) => line.includes('小本本已初始化') && line.includes('仅 ACL')));
  // 默认实例（DPAPI 不可用或可用都不影响 meta.dpapi=false 的读取）能正常读回
  const fresh = makeBook(dir).book;
  assert.equal(fresh.write({ text: '回退模式', cipher: 'random' }).ok, true);
  assert.equal(fresh.read().items[0].text, '回退模式');
  assert.equal(fresh.info().dpapi, false);
});

/* ------------------------------ 收尾 ------------------------------ */

try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录清理失败不影响结果 */
}

console.log(`\nnotebook-transaction: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log(failures.map((item) => `  - ${item}`).join('\n'));
  process.exitCode = 1;
}
