/**
 * qq_say 的 `messages` 参数解析（lib/util.js `parseMessageList`）回归测试。
 *
 * 背景：2026-12-12 02:53 模型把 `messages` 写成 `"[\"…\"]]"`（多一个 `]`），
 * 旧的兜底逻辑救不回来就「原文照发」，方括号和引号直接进了群。这里要求：
 * 看起来像 JSON 的参数必须解析出文字，解析不了就报错（让模型重发），
 * 绝不让残壳原样发出去。
 */

import assert from 'node:assert/strict';

import { parseMessageList } from '../lib/util.js';

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

check('数组直通', () => {
  assert.deepEqual(parseMessageList(['第一句', '第二句']).texts, ['第一句', '第二句']);
});

check('JSON 字符串解析', () => {
  assert.deepEqual(parseMessageList('["第一句","第二句"]').texts, ['第一句', '第二句']);
});

check('多一个 ] 的残壳也能救回来（真实事故）', () => {
  const broken = '["那你给我留个默认的本子名，不用每次都问我"]]';
  assert.deepEqual(parseMessageList(broken).texts, ['那你给我留个默认的本子名，不用每次都问我']);
});

check('缺逗号也能按引号捞回文字', () => {
  assert.deepEqual(parseMessageList('["a" "b"]').texts, ['a', 'b']);
});

check('嵌套数组摊平', () => {
  assert.deepEqual(parseMessageList([['a'], 'b']).texts, ['a', 'b']);
});

check('对象壳取 messages', () => {
  assert.deepEqual(parseMessageList({ messages: ['a'] }).texts, ['a']);
});

check('纯文本直通（不误伤方括号正常句子）', () => {
  assert.deepEqual(parseMessageList('他说[原话]是这样').texts, ['他说[原话]是这样']);
});

check('空数组不发言', () => {
  assert.deepEqual(parseMessageList('[]').texts, []);
});

check('无法解析的 JSON 壳要报错，而不是原文照发', () => {
  const result = parseMessageList('{"messages": }');
  assert.equal(result.ok, false);
  assert.ok(result.error);
});

check('转义引号能还原', () => {
  assert.deepEqual(parseMessageList('["他说：\\"好\\""]').texts, ['他说："好"']);
});

console.log(`reply-args-test: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
