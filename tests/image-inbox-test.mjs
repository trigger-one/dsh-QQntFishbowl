/**
 * 轮次进行中收到的图片：必须走「看一眼 → 把画面描述塞进收件箱」，否则模型只看到 [图片]。
 * Run: & $node image-inbox-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-img-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');

let failed = 0;
// 等待工具内部的定时器都 unref，测试进程要自己保活，否则 Node 直接退出。
const keepalive = setInterval(() => {}, 1000);
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const KEY = 'p:测试';
const store = new BotStore();
store.config.qqnt.testChat = '测试';
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  getAttachments: () => ({ saveImage: async () => ({ id: 'att-1' }) }),
  log: () => {},
});
engine.client = { connected: true, status: () => ({ chat: '测试', chatKind: 'private', mode: 'test' }), captureImage: async () => ({ data: Buffer.from('x'), width: 4, height: 4 }) };

let shots = 0;
let visions = 0;
engine.collectImages = async (msg) => {
  shots += 1;
  return msg.rect ? ['att-1'] : [];
};
engine.describeImages = async (images) => {
  visions += images.length ? 1 : 0;
  return '一只蓝毛鲸鱼女仆趴在键盘上，屏幕上写着 401。';
};

const imageMsg = () => ({
  chatKey: KEY,
  chatType: 'private',
  target: '测试',
  groupId: '',
  userId: '',
  nickname: '测试',
  text: '[图片]',
  kind: 'image',
  rect: { x: 10, y: 10, w: 100, h: 100 },
  messageId: 'img-1',
  atSelf: true,
  receivedAt: Date.now(),
});

// 1) 回合进行中：图片必须被看一眼，描述进收件箱
engine.busy.add(KEY);
engine.chatState(KEY);
const first = await engine.handleMessage(imageMsg());
check('收到图片时回合在跑', first?.inbox === true, JSON.stringify(first));
const inbox = engine.inbox.get(KEY) ?? [];
check('收件箱里有一条', inbox.length === 1, JSON.stringify(inbox));
check('收件箱正文带画面描述', String(inbox[0]?.text ?? '').includes('画面：'), JSON.stringify(inbox[0]));
check('描述内容进了正文', String(inbox[0]?.text ?? '').includes('键盘'), JSON.stringify(inbox[0]));
check('图片只截一次', shots === 1, `shots=${shots}`);
check('看图只调一次', visions === 1, `visions=${visions}`);

// 2) 会话里的等待工具能拿到描述
engine.currentChatKey = KEY;
const waited = await engine.waitInTurn({ purpose: 'reply', timeoutMs: 1, quietMs: 0 }, KEY);
check('等待结果标记这是图片', waited?.newMessages?.[0]?.picture === true, JSON.stringify(waited?.newMessages));
check('等待结果正文带画面', String(waited?.newMessages?.[0]?.text ?? '').includes('键盘'), JSON.stringify(waited?.newMessages));
check('hint 提醒可以就画面回应', String(waited?.hint ?? '').includes('图片'), String(waited?.hint));

// 3) 同一条消息不会重复看图（拍一次就够）
engine.busy.add(KEY);
await engine.handleMessage(imageMsg());
check('同一张图不重复截图', shots === 1, `shots=${shots}`);

// 4) 没有 rect（图片滚出视野）时不截图、不编造描述
engine.collectImages = async () => [];
const noNote = await engine.inboundImageNote({ messageId: 'img-2', kind: 'image', rect: null });
check('没有位置时返回空描述', noNote === '', JSON.stringify(noNote));

fs.rmSync(tmp, { recursive: true, force: true });
clearInterval(keepalive);
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
