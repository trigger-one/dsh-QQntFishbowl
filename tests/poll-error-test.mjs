import { classifyPollError } from '../lib/qqnt.js';
const cases = [
  ['FindAll 异常', '使用"2"个参数调用"FindAll"时发生异常:""', 'transient'],
  ['ElementNotAvailable', 'System.Windows.Automation.ElementNotAvailableException', 'transient'],
  ['驱动超时', '驱动响应超时（read）', 'fatal'],
  ['驱动退出', '驱动进程退出（code=1）', 'fatal'],
  ['未运行', 'QQNT 驱动未运行', 'fatal'],
  ['空', '', 'fatal'],
];
let bad = 0;
for (const [label, message, want] of cases) {
  const got = classifyPollError(message);
  const ok = got === want;
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${got}`);
}
console.log(bad === 0 ? 'ALL PASS' : `${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
