import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { PIC_WINDOW_MS, aspectAccepts, listPicCandidates, monthKeys, pickOriginal } from '../lib/origpic.js';
import { ChatEngine } from '../lib/engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}
function source(file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

console.log('# 找候选');
const m1 = monthKeys(Date.UTC(2026, 11, 10, 23, 0, 0), Date.UTC(2026, 11, 11, 1, 0, 0));
check('同一个月只给一个键', m1.length >= 1 && m1[0].length === 7, m1.join(','));
const ids = monthKeys(new Date(2026, 10, 30, 12, 0, 0).getTime(), new Date(2026, 11, 1, 12, 0, 0).getTime());
check('跨月给出两个键', ids.length === 2, ids.join(','));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-origpic-'));
const month = new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0');
const ori = path.join(tmp, 'nt_qq', 'nt_data', 'Pic', month, 'Ori');
const thumb = path.join(tmp, 'nt_qq', 'nt_data', 'Pic', month, 'Thumb');
fs.mkdirSync(ori, { recursive: true });
fs.mkdirSync(thumb, { recursive: true });
const now = Date.now();
const a = path.join(ori, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg');
const aThumb = path.join(thumb, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_720.png');
const b = path.join(ori, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg');
const old = path.join(ori, 'cccccccccccccccccccccccccccccccc.jpg');
for (const file of [a, aThumb, b]) fs.writeFileSync(file, 'x'.repeat(128));
fs.writeFileSync(old, 'y'.repeat(128));
fs.utimesSync(old, new Date(now - PIC_WINDOW_MS - 60_000), new Date(now - PIC_WINDOW_MS - 60_000));
const listed = listPicCandidates(tmp, { fromMs: now - PIC_WINDOW_MS, toMs: now });
const names = listed.map((item) => path.basename(item.path));
check('Ori 与 Thumb 去重后只剩两张', listed.length === 2, names.join(','));
check('同一 md5 保留原图', names.includes(path.basename(a)) && !names.includes(path.basename(aThumb)));
check('窗口外的不参与', !names.includes(path.basename(old)));
check('不存在的目录返回空数组', listPicCandidates(path.join(tmp, 'nope'), { fromMs: now, toMs: now }).length === 0);

console.log('# 形状与挑选');
check('同样的宽高比通过', aspectAccepts(200, 150, 800, 600));
check('比例差太多不通过', !aspectAccepts(200, 150, 800, 200));
check('空尺寸不通过', !aspectAccepts(0, 0, 400, 300));

const shot = { width: 200, height: 150 };
const ok = pickOriginal(shot, [
  { path: a, distance: 8, w: 800, h: 600 },
  { path: b, distance: 40, w: 800, h: 600 },
]);
check('距离领先时选中第一张', ok.ok && ok.best.path === a, JSON.stringify(ok));
const ambiguous = pickOriginal(shot, [
  { path: a, distance: 10, w: 800, h: 600 },
  { path: b, distance: 18, w: 800, h: 600 },
]);
check('领先不够时拒绝歧义', !ambiguous.ok && ambiguous.reason.includes('第二名'), JSON.stringify(ambiguous));
const far = pickOriginal(shot, [{ path: a, distance: 400, w: 800, h: 600 }]);
check('距离超阈值时拒绝', !far.ok && far.reason.includes('超过'), JSON.stringify(far));
const shape = pickOriginal(shot, [{ path: a, distance: 3, w: 800, h: 200 }]);
check('只有形状不匹配的候选时拒绝', !shape.ok && shape.considered === 0);
check('空候选返回失败而不是崩溃', pickOriginal(shot, []).ok === false && pickOriginal(shot, []).considered === 0);

console.log('# 只读原图的接线');
check('qqnt 有 matchPic', /async matchPic\(/.test(source('lib/qqnt.js')));
check('qqnt 有 originalImage', /async originalImage\(/.test(source('lib/qqnt.js')));
check('截图返回里带指纹', /fp: typeof result\.fp === 'string'/.test(source('lib/qqnt.js')));
check('store 有默认开关', /preferOriginalImage: true/.test(source('lib/store.js')));
check('store 有归一化', /preferOriginalImage: merged\.auto/.test(source('lib/store.js')));
check('设置页有开关', /label: '优先用原图'/.test(source('client.js')));
check('驱动有 matchpic', /'matchpic' \{/.test(source('resources/qqnt-driver.ps1')));
check('驱动有 origimage', /'origimage' \{/.test(source('resources/qqnt-driver.ps1')));
check('驱动截图算指纹', /\$fp = \[QqD\.Img\]::Fingerprint\(\$crop, 40\)/.test(source('resources/qqnt-driver.ps1')));
check('引擎在截图后尝试原图', /preferOriginalImage !== false[\s\S]{0,120}collectOriginal/.test(source('lib/engine.js')));
check('引擎读账号目录', /accountFilesDir\(uin/.test(source('lib/engine.js')));

console.log('# 引擎逻辑（假驱动）');
function makeEngine({ filesDir, candidates, matched, sendOk = true } = {}) {
  const engine = Object.create(ChatEngine.prototype);
  Object.defineProperty(engine, 'config', { value: { auto: { preferOriginalImage: true } } });
  engine.log = () => {};
  engine.getAccount = () => ({ uin: '12345678', filesDir });
  const calls = { matchPic: 0, originalImage: 0, save: 0 };
  engine.client = {
    matchPic: async () => {
      calls.matchPic += 1;
      return { candidates: matched ?? [] };
    },
    originalImage: async () => {
      calls.originalImage += 1;
      return { data: Buffer.from('p'.repeat(256)), width: 800, height: 600 };
    },
  };
  engine.getAttachments = () => ({
    saveImage: async ({ data }) => {
      calls.save += 1;
      return { id: 'att-1', mediaType: 'image/png', size: data.length };
    },
  });
  return { engine, calls };
}

const live = makeEngine({ filesDir: tmp, matched: [{ path: a, distance: 5, w: 800, h: 600 }] });
const ref = await live.engine.collectOriginal({ width: 200, height: 150, fp: 'FP' }, { receivedAt: now, messageId: 42 });
check('认回原图时返回附件', ref && ref.id === 'att-1', JSON.stringify(ref));
check('原图链路真的调了匹配与转换', live.calls.matchPic === 1 && live.calls.originalImage === 1);

const none = makeEngine({ filesDir: path.join(tmp, 'nope') });
const ref2 = await none.engine.collectOriginal({ width: 200, height: 150, fp: 'FP' }, { receivedAt: now, messageId: 43 });
check('没有候选时退回截图', ref2 === null && none.calls.matchPic === 0 && none.calls.save === 0);

const rejected = makeEngine({ filesDir: tmp, matched: [{ path: a, distance: 900, w: 800, h: 600 }] });
const ref3 = await rejected.engine.collectOriginal({ width: 200, height: 150, fp: 'FP' }, { receivedAt: now, messageId: 44 });
check('不匹配时退回截图', ref3 === null && rejected.calls.originalImage === 0 && rejected.calls.save === 0);

const noUin = makeEngine({ filesDir: tmp });
noUin.engine.getAccount = () => ({});
const ref4 = await noUin.engine.collectOriginal({ width: 200, height: 150, fp: 'FP' }, { receivedAt: now });
check('没有 QQ 号时直接退回', ref4 === null && noUin.calls.matchPic === 0);

console.log('# 图文同条');
const driver = source(path.join('resources', 'qqnt-driver.ps1'));
check('驱动把量到图片矩形的 text 消息升级成 image', driver.includes("if ($picRect -and $kind -eq 'text') { $kind = 'image' }"));
check('截取逻辑仍然只认 image', source(path.join('lib', 'engine.js')).includes("if (msg.kind !== 'image') return [];"));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
