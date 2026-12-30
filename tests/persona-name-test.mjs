/**
 * 改名同步体检。
 *
 * 人设名字（`persona.name`，进唤醒包【身份】和日志）与人设卡文（`persona.prompt`，
 * system prompt 里那段自述）是两份数据。只改名字不同步卡文，模型就会同时看到
 * 「你是新名字」和「你叫旧名字」——它一般会信后者（更靠前、更详细），于是名字改了等于没改。
 * 这里锁住 `patchConfig` 的同步行为，以及几种不该动手的情况。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-persona-'));
process.env.DSH_HOME = tmp;
process.env.DSH_PLUGIN_DATA = tmp;

const { BotStore } = await import('../lib/store.js');

let pass = 0;
const check = (name, ok, extra = '') => {
  if (ok) {
    pass += 1;
    console.log('PASS', name);
    return;
  }
  console.log(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  process.exitCode = 1;
};

// 纯函数
const r1 = BotStore.syncPersonaName('测试昵称', '小鲸鱼', '你叫「测试昵称」，是个群友。颜色：蓝色');
check('旧名字被替换', !r1.text.includes('测试昵称') && r1.text.includes('小鲸鱼'), r1.text);
check('只替换名字本身（不去动别的字）', r1.text === '你叫「小鲸鱼」，是个群友。颜色：蓝色', r1.text);
check('count 报出替换处数', r1.count === 1, String(r1.count));
check('同一段里出现多次也换完', BotStore.syncPersonaName('鱼', '鲲', '鱼鱼鱼').text === '鲲鲲鲲');
check('最多替换 20 处', BotStore.syncPersonaName('x', 'y', 'x'.repeat(30)).count === 20);
check('卡文里没提到旧名字就不动', BotStore.syncPersonaName('甲', '乙', '你好').count === 0);
check('名字没变就不动', BotStore.syncPersonaName('甲', '甲', '甲').count === 0);
check('空名字不炸', BotStore.syncPersonaName('', '', 'abc').text === 'abc');

// 实例：改名字时自动同步卡文
const store = new BotStore({ home: tmp });
store.patchConfig({ persona: { name: '旧名', prompt: '你叫「旧名」，在群里聊天。' } });
store.patchConfig({ persona: { name: '新名' } });
check(
  'patchConfig 改名字会同步卡文',
  store.config.persona.prompt.includes('新名') && !store.config.persona.prompt.includes('旧名'),
  store.config.persona.prompt,
);

// 用户自己给了新卡文，就别覆盖
store.patchConfig({ persona: { name: '第三名', prompt: '完全自己写的卡文，没有名字。' } });
check(
  '同时给了新卡文就不动它',
  store.config.persona.prompt === '完全自己写的卡文，没有名字。',
  store.config.persona.prompt,
);

console.log(`\n${pass} 项通过`);
