import { alignTail } from '../lib/qqnt.js';

let pass = 0;
let fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass += 1; console.log(`ok   ${name}`); }
  else { fail += 1; console.log(`FAIL ${name} -> ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`); }
};
const fp = (sender, text) => `${sender}|0|${text}`;
// newest first, like the poller's arrays
const tail = (...rows) => rows;

// 1. nothing new
{
  const prev = tail(fp('A', '1'), fp('B', '2'), fp('C', '3'));
  check('没新消息', alignTail(prev.slice(), prev), { shift: 0, how: 'same' });
}
// 2. two new messages on top
{
  const prev = tail(fp('A', '1'), fp('B', '2'), fp('C', '3'));
  const cur = tail(fp('D', '4'), fp('E', '5'), ...prev);
  check('两条新消息', alignTail(cur, prev), { shift: 2, how: 'shift' });
}
// 3. same text repeated by the same sender (the duplicate-picture case)
{
  const prev = tail(fp('A', '[图片]'), fp('B', '2'), fp('A', '[图片]'));
  const cur = tail(fp('A', '[图片]'), ...prev);
  check('同文本重复', alignTail(cur, prev), { shift: 1, how: 'shift' });
}
// 4. a row in the middle disappeared (recalled) while two arrived
{
  const prev = tail(fp('A', '1'), fp('B', '2'), fp('C', '3'), fp('D', '4'));
  const cur = tail(fp('E', '5'), fp('F', '6'), fp('A', '1'), fp('C', '3'), fp('D', '4'));
  check('中间少了一条 + 两条新的', alignTail(cur, prev), { shift: 2, how: 'anchor' });
}
// 5. a row still being painted (sender not there yet)
{
  const prev = tail(fp('A', '1'), fp('B', '2'), fp('C', '3'), fp('D', '4'));
  const cur = tail(fp('', '5'), fp('A', '1'), fp('B', '2'), fp('C', '3'));
  check('新行还没画好', alignTail(cur, prev), { shift: 1, how: 'shift' });
}
// 6. pure scroll: nothing recognisable
{
  const prev = tail(fp('A', '1'), fp('B', '2'), fp('C', '3'));
  const cur = tail(fp('X', '8'), fp('Y', '9'), fp('Z', '10'), fp('W', '11'));
  check('翻页/大改', alignTail(cur, prev), { shift: -1, how: 'none' });
}
// 7. huge gap guard
{
  const prev = tail(fp('A', '1'));
  const rows = [];
  for (let i = 0; i < 25; i += 1) rows.push(fp('N', String(i)));
  // 25 rows newer than the only old row: that is a real burst, deliver it.
{
  check('大批新消息照发', alignTail(rows.concat(prev), prev), { shift: 25, how: 'shift' });
}
}
// 8. empty prev
{
  check('首次轮询', alignTail(tail(fp('A', '1')), []), { shift: -1, how: 'none' });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
