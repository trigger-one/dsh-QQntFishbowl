/**
 * 说话规则的「单一真源」体检。
 *
 * 背景：模型同时看得到人设卡（system prompt）、固定规则、qq_say 的工具说明、
 * 以及设置页上写给人看的文案。这几处以前各说各的——人设卡写发送条数、
 * 工具说明又鼓励「拆成两三句」，结果模型听最后看到的那句。
 *
 * 这个测试盯的就是这件事：谁说了「多发几条」，谁就必须说清「默认一条」。
 * 它读的是源码文本，不需要起实例，改文案忘了对齐会立刻红。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const engine = read('lib/engine.js');
const session = read('lib/session.js');
const store = read('lib/store.js');
const client = read('client.js');
const detail = read('docs/DETAIL.md');
const readme = read('README.md');

let failed = 0;
const check = (name, ok, detailText = '') => {
  if (ok) {
    console.log(`PASS ${name}`);
    return;
  }
  failed += 1;
  console.log(`FAIL ${name}${detailText ? ` — ${detailText}` : ''}`);
};

// 1) 固定规则（会话头）：必须写「默认只发一条」，不能再出现「一次可以传多条」这种鼓励连发的说法。
check(
  '固定规则要求默认只发一条',
  session.includes('默认只发一条'),
);
check(
  '固定规则不再鼓励连发',
  !engine.includes('一次可以传多条（连着说两三句）'),
);
check(
  '固定规则把「补充」的条数交给设置',
  session.includes('条数上限按设置页「一次发言最多几条」'),
);
check(
  '固定规则写明晚安可以免等',
  session.includes('对方明确说了晚安/拜拜/不聊了时可以直接 qq_sleep'),
);
check(
  '唤醒包不再重复固定规则',
  !engine.includes('【规则（重要）】'),
);

// 2) qq_say 的工具说明：同样必须「默认一条」，且给出上限。
check(
  'qq_say 说明先写默认一条',
  session.includes('默认一条就够'),
);
check(
  'qq_say 说明给出多条上限（按设置）',
  session.includes('条数上限按设置页「一次发言最多几条」来，默认 3'),
);
check(
  'qq_say 说明不再写「模拟连着说几句」',
  !session.includes('一次可以传多条（模拟连着说几句）'),
);
check(
  'qq_say 参数说明不再是 1~8 条',
  !session.includes('每条会作为一条独立的 QQ 消息发出（1~8 条）'),
);
check(
  '等待工具的退场时长不再写死 300000',
  !session.includes('退场前必须 >= 300000'),
);

// 3) 人设卡头部（system prompt 那一节）：默认一句、不许把一句话拆成多条。
check(
  '人设头部要求默认只说一句',
  session.includes('【风格】默认只说一句'),
);
check(
  '人设头部不允许把一句话拆成好几条',
  session.includes('不要把一句话拆成好几条发'),
);
check(
  '人设头部不再写「一到三行」',
  !session.includes('一到三行'),
);

// 4) 默认人设卡不另立发送条数规则（单一真源在会话头固定规则，避免默认配置互相打架）。
check(
  '默认人设卡为新版三行且不重复发送条数规则',
  /你叫「蓝色大肥鱼」/.test(store) && !/消息一般情况下只发一条|一次可以传多条/.test(store),
);

// 5) 设置页：单发模式下不再有「播报格式」卡（拆几条/间隔已删）。
check(
  '设置页删掉了「播报格式」卡',
  !client.includes('播报格式') && !client.includes('一条消息多长、一次连发几条'),
);
check(
  '设置页说明语气与条数由会话头固定规则决定',
  client.includes('由会话头里的固定规则决定'),
);
check(
  '设置页不再有写死的「@ 对方再回复」开关（代码里没人读 replyWithAt）',
  !client.includes('replyWithAt') && !store.includes('replyWithAt'),
);
check(
  '上下文条数改成只描述直连/演练',
  client.includes('演练/直连上下文条数'),
);

// 6) 文档口径一致：qq_say 描述与设置页分区名。
check(
  'DETAIL 的 qq_say 行写默认一条',
  detail.includes('默认只发一条；确实要补充时才传多条'),
);
check(
  'DETAIL 设置页分区用「说话与表情」并说明任务只发一条',
  detail.includes('说话与表情') && detail.includes('一次性提醒：到点发一条'),
);
check(
  'README 的导航路径用「说话与表情」',
  readme.includes('「自主聊天 → 说话与表情」'),
);

// 7) 单发模式：整套按行拆条已删除（任务也只发一条）。
const util = read('lib/util.js');
const splitCount = (engine.match(/splitReply\(/g) || []).length;
const splitDef = (util.match(/function splitReply\b/g) || []).length;
check('引擎里不再有 splitReply（拆条）调用', splitCount === 0, `splitReply( 出现 ${splitCount} 次`);
check('工具里删掉了 splitReply 实现', splitDef === 0, `function splitReply 出现 ${splitDef} 次`);

if (failed) {
  console.log(`\n${failed} 项不通过`);
  process.exit(1);
}
console.log('\nALL PASS（说话规则一致）');
