import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Notebook } from '../lib/notebook.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-notebook-'));
const dir = path.join(root, 'account');
fs.mkdirSync(dir, { recursive: true });

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok ${passed + failed} - ${name}`);
    console.log(`  ${error?.message ?? error}`);
  }
}
function throws(fn, match) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'expected an error');
  if (match) assert.match(String(error.message), match);
}

const logs = [];
const log = (kind, text) => logs.push(`${kind}: ${text}`);

// ---------- 初始写入 / 加密落盘 ----------
const book = new Notebook({ dir, log });
const first = book.write({ text: '今天学会用尾巴打招呼', date: '2026-12-11', cipher: 'random' });
check('首次写入自动初始化并返回行号', () => {
  assert.equal(first.ok, true);
  assert.equal(first.id, 1);
  assert.equal(first.total, 1);
});
check('两份文件都已落盘', () => {
  assert.ok(fs.existsSync(path.join(dir, 'notes.key')));
  assert.ok(fs.existsSync(path.join(dir, 'notes.bin')));
});
check('notes.bin 是密文（不含明文）', () => {
  const raw = fs.readFileSync(path.join(dir, 'notes.bin'), 'utf8');
  assert.equal(raw.includes('尾巴'), false);
  assert.equal(raw.includes('2026-12-11'), false);
});
check('notes.key 不含明文密钥（DPAPI 有效时）', () => {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'notes.key'), 'utf8'));
  assert.equal(meta.cipher, 'random');
  assert.ok(typeof meta.wrapped === 'string' && meta.wrapped.length > 0);
});
check('第二次写入不需要再传 cipher', () => {
  const second = book.write({ text: '第二行', date: '2026-12-11' });
  assert.equal(second.id, 2);
});

// ---------- 分页读 ----------
check('分页读：25 行时共 3 页、每页 10 条', () => {
  for (let i = 0; i < 23; i += 1) book.write({ text: `行 ${i + 3}`, date: '2026-12-10' });
  const page2 = book.read({ page: 2 });
  assert.equal(page2.mode, 'page');
  assert.equal(page2.total, 25);
  assert.equal(page2.pages, 3);
  assert.equal(page2.items.length, 10);
  assert.equal(page2.hasNext, true);
  const last = book.read({ page: 99 });
  assert.equal(last.page, 3);
  assert.equal(last.items.length, 5);
  assert.equal(last.hasNext, false);
});
check('不给参数默认第 1 页', () => {
  const page1 = book.read();
  assert.equal(page1.page, 1);
  assert.equal(page1.items.length, 10);
});

// ---------- 按日期 / 范围读 ----------
check('按日期读回当天全部', () => {
  const day = book.read({ date: '2026-12-11' });
  assert.equal(day.mode, 'date');
  assert.equal(day.total, 2);
  assert.ok(day.items.every((line) => line.date === '2026-12-11'));
});
check('按范围读回范围内全部', () => {
  const range = book.read({ from: '2026-12-10', to: '2026-12-10' });
  assert.equal(range.mode, 'range');
  assert.equal(range.total, 23);
});

// ---------- 改 / 删 ----------
check('改行：文本变、日期与行号不变', () => {
  const edited = book.edit({ id: 1, text: '改过的第一行' });
  assert.equal(edited.id, 1);
  const page1 = book.read({ page: 1 });
  const line1 = page1.items.find((line) => line.id === 1);
  assert.equal(line1.text, '改过的第一行');
  assert.equal(line1.date, '2026-12-11');
});
check('改不存在的行会报错', () => {
  throws(() => book.edit({ id: 999, text: 'x' }), /没有第 999 行/);
});
check('按 ids 删除', () => {
  const removed = book.remove({ ids: [1, 2] });
  assert.equal(removed.removed, 2);
  assert.equal(removed.total, 23);
});
check('按日期范围删除', () => {
  const removed = book.remove({ from: '2026-12-10', to: '2026-12-10' });
  assert.equal(removed.removed, 23);
  assert.equal(book.info().total, 0);
});

// ---------- 输入约束 ----------
check('超过 200 字拒绝', () => {
  throws(() => book.write({ text: '啊'.repeat(201) }), /最多 200 字/);
});
check('空文本拒绝', () => {
  throws(() => book.write({ text: '   ' }), /不能为空/);
});
check('坏日期拒绝', () => {
  throws(() => book.write({ text: 'x', date: '2026-2-30' }), /YYYY-MM-DD/);
});
check('date 与 from/to 互斥', () => {
  throws(() => book.read({ date: '2026-12-11', from: '2026-12-10' }), /二选一/);
});

// ---------- 口令模式与密钥丢失 ----------
const otherDir = path.join(root, 'account-pass');
fs.mkdirSync(otherDir, { recursive: true });
const book2 = new Notebook({ dir: otherDir, log });
book2.write({ text: '口令本子', cipher: 'passphrase', passphrase: 'fish-fish-2026' });
check('口令模式能用新实例自动解锁（DPAPI）', () => {
  const fresh = new Notebook({ dir: otherDir, log });
  const page = fresh.read();
  assert.equal(page.total, 1);
  assert.equal(page.items[0].text, '口令本子');
});
check('口令太短拒绝', () => {
  const third = path.join(root, 'account-bad');
  fs.mkdirSync(third, { recursive: true });
  throws(() => new Notebook({ dir: third, log }).write({ text: 'x', cipher: 'passphrase', passphrase: 'short' }), /至少 6/);
});

check('notes.key 丢失后不可恢复', () => {
  fs.rmSync(path.join(dir, 'notes.key'));
  const fresh = new Notebook({ dir, log });
  throws(() => fresh.read(), /还没初始化|不可恢复/);
});
check('notes.bin 丢失时不会偷偷重建', () => {
  fs.rmSync(path.join(otherDir, 'notes.bin'));
  const fresh = new Notebook({ dir: otherDir, log });
  throws(() => fresh.write({ text: '还想写' }), /不可恢复|不重建/);
});
check('notes.key 丢失后再次写入被拒绝，且原密文不被覆盖', () => {
  const binPath = path.join(dir, 'notes.bin');
  const before = fs.readFileSync(binPath);
  const fresh = new Notebook({ dir, log });
  throws(() => fresh.write({ text: 'replacement' }), /不可恢复|不会覆盖|不重建/);
  assert.deepEqual(fs.readFileSync(binPath), before, 'notes.bin 必须原样保留');
  assert.equal(fs.existsSync(path.join(dir, 'notes.key')), false, '不能在写入时重建 notes.key');
});

// ---------- 跟随目录切换（一个 QQ 号一本本子） ----------
const dirA = path.join(root, 'account-a');
const dirB = path.join(root, 'account-b');
fs.mkdirSync(dirA, { recursive: true });
fs.mkdirSync(dirB, { recursive: true });
const moving = new Notebook({ dir: dirA, log });
moving.write({ text: 'A 号本子的第一行', cipher: 'random' });
check('rebind 后读到的是新目录的空本子', () => {
  assert.equal(moving.rebind(dirB), true);
  const fresh = new Notebook({ dir: dirB, log });
  throws(() => fresh.read(), /还没初始化/);
  moving.write({ text: 'B 号本子的第一行', cipher: 'random' });
  assert.equal(moving.read().total, 1);
});
check('rebind 回旧目录仍能读到旧内容（数据没串号）', () => {
  assert.equal(moving.rebind(dirA), true);
  const page = moving.read();
  assert.equal(page.total, 1);
  assert.equal(page.items[0].text, 'A 号本子的第一行');
  const fresh = new Notebook({ dir: dirB, log });
  assert.equal(fresh.read().items[0].text, 'B 号本子的第一行');
});

// ---------- 收尾 ----------
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录清理失败不影响结果 */
}

console.log(`\nnotebook: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
