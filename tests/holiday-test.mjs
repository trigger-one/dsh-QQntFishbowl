/**
 * 节假日表：解析、优先级、同步失败兜底。
 *
 * 运行：node holiday-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fetchHolidayTable,
  holidaySources,
  parseHolidayCn,
  parseTimor,
  resolveDay,
  setRemoteHolidayTables,
} from '../lib/holidays.js';
import { BotStore } from '../lib/store.js';

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

const sampleCn = {
  year: 2027,
  holidays: [
    { name: '元旦', date: '2027-01-01', isOffDay: true },
    { name: '元旦', date: '2027-01-02', isOffDay: true },
    { name: '春节', date: '2027-02-06', isOffDay: true },
    { name: '春节', date: '2027-02-07', isOffDay: true },
    { name: '春节', date: '2027-02-08', isOffDay: true },
    { name: '春节', date: '2027-02-09', isOffDay: true },
    { name: '春节', date: '2027-02-10', isOffDay: true },
    { name: '国庆节', date: '2027-10-01', isOffDay: true },
    { name: '国庆节', date: '2027-10-02', isOffDay: true },
    { name: '国庆节', date: '2027-10-03', isOffDay: true },
    { name: '国庆节', date: '2027-10-04', isOffDay: true },
    { name: '国庆节', date: '2027-10-05', isOffDay: true },
    { name: '国庆节', date: '2027-10-06', isOffDay: true },
    { name: '国庆节', date: '2027-10-07', isOffDay: true },
    { name: '春节调休', date: '2027-02-13', isOffDay: false },
    { name: '国庆调休', date: '2027-09-26', isOffDay: false },
  ],
};

const table = parseHolidayCn(sampleCn, 2027);
check('holiday-cn 解析出放假天数', table.offDays.size === 14, `实际 ${table.offDays.size}`);
check('holiday-cn 解析出调休天数', table.workdays.size === 2, `实际 ${table.workdays.size}`);
check('holiday-cn 带节名', table.offDays.get('2027-02-06') === '春节', String(table.offDays.get('2027-02-06')));
check('holiday-cn 来源标记', table.source === 'holiday-cn', table.source);

const timor = parseTimor(
  {
    code: 0,
    holiday: {
      '01-01': { holiday: true, name: '元旦', wage: 3, date: '2027-01-01' },
      '01-02': { holiday: true, name: '元旦', wage: 2 },
      '02-06': { holiday: true, name: '春节', wage: 3 },
      '02-07': { holiday: true, name: '春节', wage: 3 },
      '02-08': { holiday: true, name: '春节', wage: 3 },
      '02-09': { holiday: true, name: '春节', wage: 3 },
      '02-10': { holiday: true, name: '春节', wage: 3 },
      '10-01': { holiday: true, name: '国庆节', wage: 3 },
      '10-02': { holiday: true, name: '国庆节', wage: 3 },
      '10-03': { holiday: true, name: '国庆节', wage: 3 },
      '10-04': { holiday: true, name: '国庆节', wage: 3 },
      '10-05': { holiday: true, name: '国庆节', wage: 3 },
      '10-06': { holiday: true, name: '国庆节', wage: 3 },
      '10-07': { holiday: true, name: '国庆节', wage: 3 },
      '02-13': { holiday: false, name: '春节调休', wage: 1 },
    },
  },
  2027,
);
check('timor 解析出放假天数', timor.offDays.size === 14, `实际 ${timor.offDays.size}`);
check('timor 解析出调休', timor.workdays.has('2027-02-13'));
check('timor 来源标记', timor.source === 'timor', timor.source);

let badRejected = false;
try {
  parseHolidayCn({ holidays: [{ name: '假', date: '2027-01-01', isOffDay: true }] }, 2027);
} catch {
  badRejected = true;
}
check('天数不合理的表会被拒绝', badRejected);

// 装进内存：这一年完全以同步表为准
setRemoteHolidayTables({ 2027: table });
check('同步表生效（放假）', resolveDay(new Date(2027, 1, 6, 12, 0, 0)).holiday === true);
check('同步表带来源', resolveDay(new Date(2027, 1, 6, 12, 0, 0)).source === 'holiday-cn');
check('同步表的调休上班日', resolveDay(new Date(2027, 1, 13, 12, 0, 0)).workday === true);
check('同步表管不到的年份退回内置', resolveDay(new Date(2026, 0, 1, 12, 0, 0)).source === 'builtin');
check('自定义假日仍然有效', resolveDay(new Date(2027, 4, 20, 12, 0, 0), ['2027-05-20']).source === 'custom');
check('调休优先于自定义', resolveDay(new Date(2027, 1, 13, 12, 0, 0), ['2027-02-13']).workday === true);
check('holidaySources 反映同步表', holidaySources().some((item) => item.year === 2027 && item.offDays === 14));

// 同步失败时给出可读原因
let syncError = '';
try {
  await fetchHolidayTable({
    year: 2027,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
} catch (error) {
  syncError = String(error?.message ?? error);
}
check('同步失败会汇总原因', syncError.includes('节假日表同步失败') && syncError.includes('503'), syncError);

// 解析成功的那一路能返回表
const okFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(sampleCn) });
const live = await fetchHolidayTable({ year: 2027, fetchImpl: okFetch });
check('同步成功返回放假天数', live.offDays.size === 14, String(live.offDays.size));

// store：持久化 + 摘要 + 失败记录
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-holiday-'));
const store = new BotStore(() => {}, { root: dir, dir });
store.load();
store.setHolidayTable(2027, live);
store.noteHolidayError('上次那个接口挂了');
const summary = store.holidaySummary();
check('store 保存节假日表', summary.tables.length === 1 && summary.tables[0].year === 2027, JSON.stringify(summary.tables));
check('store 记录同步时间与来源', summary.lastSource === 'holiday-cn' && summary.lastSyncedAt > 0);
check('store 记录同步失败', summary.lastError.includes('接口挂了'), summary.lastError);

const reopened = new BotStore(() => {}, { root: dir, dir });
reopened.load();
check('重新打开后表还在', reopened.holidayRemote()['2027']?.offDays?.length === 14);
setRemoteHolidayTables(reopened.holidayRemote());
check('从磁盘装回内存后判定正确', resolveDay(new Date(2027, 9, 3, 12, 0, 0)).holiday === true);

console.log(`\n${failed === 0 ? 'ALL PASS' : 'SOME FAILED'}（${passed} 通过，${failed} 失败）`);
process.exit(failed === 0 ? 0 : 1);
