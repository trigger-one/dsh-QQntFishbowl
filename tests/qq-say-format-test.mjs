/**
 * qq_say 的 messages 参数必须「怎么来都对」：模型偶尔把数组写成 JSON 字符串
 * （`"[\"第一句\", \"第二句\"]"`）或把整句包在 `[...]` 里，过去这些方括号和引号会被
 * 原样发进群（线上出现过多次）。
 *
 * 触发链路：模型 → qq_say 工具 → engine.sayInTurn()，而 sayInTurn 只做了 trim 与旁白过滤，
 * 没有经过 normalizeReply/unwrapJsonReply（那是定时任务 splitReply 才走的路径）。
 *
 * Run: node tests/qq-say-format-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

function makeStore() {
  const config = defaultConfig();
  config.enabled = true;
  const state = {
    chats: {},
    bot: { selfId: '', nickname: '' },
    people: {},
    names: {},
    stats: { received: 0, replied: 0, sent: 0, errors: 0 },
    usage: {},
  };
  return {
    config,
    state,
    addLog() {},
    bumpStat(name) {
      state.stats[name] = (state.stats[name] ?? 0) + 1;
    },
    touchChat(key, patch) {
      state.chats[key] = { ...(state.chats[key] ?? {}), ...patch };
    },
    recordUsage() {},
    saveState() {},
    appendChatLog() {
      return '';
    },
  };
}

const store = makeStore();
const engine = new ChatEngine({ store, log: () => {} });
const KEY = 'g:格式测试';
const sent = [];
engine.client = {
  connected: true,
  status: () => ({ chat: '格式测试', chatKind: 'group' }),
  sendText: async (chatType, target, text) => {
    sent.push({ chatType, target, text });
    return { ok: true };
  },
};

async function run(messages) {
  sent.length = 0;
  const result = await engine.sayInTurn({ messages }, KEY);
  return { sent: sent.map((item) => item.text), result };
}

let failed = 0;
const check = (ok, message, detail = '') => {
  if (ok) console.log(`PASS ${message}`);
  else {
    console.log(`FAIL ${message}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

/* 1. 线上原样：单个元素、带方括号与双引号 */
{
  const r = await run('["示例消息"]');
  check(
    r.sent.length === 1 && r.sent[0] === '示例消息',
    '单元素 JSON 字符串：不带括号引号',
    JSON.stringify(r.sent),
  );
}

/* 2. 线上原样：两个元素被写成一个 JSON 字符串，应拆成两条 */
{
  const r = await run('["示例第一句", "示例第二句"]');
  check(
    r.sent.length === 2 && r.sent[0] === '示例第一句' && r.sent[1] === '示例第二句',
    '双元素 JSON 字符串：拆成两条发',
    JSON.stringify(r.sent),
  );
}

/* 3. 数组里再套一个 JSON 字符串 */
{
  const r = await run(['["示例：多打了两个括号"]']);
  check(
    r.sent.length === 1 && r.sent[0] === '示例：多打了两个括号',
    '数组元素是 JSON 字符串：拆回纯文本',
    JSON.stringify(r.sent),
  );
}

/* 4. 嵌套数组 */
{
  const r = await run([['第一句', '第二句']]);
  check(r.sent.length === 2 && r.sent.join('|') === '第一句|第二句', '嵌套数组：摊平成两条', JSON.stringify(r.sent));
}

/* 5. 合法的方括号内容不能被误伤 */
{
  const r = await run(['他说[原话]是这样']);
  check(r.sent.length === 1 && r.sent[0] === '他说[原话]是这样', '普通方括号原样保留', JSON.stringify(r.sent));
}

/* 6. 超过 3 条时仍只发 3 条 */
{
  const r = await run('["一","二","三","四"]');
  check(r.sent.length === 3 && r.sent.join('|') === '一|二|三', '超过三条仍截到三条', JSON.stringify(r.sent));
}

/* 7. 包在 JSON 里的旁白也要被拦 */
{
  const r = await run('["（我插不上，这轮就不出声了）"]');
  check(r.sent.length === 0, 'JSON 里的旁白不发', JSON.stringify(r.sent));
}

/* 8. 正常字符串数组照旧逐条发 */
{
  const r = await run(['第一句', '第二句']);
  check(r.sent.length === 2 && r.sent.join('|') === '第一句|第二句', '正常数组逐条发', JSON.stringify(r.sent));
}

/* 9. 单个普通字符串照旧一条 */
{
  const r = await run('普通的一句话');
  check(r.sent.length === 1 && r.sent[0] === '普通的一句话', '普通字符串一条', JSON.stringify(r.sent));
}

/* 10. 多层嵌套，与普通文本混排（模型有时只包住其中一句） */
{
  const r = await run([['一条'], ['二条']]);
  check(r.sent.length === 2 && r.sent.join('|') === '一条|二条', '多层嵌套数组：摊平', JSON.stringify(r.sent));
}
{
  const r = await run(['正常一句', '["嵌套一条", "嵌套两条"]']);
  check(
    r.sent.length === 3 && r.sent[0] === '正常一句' && r.sent[2] === '嵌套两条',
    '普通文本与 JSON 字符串混排',
    JSON.stringify(r.sent),
  );
}

/* 11. 对象形态：工具参数本身是对象，或模型把对象写成 JSON 字符串 */
{
  const r = await run({ messages: ['甲', '乙'] });
  check(r.sent.length === 2 && r.sent[1] === '乙', '{ messages: [...] } 被展开', JSON.stringify(r.sent));
}
{
  const r = await run({ text: '对象里的正文' });
  check(r.sent.length === 1 && r.sent[0] === '对象里的正文', '{ text } 取正文', JSON.stringify(r.sent));
}
{
  const r = await run('{"messages": ["包在 JSON 对象里的甲", "乙"]}');
  check(
    r.sent.length === 2 && r.sent[0] === '包在 JSON 对象里的甲',
    '对象形态的 JSON 字符串',
    JSON.stringify(r.sent),
  );
}

/* 12. 残缺数组：能捞出文字就捞，捞不出来就报错、整句不发（2026-12-12 事故后收紧） */
{
  const r = await run('["没闭合');
  check(r.sent.length === 1 && r.sent[0] === '没闭合', '残缺数组：只发文字，不发方括号', JSON.stringify(r.sent));
}
{
  const r = await run('{"messages": }');
  check(r.sent.length === 0 && r.result.ok === false, '解析不出的 JSON 壳：不发，让模型重发', JSON.stringify({ sent: r.sent, ok: r.result.ok }));
}
{
  const r = await run('```json\n["围栏里的一条"]\n```');
  check(r.sent.length === 1 && r.sent[0] === '围栏里的一条', '代码围栏剥掉再还原', JSON.stringify(r.sent));
}

/* 13. 空壳：是 JSON，但里面没有一句可说 —— 外壳也不能发出去 */
for (const raw of ['[""]', '[]', '[1, 2]', '{"n": 1}']) {
  const r = await run(raw);
  check(r.sent.length === 0, `空壳 ${raw} 不发`, JSON.stringify(r.sent));
}
{
  const r = await run(['', '   ', '有内容的']);
  check(r.sent.length === 1 && r.sent[0] === '有内容的', '空串与空白丢掉', JSON.stringify(r.sent));
}
{
  const r = await run(['  多  余   空格  ']);
  check(r.sent.length === 1 && r.sent[0] === '多 余 空格', '内部空白归一', JSON.stringify(r.sent));
}
{
  const r = await run(['第一行\n第二行\n\n第四行']);
  check(
    r.sent.length === 1 && r.sent[0] === '第一行\n第二行\n\n第四行',
    '普通字符串保留内部换行与空行，且仍是一条消息',
    JSON.stringify(r.sent),
  );
}
{
  const r = await run(['  第一行  有空格  \n\n  第三行  ']);
  check(
    r.sent.length === 1 && r.sent[0] === '第一行 有空格\n\n第三行',
    '横向空白逐行归一、换行原样保留',
    JSON.stringify(r.sent),
  );
}
{
  const r = await run(['第一行\r\n第二行\r第三行']);
  check(
    r.sent.length === 1 && r.sent[0] === '第一行\n第二行\n第三行',
    'CRLF/CR 统一为 LF 后保留换行',
    JSON.stringify(r.sent),
  );
}
{
  const r = await run('["JSON 里的第一行\\nJSON 里的第二行"]');
  check(
    r.sent.length === 1 && r.sent[0] === 'JSON 里的第一行\nJSON 里的第二行',
    'JSON 字符串里的换行还原后仍保留',
    JSON.stringify(r.sent),
  );
}
{
  const r = await run('["那就挑几句讲讲，不费什么"]');
  check(r.result.count === 1, '返回的 count 与发送条数一致', String(r.result.count));
}

/* 14. 目标绑定：窗口切走就拒发；目标取本轮 chatKey，不取过期缓存（A01） */
{
  const originalStatus = engine.client.status;
  engine.client.status = () => ({ chat: '别的群', chatKind: 'group' });
  const r = await run(['这句是给格式测试的']);
  check(
    r.sent.length === 0 && r.result.ok === false && /不一致/.test(r.result.error ?? ''),
    '窗口切到别的群 → qq_say 不发送并说明原因',
    JSON.stringify(r.result),
  );
  check(
    r.result.delivery === 'not_sent' && r.result.retryable === true,
    '未发送结果是 not_sent + 可重试',
    JSON.stringify({ delivery: r.result.delivery, retryable: r.result.retryable }),
  );
  engine.client.status = originalStatus;
  engine.chatState(KEY).title = '过期缓存里的旧名字';
  const back = await run(['回到格式测试']);
  check(
    back.sent.length === 1 && sent[0]?.target === '格式测试' && back.result.ok === true,
    '回到目标会话后正常发送，且目标取本轮 chatKey',
    JSON.stringify({ sent, ok: back.result.ok }),
  );
}

/* 15. 已提交但无法确认：不重试、不报“没发出去”（A16） */
{
  const originalSend = engine.client.sendText;
  let calls = 0;
  engine.client.sendText = async () => {
    calls += 1;
    return {
      ok: true,
      delivery: 'uncertain',
      submitted: true,
      confirmed: false,
      error: '已提交但无法确认；请勿重复发送',
      warnings: ['已提交但无法确认；请勿重复发送'],
    };
  };
  const r = await run(['只发一次，别重发']);
  engine.client.sendText = originalSend;
  check(
    calls === 1 && r.result.ok === true && r.result.count === 1 && r.result.uncertain === true && r.result.retryable === false,
    '已提交不确定 → 只发一次、ok=true、不再重试',
    JSON.stringify({ calls, result: r.result }),
  );
  check(
    (r.result.sent ?? []).includes('只发一次，别重发') && (r.result.warnings ?? []).some((line) => /请勿重复发送/.test(line)),
    '已提交的那条仍在 sent 列表并带勿重发提醒',
    JSON.stringify({ sent: r.result.sent, warnings: r.result.warnings }),
  );
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
