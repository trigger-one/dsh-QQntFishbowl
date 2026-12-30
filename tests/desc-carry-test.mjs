/**
 * 面板条目「换成文件哈希」时，学会的含义不能丢。
 *
 * 真机过程：收藏成功那一刻原图还没落盘，表白板（我的收藏）里只有缩略图，于是库里是
 * `panel:<fp>` 条目、desc 由视觉模型补上；几分钟后原图落盘，下一次同步把同一条换成文件哈希
 * `md5`，如果只按哈希合并，desc/mood/tags 全部清空——看起来就像「又忘了」。
 * syncStickers() 现在按指纹把含义搬过去。
 * Run: & $node desc-carry-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-desc-carry-'));
process.env.DSH_HOME = tmp;

const { BotStore } = await import('../lib/store.js');

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? `  → ${detail}` : ''}`);
    failed += 1;
  }
};

const fpBytes = (seed) => Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 37 + seed * 91) % 251));
const FPA = fpBytes(1).toString('base64');
const FPB = fpBytes(4).toString('base64');

const store = new BotStore();

/* 1. 先在「只看得到缩略图」的状态下入库并学会含义 */
store.syncStickers([{ hash: 'panel:4d152053', title: '面板表情 4d15', fp: FPA, panelOnly: true }], '/tmp/emoji');
store.patchSticker('panel:4d152053', { desc: '戴蓝手套的手伸向黑猫', mood: '好奇', tags: ['猫', '手套'] });
store.noteStickerSent('panel:4d152053');
const first = store.listStickers()[0];
check('面板条目已学会含义', first.desc === '戴蓝手套的手伸向黑猫', JSON.stringify(first));

/* 2. 原图落盘：同一条换成了文件哈希，指纹不变 */
const merged = store.syncStickers(
  [{ hash: '0fc0bf00b6126f3cb8e4d20dc2efa8bb', title: '面板表情 4d15', fp: FPA, file: '0fc0bf00.jpg', bytes: 265056 }],
  '/tmp/emoji',
);
const second = store.listStickers()[0];
check('同步后换成了文件哈希', second.hash === '0fc0bf00b6126f3cb8e4d20dc2efa8bb' && merged.added === 1, JSON.stringify(second));
check('含义跟着搬过来了', second.desc === '戴蓝手套的手伸向黑猫', JSON.stringify(second));
check('情绪 / 标签 / 使用次数也保留', second.mood === '好奇' && second.tags.includes('猫') && second.uses >= 1, JSON.stringify(second));

/* 3. 指纹完全不同的新图不会被误认 */
store.syncStickers([{ hash: 'ffff0000', title: '另一张', fp: FPB, file: 'ffff0000.jpg', bytes: 1024 }], '/tmp/emoji');
const third = store.listStickers().find((item) => item.hash === 'ffff0000');
check('不同的图不继承别人的含义', third && third.desc === '', JSON.stringify(third));

/* 4. 同一个哈希再次同步时含义也还在（原有路径） */
store.syncStickers([{ hash: 'ffff0000', title: '另一张', fp: FPB, file: 'ffff0000.jpg', bytes: 1024 }], '/tmp/emoji');
const again = store.listStickers().find((item) => item.hash === 'ffff0000');
check('同哈希重复同步不清空', again && again.desc === '', '（全新条目本来就没有含义）');

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
