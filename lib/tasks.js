/**
 * Pure scheduling helpers for the 定时任务 feature.
 *
 * A task fires once per matching day at its `HH:MM`, but the ticker only runs every ~20 s (and a
 * laptop may be asleep, or QQ closed, at the exact minute), so a catch-up window is used: any tick
 * inside [time, time + catchUpMs) counts, and the run key (`<date>|<time>`) makes sure the same
 * occurrence never fires twice. The window is an hour by default — late is better than never, and a
 * slot that was blocked (QQ not connected, 静默, 高峰) is retried until the window closes.
 */

const MINUTES_PER_DAY = 24 * 60;
export const DEFAULT_CATCH_UP_MS = 60 * 60_000;

/** Local (not UTC) YYYY-MM-DD, so "today" matches what the user sees on the clock. */
export function dateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 1 = Monday … 7 = Sunday. */
export function isoWeekday(date = new Date()) {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

export function minutesOf(time) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? '').trim());
  if (!match) return -1;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return -1;
  return hour * 60 + minute;
}

/** `HH:MM` of a Date, used for log lines and the UI clock. */
export function clockOf(date = new Date()) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Returns the run key for the occurrence that is due right now, or '' when the task is not due.
 * `lastRunKey` is what the store remembered, so a task never runs twice for the same slot.
 */
export function dueRunKey(task, now = new Date(), lastRunKey = '', catchUpMs = DEFAULT_CATCH_UP_MS) {
  if (!task || task.enabled === false) return '';
  const start = minutesOf(task.time);
  if (start < 0) return '';
  const days = Array.isArray(task.days) ? task.days : [];
  if (days.length > 0 && !days.includes(isoWeekday(now))) return '';
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (minutes < start || minutes >= start + Math.max(1, Math.round(catchUpMs / 60_000))) return '';
  const key = `${dateKey(now)}|${String(task.time)}`;
  return key === lastRunKey ? '' : key;
}

/** Next occurrence after `now`, for the "下次执行" hint. Scans forward up to 8 days. */
export function nextRunAt(task, now = new Date()) {
  const start = minutesOf(task?.time);
  if (start < 0) return 0;
  const days = Array.isArray(task?.days) ? task.days : [];
  const cursor = new Date(now.getTime());
  cursor.setSeconds(0, 0);
  for (let step = 0; step <= 8 * MINUTES_PER_DAY; step += 1) {
    const minutes = cursor.getHours() * 60 + cursor.getMinutes();
    const weekdayOk = days.length === 0 || days.includes(isoWeekday(cursor));
    if (weekdayOk && minutes === start && cursor.getTime() > now.getTime()) return cursor.getTime();
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return 0;
}
