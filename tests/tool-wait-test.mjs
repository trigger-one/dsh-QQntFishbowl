/**
 * 会话内三件工具（发言 / 等待 / 退场）的接线测试：
 *   注册了什么名字、参数对不对、execute 是否真的转给引擎、render 是否说人话。
 * 这些工具是长回合的核心，模型只靠它们说话，所以接线错了就是「一整轮不出声」。
 * Run: & $node tool-wait-test.mjs
 */
import { SessionChat } from '../lib/session.js';

const registered = new Map();
const agentCtx = {
  tools: {
    register(definition) {
      registered.set(definition.name, definition);
      return () => {};
    },
    definitions: () => [],
    restrict: () => {},
  },
  effect(fn) {
    fn();
  },
  get: () => null,
};

const calls = [];
const bridge = {
  say: async (args, chatKey) => {
    calls.push({ tool: 'say', chatKey, args });
    return { ok: true, count: (args.messages ?? []).length, sent: args.messages ?? [] };
  },
  wait: async (args, chatKey) => {
    calls.push({ tool: 'wait', chatKey, args });
    if (args.timeoutMs <= 300) return { ok: true, newMessages: [], waitedMs: args.timeoutMs, timedOut: true, observationCount: 0, observationLimit: 3, sleepReady: false };
    if (args.purpose === 'messages') return { ok: true, newMessages: [], waitedMs: 300000, timedOut: true, observationCount: 0, observationLimit: 3, sleepReady: true };
    return {
      ok: true,
      newMessages: [{ seq: 7, name: '好友甲', text: '你还在吗' }],
      waitedMs: 12000,
      arrived: true,
      speakerLikelyDone: true,
      readThroughSeq: 7,
      observationCount: 1,
      observationLimit: 3,
      sleepReady: false,
    };
  },
  sleep: async (args, chatKey) => {
    calls.push({ tool: 'sleep', chatKey, args });
    return { ok: false, needObserve: true, error: '还没观察' };
  },
};

const logs = [];
const session = new SessionChat({
  getAgents: () => null,
  store: { config: {}, state: {} },
  talkTools: bridge,
  log: (kind, text) => logs.push(`[${kind}] ${text}`),
});

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

session.registerTalkTools(agentCtx);
session.activeChat = 'g:测试群';

const say = registered.get('qq_say');
const wait = registered.get('qq_wait_for_messages');
const sleep = registered.get('qq_sleep');

check('注册了三个工具', Boolean(say && wait && sleep), [...registered.keys()].join(','));
check('等待工具带 purpose/timeoutMs/quietMs/minNew', Object.keys(wait?.parameters?.properties ?? {}).join(',') === 'purpose,timeoutMs,quietMs,minNew', JSON.stringify(Object.keys(wait?.parameters?.properties ?? {})));
check('等待结果声明观望计数和 sleepReady', ['observationCount', 'observationLimit', 'sleepReady'].every((key) => Boolean(wait?.output?.schema?.properties?.[key])));
check('发言工具收 messages 数组', Array.isArray(say?.parameters?.properties?.messages?.items ? [1] : null) && say?.parameters?.properties?.messages?.type === 'array');

/* ------ 发言 ------ */
{
  const value = await say.execute({ messages: ['在的', '刚看到'] });
  check('发言转到引擎', calls.at(-1)?.tool === 'say' && calls.at(-1)?.chatKey === 'g:测试群', JSON.stringify(calls.at(-1)));
  const rendered = say.output.render({}, value)?.[0]?.text ?? '';
  check('发言渲染人话', /已发出 2 条/.test(rendered) && /1\. 在的/.test(rendered), rendered);
}

/* ------ 等待：有人说话 ------ */
{
  const value = await wait.execute({ purpose: 'reply', timeoutMs: 60000 });
  const rendered = wait.output.render({}, value)?.[0]?.text ?? '';
  check('等待返回新消息', value.newMessages?.length === 1 && value.newMessages[0].text === '你还在吗', JSON.stringify(value));
  check('等待渲染带名字和条数', /新消息 1 条/.test(rendered) && /好友甲/.test(rendered), rendered);
  check('看到消息但未攒够观望时明确不放行', /当前不接话观望 1\/3 次/.test(rendered) && /不要结束本轮，继续 qq_wait_for_messages/.test(rendered), rendered);
  check('purpose 传下去了', calls.at(-1)?.args?.purpose === 'reply', JSON.stringify(calls.at(-1)));
}

/* ------ 等待：没人说话但可以退场 ------ */
{
  const value = await wait.execute({ purpose: 'messages', timeoutMs: 300000 });
  const rendered = wait.output.render({}, value)?.[0]?.text ?? '';
  check('空超时返回 sleepReady 且不增加观望次数', value.sleepReady === true && value.observationCount === 0, JSON.stringify(value));
  check('渲染提示可以退场', /没人说话|可以退场/.test(rendered), rendered);
}

/* ------ 等待：超时 ------ */
{
  const value = await wait.execute({ timeoutMs: 300 });
  const rendered = wait.output.render({}, value)?.[0]?.text ?? '';
  check('超时返回 timedOut', value.timedOut === true && (value.newMessages ?? []).length === 0, JSON.stringify(value));
  check('超时也给人话', /没人说话/.test(rendered), rendered);
}

/* ------ 退场被拒 ------ */
{
  const value = await sleep.execute({ reason: '对方说晚安' });
  const rendered = sleep.output.render({}, value)?.[0]?.text ?? '';
  check('退场被拒时如实返回', value.ok === false && value.needObserve === true, JSON.stringify(value));
  check('退场被拒渲染原因', /还不能退场：还没观察/.test(rendered), rendered);
}

/* ------ 桥接抛异常时不炸 ------ */
{
  const broken = new SessionChat({
    getAgents: () => null,
    store: { config: {}, state: {} },
    talkTools: {
      say: async () => {
        throw new Error('QQ 掉线了');
      },
      wait: bridge.wait,
      sleep: bridge.sleep,
    },
    log: (kind, text) => logs.push(`[${kind}] ${text}`),
  });
  const map = new Map();
  broken.registerTalkTools({
    tools: {
      register: (definition) => {
        map.set(definition.name, definition);
        return () => {};
      },
      definitions: () => [],
      restrict: () => {},
    },
    effect: (fn) => fn(),
    get: () => null,
  });
  const value = await map.get('qq_say').execute({ messages: ['喂'] });
  check('工具异常时返回 ok:false', value.ok === false && /QQ 掉线了/.test(String(value.error)), JSON.stringify(value));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
