/**
 * Billing windows for the model provider.
 *
 * DeepSeek does not expose an "is it off-peak right now" flag over the API —
 * the discount schedule is a published policy, so we compute it locally and
 * keep the window definition editable (the schedule has changed more than once:
 * the 00:30-08:30 night discount was cancelled in 2025-09, and since 2026-08-17
 * the policy is peak/off-peak with peak = Mon-Fri 09:00-12:00 and 14:00-18:00
 * Beijing time, Chinese statutory holidays excluded, off-peak = half price).
 *
 * Everything here is pure: it takes a Date and a plain config object.
 */

import { describeSlot, isoWeekday, slotMatches } from './quiet.js';
import { resolveDay } from './holidays.js';

const MINUTES_PER_WEEK = 7 * 24 * 60;

/** Is `date` inside a peak (full-price) window? Holidays are never peak. */
export function peakAt(date, peak = {}, customHolidays = []) {
  const day = resolveDay(date, customHolidays);
  if (day.holiday) {
    return { peak: false, reason: `今天是${day.label}，按规则不算高峰` };
  }
  const weekday = isoWeekday(date);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const slot = (peak.slots || []).find((candidate) => slotMatches(candidate, weekday, minutes));
  if (slot) return { peak: true, reason: `高峰时段 ${describeSlot(slot)}`, slot };
  return { peak: false, reason: '当前是闲时（不计高峰价）' };
}

/** Peak/off-peak verdict for `date`, plus the next transition. */
export function peakState(date = new Date(), peak = {}, customHolidays = []) {
  const now = date instanceof Date ? date : new Date(date);
  const current = peakAt(now, peak, customHolidays);
  let nextChangeAt = 0;
  let nextPhase = '';
  for (let step = 1; step <= MINUTES_PER_WEEK; step += 1) {
    const probe = new Date(now.getTime() + step * 60000);
    if (peakAt(probe, peak, customHolidays).peak !== current.peak) {
      nextChangeAt = probe.getTime();
      nextPhase = current.peak ? 'offpeak' : 'peak';
      break;
    }
  }
  return {
    at: now.toISOString(),
    peak: current.peak,
    offPeak: !current.peak,
    reason: current.reason,
    nextChangeAt,
    nextPhase,
  };
}
