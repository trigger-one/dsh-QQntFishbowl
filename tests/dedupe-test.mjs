// Regression test for the "tail alignment" dedupe in lib/qqnt.js poll():
// two pictures (or two stickers) carry the same text, so the old occurrence-counting key
// treated a brand-new one as already seen. Run with: node dedupe-test.mjs
import { QqntUiClient } from '../lib/qqnt.js';

const logs = [];
const events = [];
const store = {
  config: { qqnt: { pollMs: 1000, testChat: '示例好友' }, auto: {} },
  state: { bot: { selfId: '' }, stats: {}, chats: {} },
  bumpStat() {},
  touchChat() {},
};

const client = new QqntUiClient({
  store,
  log: (kind, text) => logs.push(`${kind}: ${text}`),
  onEvent: (msg) => events.push(msg),
});

let timeline = [];
client.request = async () => ({
  ok: true,
  state: { window: true, chat: { Title: '示例好友', Kind: 'private' }, self: '测试号' },
  items: timeline,
});
// A fake child process is enough to make the `connected` getter true.
client.proc = { killed: false };
client.paused = false;

const msg = (sender, text, extra = {}) => ({ sender, text, self: false, kind: 'text', time: '20:00', rect: null, ...extra });

let pass = 0;
let fail = 0;
const check = (name, actual, expected) => {
  if (actual === expected) {
    pass += 1;
    console.log(`PASS ${name} -> ${actual}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} -> got ${actual}, want ${expected}`);
  }
};

const poll = async () => { events.length = 0; await client.poll(); return events.length; };

// 1. first poll only takes a baseline
timeline = [msg('示例好友', '在吗'), msg('测试号', '在'), msg('示例好友', '[图片]', { kind: 'image', rect: { x: 1, y: 2, w: 3, h: 4 } })];
check('baseline emits nothing', await poll(), 0);

// 2. one new picture arrives
timeline = [...timeline, msg('示例好友', '[图片]', { kind: 'image', rect: { x: 5, y: 6, w: 7, h: 8 } })];
check('new picture emits 1', await poll(), 1);

// 3. a SECOND identical picture arrives — the case that used to be swallowed
timeline = [...timeline, msg('示例好友', '[图片]', { kind: 'image', rect: { x: 9, y: 9, w: 9, h: 9 } })];
check('second identical picture emits 1', await poll(), 1);

// 4. two identical stickers arrive between polls
timeline = [...timeline, msg('示例好友', '[表情]'), msg('示例好友', '[表情]')];
check('two identical stickers emit 2', await poll(), 2);

// 5. no change at all
check('no change emits 0', await poll(), 0);

// 6. own message from another client (same nickname) is emitted but skipped downstream
timeline = [...timeline, msg('测试号', '手机发的')];
check('own nickname emits 0', await poll(), 0);

// 7. a repeated text line (not a picture) still counts
timeline = [...timeline, msg('示例好友', '哈哈')];
check('new text emits 1', await poll(), 1);
timeline = [...timeline, msg('示例好友', '哈哈')];
check('identical text again emits 1', await poll(), 1);

// 8. the list is rebuilt with different content (chat switched back and forth) -> no dump
timeline = [msg('示例好友', '完全不同的历史'), msg('示例好友', '还有一条')];
check('reshaped list emits 0', await poll(), 0);
// The poller first gives the old tail one more chance (a half-painted row looks like a reshape),
// and only then adopts the new list as the baseline.
check('reshaped list stays quiet one more poll', await poll(), 0);

// 9. the rect of the picture is carried through to the engine
timeline = [...timeline, msg('示例好友', '[图片]', { kind: 'image', rect: { x: 11, y: 22, w: 33, h: 44 } })];
await poll();
check('image message carries rect', JSON.stringify(events[0]?.rect ?? null), JSON.stringify({ x: 11, y: 22, w: 33, h: 44 }));
check('image message carries kind', events[0]?.kind, 'image');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
