/**
 * 发送人识别的回归：私聊没有可点的头像，名字必须来自会话名；QQ 号靠别名表跨会话复用。
 * Run: & $node sender-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-sender-'));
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
let whoisCalls = 0;
const client = {
  connected: true,
  status: () => ({ chat: '好友甲', chatKind: 'private', mode: 'test' }),
  async whois(name) {
    whoisCalls += 1;
    return { name, uin: '100000002', nickname: name, ms: 1 };
  },
};
const engine = new ChatEngine({
  store,
  getLlm: () => null,
  getDefaultSelection: () => null,
  log: () => {},
});
engine.client = client;

// 1) 群里认过一次人：名字 → QQ 号
store.bindPerson({ chatKey: 'g:示例群', name: '好友甲', uin: '100000002', nickname: '好友甲' });
check('群里的名字能查到 QQ 号', store.uinFor('g:示例群', '好友甲') === '100000002');

// 2) 私聊里同一个名字，靠别名表也能查到（头像没有名字可点）
check('私聊复用群里的绑定', store.uinFor('p:好友甲', '好友甲') === '100000002');

// 3) 私聊识别：不点资料卡，也拿到 QQ 号
const ident = await engine.identifySender({
  chatKey: 'p:好友甲',
  chatType: 'private',
  nickname: '好友甲',
  userId: '',
  target: '好友甲',
});
check('私聊识别出名字', ident.name === '好友甲', JSON.stringify(ident));
check('私聊识别出 QQ 号', ident.uin === '100000002', JSON.stringify(ident));
check('私聊不点资料卡', whoisCalls === 0, `whoisCalls=${whoisCalls}`);

// 4) 同名不同人：不敢猜，留空
store.bindPerson({ chatKey: 'g:另一个群', name: '好友甲', uin: '999000111', nickname: '好友甲' });
check('同名冲突时不下结论', store.uinFor('p:好友甲', '好友甲') === '');

// 5) 群聊未知名仍会去点资料卡（有名字可点）
const before = whoisCalls;
const stranger = await engine.identifySender({
  chatKey: 'g:测试群',
  chatType: 'group',
  nickname: '新来的',
  userId: '',
});
check('群聊生面孔会点资料卡', whoisCalls === before + 1, `whoisCalls=${whoisCalls}`);
check('点完拿到 QQ 号', stranger.uin === '100000002', JSON.stringify(stranger));

// 6) 昵称叫不起来时退回「未知」，不抛错
const anon = await engine.identifySender({ chatKey: 'p:好友甲', chatType: 'private', nickname: '' });
check('空名字退回未知', anon.name === '未知' && anon.uin === '', JSON.stringify(anon));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
