// 单条消息里的 JSON 壳清洗：回复只有一条，插件不再按行拆条。
// Run with: node reply-format-test.mjs
import { normalizeReply, unwrapJsonReply } from '../lib/util.js';

let passed = 0;
const failed = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    return;
  }
  failed.push(`${name}${detail ? ` —— ${detail}` : ''}`);
}

// 1. The two shapes seen in a live group chat.
check('单条数组取出正文', normalizeReply('["示例消息一"]') === '示例消息一', JSON.stringify(normalizeReply('["示例消息一"]')));
check('多条数组变成多行文本', normalizeReply('["示例消息二", "示例消息三"]') === '示例消息二\n示例消息三', JSON.stringify(normalizeReply('["示例消息二", "示例消息三"]')));
check('残留的方括号与引号一个都不剩', !normalizeReply('["示例消息二", "示例消息三"]').match(/["[\]']/));

// 2. Single quotes (not valid JSON) still get salvaged.
check("单引号数组也能救回", normalizeReply("['收到', '这就来']") === '收到\n这就来', JSON.stringify(normalizeReply("['收到', '这就来']")));

// 3. Fenced JSON answer.
check('代码围栏里的数组救回', normalizeReply('```json\n["a", "b"]\n```') === 'a\nb', JSON.stringify(normalizeReply('```json\n["a", "b"]\n```')));

// 4. Object shapes some models like.
check('对象取 text 字段', normalizeReply('{"text": "在的，咋啦"}') === '在的，咋啦', JSON.stringify(normalizeReply('{"text": "在的，咋啦"}')));
check('对象取 messages 数组', normalizeReply('{"messages": ["一", "二"]}') === '一\n二', JSON.stringify(normalizeReply('{"messages": ["一", "二"]}')));

// 5. Ordinary text must survive untouched.
check('普通文本不变', normalizeReply('就这？') === '就这？');
check('带方括号的普通文本不变', normalizeReply('他说[笑]了一下') === '他说[笑]了一下');

// 6. Not-quite-JSON: leave it alone rather than guess.
check('残缺数组原样保留', normalizeReply('["没闭合"') === '["没闭合"', JSON.stringify(normalizeReply('["没闭合"')));
check('空壳不发送', normalizeReply('[]') === '', JSON.stringify(normalizeReply('[]')));
check('空串数组不发送', normalizeReply('[""]') === '', JSON.stringify(normalizeReply('[""]')));
check('纯对象壳不发送', normalizeReply('{"n": 1}') === '', JSON.stringify(normalizeReply('{"n": 1}')));

// 7. unwrapJsonReply contract used by the reply path.
check('unwrapJsonReply 对普通文本返回 null', unwrapJsonReply('就这？') === null);
check('unwrapJsonReply 对空壳返回空串', unwrapJsonReply('[""]') === '');
check('unwrapJsonReply 对单条返回正文', unwrapJsonReply('["唯一一条"]') === '唯一一条');

// 8. Empty input.
check('normalizeReply 对空串返回空', normalizeReply('') === '');
check('normalizeReply 对空白返回空', normalizeReply('   \n  ') === '');

if (failed.length > 0) {
  console.log(`失败 ${failed.length} 项：`);
  for (const item of failed) console.log(' - ' + item);
  process.exit(1);
}
console.log(`ALL PASS（${passed} 项）`);
