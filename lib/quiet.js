/**
 * 静默时段判定：支持多个时间段 × 星期几，支持跨零点。
 * 静默时段只管「用户自定义的时段」；按规则静默（高峰计费）由 lib/billing.js 判定，两边任一命中都算静默。
 *
 * 配置形状（config.quiet）：
 *   {
 *     enabled: boolean,
 *     slots: [{ id, label, start: 'HH:MM', end: 'HH:MM', days: number[] }],  // days: 1=周一 … 7=周日，空数组=每天
 *     peak: {                        // 高峰静默（DeepSeek 峰谷价）
 *       enabled: boolean,            // 高峰时不发言
 *       pausePolling: boolean,       // 高峰时连 QQ 都不读
 *       slots: [...],                // 高峰时段，形状同 slots
 *     },
 *   }
 */
export const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 1 = 周一 … 7 = 周日 (Date.getDay() 的 0 是周日)。 */
export function isoWeekday(date) {
  const value = date instanceof Date ? date : new Date(date);
  return value.getDay() === 0 ? 7 : value.getDay();
}

export function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function formatClockLabel(text) {
  const minutes = parseClock(text);
  if (minutes === null) return text;
  const h = String(Math.floor(minutes / 60)).padStart(2, '0');
  const m = String(minutes % 60).padStart(2, '0');
  return `${h}:${m}`;
}

function daysLabel(days) {
  const list = Array.isArray(days) ? [...new Set(days.map(Number))].filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b) : [];
  if (list.length === 0) return '每天';
  if (list.length === 7) return '每天';
  if (list.join(',') === '1,2,3,4,5') return '工作日';
  if (list.join(',') === '6,7') return '周末';
  return list.map((d) => WEEKDAY_NAMES[d - 1]).join('、');
}

/** 该时段在给定的星期与分钟数下是否命中（支持跨零点）。 */
export function slotMatches(slot, weekday, minutes) {
  const start = parseClock(slot?.start);
  const end = parseClock(slot?.end);
  if (start === null || end === null || start === end) return null;
  const days = Array.isArray(slot?.days) && slot.days.length > 0 ? slot.days.map(Number) : [1, 2, 3, 4, 5, 6, 7];
  if (start < end) {
    if (!days.includes(weekday)) return false;
    return minutes >= start && minutes < end;
  }
  // 跨零点：19:00-01:00 → 19:00–24:00 属于当天，00:00–01:00 属于次日
  if (minutes >= start) return days.includes(weekday);
  if (minutes < end) {
    const previous = weekday === 1 ? 7 : weekday - 1;
    return days.includes(previous);
  }
  return false;
}

/**
 * 当前是否静默。
 * @param {Date|number|string} date
 * @param {object} quiet  config.quiet
 * @returns {{ quiet: boolean, reason: string, slot?: object }}
 */
export function quietState(date, quiet) {
  const now = date instanceof Date ? date : new Date(date);
  const cfg = quiet || {};
  if (!cfg.enabled) return { quiet: false, reason: '未启用静默时段' };

  const weekday = isoWeekday(now);
  const minutes = now.getHours() * 60 + now.getMinutes();
  const slots = Array.isArray(cfg.slots) ? cfg.slots : [];
  for (const slot of slots) {
    if (slotMatches(slot, weekday, minutes)) {
      const label = slot.label
        ? `${slot.label}（${daysLabel(slot.days)} ${formatClockLabel(slot.start)}-${formatClockLabel(slot.end)}）`
        : `${daysLabel(slot.days)} ${formatClockLabel(slot.start)}-${formatClockLabel(slot.end)}`;
      return { quiet: true, reason: `命中静默时段 ${label}`, slot };
    }
  }
  return { quiet: false, reason: '不在任何静默时段' };
}

/** 供界面展示的描述文本。 */
export function describeSlot(slot) {
  return `${daysLabel(slot?.days)} ${formatClockLabel(slot?.start)}-${formatClockLabel(slot?.end)}`;
}
