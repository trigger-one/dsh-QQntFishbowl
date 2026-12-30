/**
 * 图片的截图区域必须来自「这一张」：新图刚出现时 rect 可能是空的，
 * 这时要去问驱动（imageat）等它把图解码出来，而不是沿用旧 rect 或干脆不看。
 * Run: & $node image-locate-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-loc-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');
const { ChatEngine } = await import('../lib/engine.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ''}`);
    failed += 1;
  }
};

const store = new BotStore();
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: () => {},
});
engine.config.auto.readImages = true;
engine.visionSupported = async () => true;

let located = 0;
let captures = 0;
let captured = null;
let saved = 0;
engine.getAttachments = () => ({
  saveImage: async () => {
    saved += 1;
    return { id: `att-${saved}` };
  },
});
engine.client = {
  connected: true,
  captureImage: async (rect) => {
    captures += 1;
    captured = rect;
    return { data: Buffer.from('png-bytes'), width: rect.w, height: rect.h };
  },
  locateImage: async ({ y }) => {
    located += 1;
    return { rect: { x: 10, y: 200, w: 320, h: 240 }, y, text: '[图片]' };
  },
};

// 1) 新图没有 rect：必须去问驱动拿「这一张」的区域
const fresh = await engine.collectImages({ kind: 'image', messageId: 'm1', y: 512, rect: null });
check('没有 rect 时问驱动要位置', located === 1, `located=${located}`);
check('拿到了附件', fresh.length === 1, JSON.stringify(fresh));
check('截的是驱动给的那块区域', captured?.w === 320 && captured?.h === 240, JSON.stringify(captured));

// 2) rect 存在但宽高为 0（还没布局）：同样当作没有
engine.client.locateImage = async ({ y }) => {
  located += 1;
  return { rect: { x: 0, y: 100, w: 300, h: 180 }, y };
};
const zero = await engine.collectImages({ kind: 'image', messageId: 'm2', y: 300, rect: { x: 0, y: 0, w: 0, h: 0 } });
check('0×0 的 rect 不复用', located === 2 && zero.length === 1, `located=${located} len=${zero.length}`);

// 3) 驱动也找不到（图片滚出视野/没加载）：返回空，不编造
engine.client.locateImage = async () => {
  located += 1;
  throw new Error('图片还没加载出来');
};
const before = saved;
const capturesBefore = captures;
const none = await engine.collectImages({ kind: 'image', messageId: 'm3', y: 40, rect: null });
check('定位失败时返回空', none.length === 0, JSON.stringify(none));
check('定位失败时不保存附件', saved === before, `saved=${saved}`);
check('定位失败时不乱截屏', captures === capturesBefore, `captures=${captures}`);

// 4) 有可用 rect 时不额外问驱动（省一次 4 秒等待）
const direct = await engine.collectImages({ kind: 'image', messageId: 'm4', y: 700, rect: { x: 5, y: 5, w: 260, h: 200 } });
const locatedBefore = located;
check('已有 rect 时直接截', direct.length === 1 && captured?.w === 260, JSON.stringify(captured));
check('已有 rect 时不问驱动', located === locatedBefore, `located=${located}`);

// 5) 不是图片的消息一律不截
const text = await engine.collectImages({ kind: 'text', text: '你好', rect: null });
check('文本消息不截屏', text.length === 0, JSON.stringify(text));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
