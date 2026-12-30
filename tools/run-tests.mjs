// 一次跑完 tests/ 下所有 *-test.mjs。
//
//   node tools/run-tests.mjs          全量
//   node tools/run-tests.mjs dedupe   只跑名字里带 dedupe 的
//   node tools/run-tests.mjs --list   只列名字
//
// 判定只看子进程的 exit code：每个测试脚本自己把失败写成非 0 退出。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'tests');
const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const listOnly = process.argv.includes('--list');

if (!fs.existsSync(dir)) {
  console.error(`找不到测试目录：${dir}`);
  process.exit(1);
}

const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('-test.mjs'))
  .filter((f) => (args.length === 0 ? true : args.some((a) => f.includes(a))))
  .sort();

if (files.length === 0) {
  console.error('没有匹配的测试文件');
  process.exit(1);
}
if (listOnly) {
  for (const f of files) console.log(f);
  process.exit(0);
}

const started = Date.now();
const failed = [];
console.log(`跑 ${files.length} 个测试文件（${dir}）\n`);

for (const f of files) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [path.join(dir, f)], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ms = Date.now() - t0;
  const stdout = (res.stdout || '').trimEnd();
  const tail = stdout.split('\n').filter(Boolean).slice(-1)[0] || '';
  const ok = res.status === 0;
  if (!ok) failed.push({ file: f, status: res.status, signal: res.signal, stdout, stderr: res.stderr });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.padEnd(30)} ${String(ms).padStart(6)}ms  ${tail}`);
}

const total = Date.now() - started;
console.log(`\n${files.length - failed.length}/${files.length} 通过，用时 ${(total / 1000).toFixed(1)}s`);

if (failed.length > 0) {
  console.log('\n失败详情：');
  for (const item of failed) {
    console.log(`\n--- ${item.file} (exit=${item.status}${item.signal ? `, signal=${item.signal}` : ''})`);
    const lines = (item.stdout || '').split('\n').filter((l) => /FAIL|fail|错误|Assertion|assert/i.test(l));
    for (const l of lines.slice(-8)) console.log(`  ${l}`);
    if (item.stderr) console.log(`  stderr: ${String(item.stderr).trim().split('\n').slice(-3).join(' / ')}`);
  }
  process.exitCode = 1;
}
