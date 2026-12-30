/**
 * M12 / A18：聊天 JSONL 损坏诊断回归。
 *
 * 盯住：
 *   1) readChatLog 继续返回有效 row[] 且不抛；坏行不再静默丢弃；
 *   2) inspectChatLog 区分 tail-incomplete（末行无换行且解析失败）与 corrupt-record；
 *   3) 异常行保留原文 rawBase64，写确定性旁路 `<chatlog>.broken-<sig>.json`，绝不改原 .jsonl；
 *   4) 旁路文件按确定性 hash 去重、不覆盖已有文件；日志/报表只报文件、行号，不报原文；
 *   5) appendChatLog 在末尾缺换行时先补换行，避免新记录粘在坏行后；失败仍返回 '';
 *   6) backfillIdentity 重写前保护坏行（sidecar）、坏行逐字节保留、原子写；
 *   7) 空行/空白行不算损坏；文件读失败（EBUSY）不抛、不改原文件。
 *
 * Run: node tests/chatlog-damage-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotStore } from '../lib/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-chatlog-damage-'));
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
const names = (dir, prefix) => fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const reportOf = (dir) => path.join(dir, 'report.json');
const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');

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

function chatStore(tag, key, text) {
  const dir = makeDir(tag);
  const logs = [];
  const store = new BotStore((kind, line) => logs.push({ kind, text: line }), { root: dir, dir });
  const file = store.chatLogFile(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return { dir, logs, store, file };
}

/* ------------------------------ 正常文件 ------------------------------ */

check('干净转写：有效行照常返回，不产生旁路/日志/报表损坏项', () => {
  const key = 'g:干净群';
  const { dir, logs, store, file } = chatStore(
    'clean',
    key,
    '{"text":"a","dir":"in"}\n{"text":"b","dir":"out"}\n',
  );
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.exists, true);
  assert.equal(inspected.lines, 2);
  assert.equal(inspected.nonBlank, 2);
  assert.equal(inspected.validCount, 2);
  assert.equal(inspected.issueCount, 0);
  assert.equal(inspected.tailIncomplete, 0);
  assert.equal(inspected.corruptRecords, 0);
  assert.equal(inspected.quarantine, null);
  assert.equal(inspected.signature, '');
  assert.deepEqual(store.readChatLog(key), [{ text: 'a', dir: 'in' }, { text: 'b', dir: 'out' }]);
  assert.deepEqual(names(path.dirname(file), path.basename(file)), [path.basename(file)]);
  assert.equal(logs.filter((entry) => /聊天记录|回填/.test(entry.text)).length, 0);
  assert.deepEqual(readJson(reportOf(dir)).chatLogs, {});
});

/* ------------------------------ 末行截断 ------------------------------ */

check('tail-incomplete：末行无换行且解析失败；原文进旁路、日志只报文件与行号', () => {
  const key = 'g:截断群';
  const raw = '{"text":"第一行"}\n{"text":"第二行"}\n{"partial SECRET_TAIL_RAW';
  const { dir, logs, store, file } = chatStore('tail', key, raw);
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.validCount, 2);
  assert.equal(inspected.issueCount, 1);
  assert.equal(inspected.tailIncomplete, 1);
  assert.equal(inspected.corruptRecords, 0);
  const issue = inspected.issues[0];
  assert.equal(issue.kind, 'tail-incomplete');
  assert.equal(issue.line, 3);
  assert.equal(issue.terminated, false);
  assert.equal(issue.reason, 'parse-error');
  assert.equal(issue.rawBase64, base64('{"partial SECRET_TAIL_RAW'));
  assert.equal(Buffer.from(issue.rawBase64, 'base64').toString('utf8'), '{"partial SECRET_TAIL_RAW');

  const quarantine = inspected.quarantine;
  assert.equal(quarantine.ok, true);
  assert.equal(quarantine.created, true);
  assert.equal(quarantine.basename, `${path.basename(file)}.broken-${inspected.signature}.json`);
  const sidecarPath = path.join(path.dirname(file), quarantine.basename);
  assert.equal(fs.existsSync(sidecarPath), true);
  const sidecar = readJson(sidecarPath);
  assert.equal(sidecar.kind, 'chatlog-quarantine');
  assert.equal(sidecar.source, path.basename(file));
  assert.equal(sidecar.signature, inspected.signature);
  assert.equal(sidecar.issues.length, 1);
  assert.equal(sidecar.issues[0].rawBase64, base64('{"partial SECRET_TAIL_RAW'));
  assert.equal(sidecar.issues[0].line, 3);
  assert.equal(sidecar.issues[0].kind, 'tail-incomplete');

  // 原 .jsonl 的字节一个都不能变
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  // 有效行照常返回
  assert.deepEqual(store.readChatLog(key), [{ text: '第一行' }, { text: '第二行' }]);

  // 日志/报表只报文件与行号，不报原文
  assert.ok(logs.some((entry) => entry.kind === 'warn' && entry.text.includes(`chats/${path.basename(file)}`) && entry.text.includes('第 3 行')));
  for (const entry of logs) {
    assert.equal(entry.text.includes('SECRET_TAIL_RAW'), false, '日志不应包含原文');
    assert.equal(entry.text.includes(base64('{"partial SECRET_TAIL_RAW')), false, '日志不应包含原文 base64');
  }
  const reportText = fs.readFileSync(reportOf(dir), 'utf8');
  assert.equal(reportText.includes('SECRET_TAIL_RAW'), false, 'report.json 不应包含原文');
  assert.equal(reportText.includes(base64('{"partial SECRET_TAIL_RAW')), false, 'report.json 不应包含原文 base64');
  const report = JSON.parse(reportText);
  const entry = report.chatLogs[`chats/${path.basename(file)}`];
  assert.ok(entry);
  assert.equal(entry.issueCount, 1);
  assert.equal(entry.tailIncomplete, 1);
  assert.equal(entry.signature, inspected.signature);
  assert.equal(entry.sidecar, quarantine.basename);
  assert.equal(entry.sidecarOk, true);
  assert.equal(entry.issues[0].line, 3);
  assert.equal('rawBase64' in entry.issues[0], false, '报表不应保存原文');
});

check('中间坏行 + 非对象行都是 corrupt-record；有效行照常返回', () => {
  const key = 'g:坏行群';
  const raw = '{"text":"ok1"}\n{broken SECRET_MID_RAW}\n{"text":"ok2"}\nnull\n[]\n';
  const { logs, store, file } = chatStore('corrupt-middle', key, raw);
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.validCount, 2);
  assert.equal(inspected.issueCount, 3);
  assert.equal(inspected.tailIncomplete, 0);
  assert.equal(inspected.corruptRecords, 3);
  assert.deepEqual(
    inspected.issues.map((issue) => [issue.line, issue.kind, issue.terminated, issue.reason]),
    [
      [2, 'corrupt-record', true, 'parse-error'],
      [4, 'corrupt-record', true, 'not-object'],
      [5, 'corrupt-record', true, 'not-object'],
    ],
  );
  assert.equal(inspected.issues[0].rawBase64, base64('{broken SECRET_MID_RAW}'));
  assert.equal(inspected.issues[1].rawBase64, base64('null'));
  assert.equal(inspected.issues[2].rawBase64, base64('[]'));
  assert.deepEqual(store.readChatLog(key), [{ text: 'ok1' }, { text: 'ok2' }]);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  const sidecarText = fs.readFileSync(inspected.quarantine.file, 'utf8');
  assert.equal(JSON.parse(sidecarText).issues.length, 3);
  assert.equal(logs.some((entry) => entry.text.includes('第 2、4、5 行')), true, logs.map((e) => e.text).join(' | '));
  for (const entry of logs) {
    assert.equal(entry.text.includes('SECRET_MID_RAW'), false);
    assert.equal(entry.text.includes(base64('{broken SECRET_MID_RAW}')), false);
  }
});

check('最后一行有换行但解析失败 = corrupt-record（不是 tail-incomplete）', () => {
  const key = 'g:换行坏行';
  const raw = '{"a":1}\n{broken\n';
  const { store } = chatStore('terminated-bad', key, raw);
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.validCount, 1);
  assert.equal(inspected.issueCount, 1);
  assert.equal(inspected.tailIncomplete, 0);
  assert.equal(inspected.corruptRecords, 1);
  assert.equal(inspected.issues[0].kind, 'corrupt-record');
  assert.equal(inspected.issues[0].line, 2);
  assert.equal(inspected.issues[0].terminated, true);
  assert.equal(fs.readFileSync(store.chatLogFile(key), 'utf8'), raw);
});

check('空行/空白行不算损坏；末尾没有换行的合法行照常返回', () => {
  const key = 'g:空行群';
  const raw = '\n{"text":"a"}\n   \n{"text":"b"}\n{"text":"c"}';
  const { logs, store, file } = chatStore('blanks', key, raw);
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.lines, 5);
  assert.equal(inspected.nonBlank, 3);
  assert.equal(inspected.validCount, 3);
  assert.equal(inspected.issueCount, 0);
  assert.equal(inspected.quarantine, null);
  assert.deepEqual(store.readChatLog(key), [{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
  assert.equal(names(path.dirname(file), path.basename(file)).length, 1, '不应创建旁路文件');
  assert.equal(logs.filter((entry) => /聊天记录/.test(entry.text)).length, 0);
});

/* ------------------------------ 去重 / 不覆盖 ------------------------------ */

check('旁路文件名确定性去重：重复检查同一个坏文件只保留一份', () => {
  const key = 'g:去重群';
  const raw = '{"a":1}\n{bad\n';
  const { logs, store } = chatStore('dedupe', key, raw);
  const first = store.inspectChatLog(key);
  const second = store.inspectChatLog(key);
  assert.equal(first.signature, second.signature);
  assert.equal(first.quarantine.basename, second.quarantine.basename);
  assert.equal(first.quarantine.created, true);
  assert.equal(second.quarantine.created, false);
  const sidecars = names(path.dirname(store.chatLogFile(key)), `${path.basename(store.chatLogFile(key))}.broken-`);
  assert.equal(sidecars.length, 1);
  assert.equal(logs.filter((entry) => entry.text.includes('异常行')).length, 1, '同一个坏文件不应反复刷日志');

  // 旁路文件被手工删掉后，再检查会按同一个名字重建
  fs.rmSync(first.quarantine.file);
  const third = store.inspectChatLog(key);
  assert.equal(third.quarantine.basename, first.quarantine.basename);
  assert.equal(third.quarantine.created, true);
  assert.equal(fs.existsSync(third.quarantine.file), true);
  assert.equal(names(path.dirname(store.chatLogFile(key)), `${path.basename(store.chatLogFile(key))}.broken-`).length, 1);
  assert.equal(fs.readFileSync(store.chatLogFile(key), 'utf8'), raw);
});

check('已有同名旁路文件绝不覆盖：内容不符时换确定性更长 hash 名', () => {
  const key = 'g:不覆盖群';
  const raw = '{"a":1}\n{bad}\n';
  const { store, file } = chatStore('no-clobber', key, raw);
  const probe = store.inspectChatLog(key, { quarantine: false });
  assert.equal(probe.quarantine, null);
  assert.equal(names(path.dirname(file), `${path.basename(file)}.broken-`).length, 0, 'quarantine:false 不写旁路');
  const conflicting = path.join(path.dirname(file), `${path.basename(file)}.broken-${probe.signature}.json`);
  fs.writeFileSync(conflicting, 'SENTINEL', 'utf8');
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.quarantine.ok, true);
  assert.notEqual(inspected.quarantine.basename, `${path.basename(file)}.broken-${probe.signature}.json`);
  assert.equal(fs.readFileSync(conflicting, 'utf8'), 'SENTINEL', '已有旁路文件不能被覆盖');
  assert.equal(JSON.parse(fs.readFileSync(inspected.quarantine.file, 'utf8')).issues[0].rawBase64, base64('{bad}'));
  const sidecars = names(path.dirname(file), `${path.basename(file)}.broken-`);
  assert.equal(sidecars.length, 2);
});

check('inspectChatLog(quarantine:false)：只检查不写旁路，但有效行照常返回', () => {
  const key = 'g:不写旁路';
  const raw = '{"a":1}\n{bad}\n';
  const { dir, store, file } = chatStore('no-quarantine', key, raw);
  const inspected = store.inspectChatLog(key, { quarantine: false });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.validCount, 1);
  assert.equal(inspected.issueCount, 1);
  assert.equal(inspected.quarantine, null);
  assert.equal(inspected.signature.length, 16);
  assert.equal(names(path.dirname(file), `${path.basename(file)}.broken-`).length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  const report = readJson(reportOf(dir));
  const entry = report.chatLogs[`chats/${path.basename(file)}`];
  assert.ok(entry);
  assert.equal(entry.sidecarOk, false);
  assert.equal(entry.sidecar, null);
});

/* ------------------------------ 文件占用 / 缺失 ------------------------------ */

check('聊天文件被占用（EBUSY）：readChatLog 返回 [] 不抛，不改原文件、不写旁路', () => {
  const key = 'g:占用群';
  const raw = '{"a":1}\n{bad}\n';
  const { dir, logs, store, file } = chatStore('ebusy', key, raw);
  const originalRead = fs.readFileSync;
  let rows;
  let inspected;
  withFsPatch(
    {
      readFileSync: function patchedRead(target, ...rest) {
        if (path.resolve(String(target)) === path.resolve(file)) {
          const error = new Error('simulated busy');
          error.code = 'EBUSY';
          throw error;
        }
        return originalRead.call(fs, target, ...rest);
      },
    },
    () => {
      rows = store.readChatLog(key);
      inspected = store.inspectChatLog(key);
    },
  );
  assert.deepEqual(rows, []);
  assert.equal(inspected.ok, false);
  assert.equal(inspected.error.code, 'EBUSY');
  assert.deepEqual(inspected.rows, []);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal(names(path.dirname(file), `${path.basename(file)}.broken-`).length, 0);
  assert.ok(logs.some((entry) => entry.kind === 'warn' && entry.text.includes('读取聊天记录失败') && entry.text.includes('EBUSY')));
  for (const entry of logs) assert.equal(entry.text.includes('{bad}'), false);
  const report = readJson(reportOf(dir));
  assert.ok(report.events.some((event) => event.text.includes('读取聊天记录失败')));
});

check('聊天文件不存在：inspect 正常返回空，readChatLog 返回 []', () => {
  const dir = makeDir('missing');
  const logs = [];
  const store = new BotStore((kind, text) => logs.push({ kind, text }), { root: dir, dir });
  const inspected = store.inspectChatLog('g:没有这个群');
  assert.equal(inspected.ok, true);
  assert.equal(inspected.exists, false);
  assert.deepEqual(inspected.rows, []);
  assert.deepEqual(inspected.issues, []);
  assert.equal(inspected.quarantine, null);
  assert.deepEqual(store.readChatLog('g:没有这个群'), []);
  assert.equal(logs.filter((entry) => /聊天记录/.test(entry.text)).length, 0);
});

/* ------------------------------ appendChatLog ------------------------------ */

check('appendChatLog：末尾缺换行时先补换行，新记录不粘在坏行后', () => {
  const key = 'g:追加群';
  const raw = '{"text":"a"}\n{"partial';
  const { store, file } = chatStore('append-no-newline', key, raw);
  const returned = store.appendChatLog(key, { text: '新行' });
  assert.equal(returned, file);
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(after, '{"text":"a"}\n{"partial\n{"text":"新行"}\n');
  assert.ok(after.startsWith(raw), '原坏行内容保持不变');
  const inspected = store.inspectChatLog(key);
  assert.equal(inspected.validCount, 2);
  assert.equal(inspected.issueCount, 1);
  assert.equal(inspected.issues[0].line, 2);
  assert.equal(inspected.issues[0].kind, 'corrupt-record');
  assert.equal(inspected.issues[0].terminated, true);
  assert.deepEqual(store.readChatLog(key), [{ text: 'a' }, { text: '新行' }]);
});

check('appendChatLog：已有换行/空文件时不额外插空行', () => {
  const key = 'g:追加换行群';
  const first = chatStore('append-newline', key, '{"text":"a"}\n');
  first.store.appendChatLog(key, { text: 'b' });
  assert.equal(fs.readFileSync(first.file, 'utf8'), '{"text":"a"}\n{"text":"b"}\n');
  assert.equal(first.store.inspectChatLog(key).validCount, 2);

  const second = chatStore('append-empty', key, '');
  second.store.appendChatLog(key, { text: 'first' });
  assert.equal(fs.readFileSync(second.file, 'utf8'), '{"text":"first"}\n');
});

check('appendChatLog 失败仍返回空串，原文件不动，并记录警告', () => {
  const key = 'g:追加失败群';
  const raw = '{"text":"a"}\n';
  const { logs, store, file } = chatStore('append-fail', key, raw);
  const originalAppend = fs.appendFileSync;
  const returned = withFsPatch(
    {
      appendFileSync: function patchedAppend(target, ...rest) {
        if (path.resolve(String(target)) === path.resolve(file)) {
          const error = new Error('simulated append failure');
          error.code = 'EACCES';
          throw error;
        }
        return originalAppend.call(fs, target, ...rest);
      },
    },
    () => store.appendChatLog(key, { text: '不会写进去' }),
  );
  assert.equal(returned, '');
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.ok(logs.some((entry) => entry.kind === 'warn' && entry.text.includes('写聊天记录失败')));
});

/* ------------------------------ backfillIdentity ------------------------------ */

check('backfillIdentity：改有效行、坏行逐字节保留、重写前写旁路、原子写', () => {
  const key = 'g:回填群';
  const row1 = { at: 'a', dir: 'in', name: '群友丙', uin: '', text: '旧话', episode: 1 };
  const row2 = { at: 'b', dir: 'in', name: '旁人', uin: '999', text: '别的事', episode: 2 };
  const badLine = '{not json SECRET_BACKFILL_RAW}';
  const tail = '{"tail":';
  const raw = `${JSON.stringify(row1)}\n${badLine}\n${JSON.stringify(row2)}\n${tail}`;
  const { dir, logs, store, file } = chatStore('backfill', key, raw);
  const done = store.backfillIdentity(key, { name: '群友丙', uin: '100000003' });
  assert.equal(done.filledUin, 1);
  assert.equal(done.renamed, 0);
  assert.equal(done.changed, 1);
  const after = fs.readFileSync(file, 'utf8');
  const lines = after.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(JSON.parse(lines[0]).uin, '100000003');
  assert.equal(JSON.parse(lines[0]).text, '旧话');
  assert.equal(JSON.parse(lines[0]).episode, 1);
  assert.equal(lines[1], badLine, '坏行必须逐字节保留');
  assert.equal(lines[2], JSON.stringify(row2), '无关有效行不进 JSON 重排');
  assert.equal(lines[3], tail, '末尾无换行的坏行保持原样');
  assert.equal(after, `${JSON.stringify({ ...row1, uin: '100000003' })}\n${badLine}\n${JSON.stringify(row2)}\n${tail}`);
  // 重写前已把坏行原文隔离
  const sidecars = names(path.dirname(file), `${path.basename(file)}.broken-`);
  assert.equal(sidecars.length, 1);
  const sidecar = readJson(path.join(path.dirname(file), sidecars[0]));
  assert.deepEqual(
    sidecar.issues.map((issue) => [issue.line, issue.kind, issue.rawBase64]),
    [
      [2, 'corrupt-record', base64(badLine)],
      [4, 'tail-incomplete', base64(tail)],
    ],
  );
  assert.ok(logs.some((entry) => entry.text.includes('异常行') && entry.text.includes('第 2、4 行')));
  for (const entry of logs) assert.equal(entry.text.includes('SECRET_BACKFILL_RAW'), false);
  // 有效行照常可搜
  assert.equal(store.searchChatLog(key, { query: '旧话' }).length, 1);
  assert.equal(store.readChatLog(key).length, 2);
  // 幂等：再次回填不再改文件
  const before = fs.readFileSync(file, 'utf8');
  const again = store.backfillIdentity(key, { name: '群友丙', uin: '100000003' });
  assert.equal(again.changed, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // 报表记录的是相对路径与行号，不含原文
  const reportText = fs.readFileSync(reportOf(dir), 'utf8');
  assert.equal(reportText.includes('SECRET_BACKFILL_RAW'), false);
  assert.equal(reportText.includes(base64(badLine)), false);
  assert.ok(readJson(reportOf(dir)).chatLogs[`chats/${path.basename(file)}`]);
});

check('backfillIdentity 保留 CRLF 行尾：改行用原行尾，坏行原样', () => {
  const key = 'g:CRLF群';
  const row = { at: 'a', dir: 'in', name: '群友甲', uin: '', text: '你好' };
  const raw = `${JSON.stringify(row)}\r\n{bad}\r\n`;
  const { store, file } = chatStore('backfill-crlf', key, raw);
  const done = store.backfillIdentity(key, { name: '群友甲', uin: '100000002' });
  assert.equal(done.filledUin, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), `${JSON.stringify({ ...row, uin: '100000002' })}\r\n{bad}\r\n`);
});

check('backfillIdentity 重写失败（rename 被占用）：原文件不动、临时文件清理、返回错误', () => {
  const key = 'g:回填失败群';
  const row = { at: 'a', dir: 'in', name: '群友甲', uin: '', text: '你好' };
  const raw = `${JSON.stringify(row)}\n`;
  const { store, file } = chatStore('backfill-fail', key, raw);
  const originalRename = fs.renameSync;
  const done = withFsPatch(
    {
      renameSync: function patchedRename(from, to) {
        if (path.resolve(String(to)) === path.resolve(file)) {
          const error = new Error('simulated busy');
          error.code = 'EBUSY';
          throw error;
        }
        return originalRename.call(fs, from, to);
      },
    },
    () => store.backfillIdentity(key, { name: '群友甲', uin: '100000002' }),
  );
  assert.ok(done.error, `应返回错误：${JSON.stringify(done)}`);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal(names(path.dirname(file), `${path.basename(file)}.tmp-`).length, 0);
  // 恢复后重试成功
  const retry = store.backfillIdentity(key, { name: '群友甲', uin: '100000002' });
  assert.equal(retry.filledUin, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').trim()).uin, '100000002');
});

/* ------------------------------ 收尾 ------------------------------ */

try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录清理失败不影响结果 */
}

console.log(`\nchatlog-damage: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log(failures.map((item) => `  - ${item}`).join('\n'));
  process.exitCode = 1;
}
