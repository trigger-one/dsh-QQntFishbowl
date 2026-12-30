/**
 * 静默 / 峰谷时段的自检脚本（开发用）。
 * 运行：node schedule-test.mjs
 */
import { quietState, describeSlot, isoWeekday } from '../lib/quiet.js';
import { peakState, peakAt } from '../lib/billing.js';
import { resolveDay } from '../lib/holidays.js';
import { defaultConfig, sanitizeConfig } from '../lib/store.js';

let pass = 0;
let fail = 0;

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass += 1;
  else {
    fail += 1;
    console.log(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
  }
}

const at = (iso) => new Date(iso);
const slot = (days, start, end, label = '') => ({ id: 's', label, days, start, end });

// ---------------------------------------------------------------- holidays
check('2026-10-01 国庆', resolveDay(at('2026-10-01T10:00:00')).label, '国庆节');
check('2026-10-10 调休上班', resolveDay(at('2026-10-10T10:00:00')).workday, true);
check('周六不算节假日', resolveDay(at('2026-11-21T10:00:00')).holiday, false);
check('自定义假日', resolveDay(at('2026-12-31T10:00:00'), ['2026-12-31']).holiday, true);
check('自定义假日区间', resolveDay(at('2027-01-02T10:00:00'), ['2026-12-31..2027-01-02']).holiday, true);

// ---------------------------------------------------------------- quiet
const work = { enabled: true, slots: [slot([1, 2, 3, 4, 5], '09:00', '12:00', '上午'), slot([1, 2, 3, 4, 5], '14:00', '18:00', '下午')] };
check('周一 10:00 静默', quietState(at('2026-11-23T10:00:00'), work).quiet, true);
check('周一 10:00 命中上午', quietState(at('2026-11-23T10:00:00'), work).slot.label, '上午');
check('周一 12:30 不静默', quietState(at('2026-11-23T12:30:00'), work).quiet, false);
check('周六 10:00 不静默', quietState(at('2026-11-21T10:00:00'), work).quiet, false);
check('国庆 10:00 照常静默（静默只管自定义时段，不看节假日）', quietState(at('2026-10-01T10:00:00'), work).quiet, true);
check('未启用', quietState(at('2026-11-23T10:00:00'), { ...work, enabled: false }).quiet, false);

const night = { enabled: true, slots: [slot([1], '22:00', '02:00')] };
check('跨零点 周一 23:00', quietState(at('2026-11-23T23:00:00'), night).quiet, true);
check('跨零点 周二 01:00', quietState(at('2026-11-24T01:00:00'), night).quiet, true);
check('跨零点 周二 03:00', quietState(at('2026-11-24T03:00:00'), night).quiet, false);
check('describeSlot', describeSlot(slot([1, 2, 3, 4, 5], '09:00', '12:00')), '工作日 09:00-12:00');
check('isoWeekday 周日', isoWeekday(at('2026-11-22T10:00:00')), 7);

// ---------------------------------------------------------------- peak
const peak = { enabled: true, slots: [slot([1, 2, 3, 4, 5], '09:00', '12:00'), slot([1, 2, 3, 4, 5], '14:00', '18:00')] };
check('周五 10:00 高峰', peakAt(at('2026-11-20T10:00:00'), peak).peak, true);
check('周五 08:59 闲时', peakAt(at('2026-11-20T08:59:00'), peak).peak, false);
check('周五 12:00 闲时', peakAt(at('2026-11-20T12:00:00'), peak).peak, false);
check('周五 13:59 闲时', peakAt(at('2026-11-20T13:59:00'), peak).peak, false);
check('周五 14:00 高峰', peakAt(at('2026-11-20T14:00:00'), peak).peak, true);
check('周五 18:00 闲时', peakAt(at('2026-11-20T18:00:00'), peak).peak, false);
check('周六 10:00 闲时', peakAt(at('2026-11-21T10:00:00'), peak).peak, false);
check('国庆 10:00 闲时', peakAt(at('2026-10-01T10:00:00'), peak).peak, false);
check('国庆理由', peakAt(at('2026-10-01T10:00:00'), peak).reason, '今天是国庆节，按规则不算高峰');
const state = peakState(at('2026-11-20T10:30:00'), peak);
check('周五 10:30 高峰', state.peak, true);
check('下次切换到闲时', state.nextPhase, 'offpeak');
check('下次切换时刻', new Date(state.nextChangeAt).getHours(), 12);
check('周五 23:00 闲时→下次高峰是周一', peakState(at('2026-11-20T23:00:00'), peak).nextPhase, 'peak');

// ---------------------------------------------------------------- store
const defaults = defaultConfig();
check('默认静默未启用', defaults.quiet.enabled, false);
check('默认静默一个时段', defaults.quiet.slots.length, 1);
check('默认高峰两个时段', defaults.quiet.peak.slots.length, 2);
check('默认高峰启用', defaults.quiet.peak.enabled, true);
check('默认高峰暂停读取', defaults.quiet.peak.pausePolling, true);
check('默认无 billing 字段', Object.prototype.hasOwnProperty.call(defaults, 'billing'), false);
check('默认假日为空', defaults.holidays.custom, []);

const migrated = sanitizeConfig({
  quietHours: { enabled: true, start: '8:30', end: '23:5' },
  billing: { onlyOffPeak: true, pausePollingOnPeak: true, peak: { slots: [slot([1], '09:00', '12:00')], customHolidays: ['2026-12-31'] } },
});
check('迁移旧静默时段', migrated.quiet.slots.length, 1);
check('迁移旧静默时段启用', migrated.quiet.enabled, true);
check('迁移旧静默时段时刻', [migrated.quiet.slots[0].start, migrated.quiet.slots[0].end], ['08:30', '23:05']);
check('迁移旧 onlyOffPeak', migrated.quiet.peak.enabled, true);
check('迁移旧 pausePollingOnPeak', migrated.quiet.peak.pausePolling, true);
check('迁移旧峰谷时段', migrated.quiet.peak.slots.length, 2);
check('自定义假日已停用', migrated.holidays.custom, []);

const junk = sanitizeConfig({ quiet: { enabled: true, slots: [{ start: '9:00', end: '9:00' }, { start: 'x', end: '10:00' }, { days: [1, 1, 9, 0, 3], start: '9:00', end: '10:00' }] } });
check('丢弃无效时段', junk.quiet.slots.length, 1);
check('清理星期', junk.quiet.slots[0].days, [1, 3]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
