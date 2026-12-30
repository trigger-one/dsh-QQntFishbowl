/**
 * 看图链路回归：带图消息进长回合时，必须先描述图片，再把它写进唤醒包。
 * Run: & $node vision-test.mjs
 */
import { ChatEngine } from '../lib/engine.js';
import { defaultConfig } from '../lib/store.js';

const keepalive = setInterval(() => {}, 1_000);
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

function build({ captureFails = false } = {}) {
  const config = defaultConfig();
  config.enabled = true;
  config.access.allowAll = true;
  config.auto.readImages = true;
  const store = {
    config,
    state: { chats: {}, stats: {}, usage: {} },
    addLog() {},
    bumpStat() {},
    touchChat() {},
    recordUsage() {},
    saveState() {},
    appendChatLog: () => '',
    uinFor: () => '',
    nameIsAmbiguous: () => false,
    bindPerson: () => ({ uin: '', name: '', renamedFrom: '' }),
    touchPerson() {},
    whoisBlocked: () => false,
    noteWhoisMiss() {},
    clearWhoisMiss() {},
  };
  const saved = [];
  const packets = [];
  const engine = new ChatEngine({
    store,
    getLlm: () => null,
    getDefaultSelection: () => ({ provider: 'stub', model: 'stub' }),
    getAttachments: () => ({
      saveImage: async ({ data, mediaType, name }) => {
        saved.push({ bytes: data?.length ?? 0, mediaType, name });
        return `attachment:${name}`;
      },
    }),
    log: () => {},
  });
  engine.attachClient({
    status: () => ({ connected: true, chat: '好友甲', chatKind: 'private' }),
    sendText: async () => ({ ok: true }),
    captureImage: async () => {
      if (captureFails) throw new Error('图片不在可见区域');
      return { data: Buffer.alloc(2_048, 1), width: 150, height: 150 };
    },
  });
  // 用假会话记录「唤醒包里到底有什么」。
  engine.getSessionChat = () => ({
    ask: async (chatKey, packet) => {
      packets.push(packet);
      return { ok: true, text: '', session: 'stub-session' };
    },
  });
  return { engine, saved, packets };
}

// 1) 带图消息：截屏 → 存附件 → 写进唤醒包
{
  const { engine, saved, packets } = build();
  engine.visionSupported = async () => true;
  const described = [];
  engine.complete = async (system, prompt, context) => {
    described.push({ images: (context?.images ?? []).length, system: String(system).slice(0, 12) });
    return '图里是一只趴在键盘上睡觉的猫，配字「已下班」。';
  };
  const msg = {
    chatKey: 'p:好友甲',
    chatType: 'private',
    target: '好友甲',
    nickname: '好友甲',
    userId: '100000002',
    kind: 'image',
    text: '[图片]',
    rect: { x: 10, y: 20, w: 300, h: 200 },
    receivedAt: Date.now(),
  };
  await engine.startTurn('p:好友甲', msg, { reason: '测试', direct: true });
  check('截屏并登记附件', saved.length === 1 && saved[0].mediaType === 'image/png', JSON.stringify(saved));
  check('真的调了一次看图', described.length === 1 && described[0].images === 1, JSON.stringify(described));
  check('唤醒包带上图片描述', packets[0]?.includes('【对方发的图】图里是一只趴在键盘上睡觉的猫'), (packets[0] ?? '').slice(0, 120));
}

// 2) 截屏失败：不能崩，也不能编造图片内容
{
  const { engine, saved, packets } = build({ captureFails: true });
  engine.visionSupported = async () => true;
  let described = 0;
  engine.complete = async () => {
    described += 1;
    return '不该被调用';
  };
  const msg = {
    chatKey: 'p:好友甲',
    chatType: 'private',
    target: '好友甲',
    nickname: '好友甲',
    userId: '100000002',
    kind: 'image',
    text: '[图片]',
    rect: { x: 10, y: 20, w: 300, h: 200 },
    receivedAt: Date.now(),
  };
  const turn = await engine.startTurn('p:好友甲', msg, { reason: '测试', direct: true });
  check('截屏失败不登记附件', saved.length === 0, JSON.stringify(saved));
  check('截屏失败不调看图', described === 0);
  check('唤醒包不出现图片段', !(packets[0] ?? '').includes('【对方发的图】'));
  check('回合本身没崩', turn.ok === true, JSON.stringify(turn).slice(0, 160));
}

// 3) 模型不支持图片：提示一次，不报错
{
  const { engine, saved, packets } = build();
  engine.visionSupported = async () => false;
  let described = 0;
  engine.complete = async () => {
    described += 1;
    return '不该被调用';
  };
  const msg = {
    chatKey: 'p:好友甲',
    chatType: 'private',
    target: '好友甲',
    nickname: '好友甲',
    userId: '100000002',
    kind: 'image',
    text: '[图片]',
    rect: { x: 10, y: 20, w: 300, h: 200 },
    receivedAt: Date.now(),
  };
  await engine.startTurn('p:好友甲', msg, { reason: '测试', direct: true });
  check('不支持图片时不调看图', described === 0);
  check('不支持图片时唤醒包无图片段', !(packets[0] ?? '').includes('【对方发的图】'));
  check('不支持图片时直接不截屏（省一次抓图）', saved.length === 0, JSON.stringify(saved));
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
clearInterval(keepalive);
process.exit(failed === 0 ? 0 : 1);
