/**
 * 中国法定节假日 / 调休上班日内置表。
 *
 * 数据来源：国务院办公厅关于 2026 年部分节假日安排的通知，
 * https://www.gov.cn/zhengce/content/202511/content_7047090.htm
 * 每年国务院发布新通知后，在这里补一条年份即可（也可以只在界面里填自定义日期）。
 */

/** @type {Record<number, {holidays: {name: string, from: string, to: string}[], workdays: string[]}>} */
export const HOLIDAY_YEARS = {
  2026: {
    holidays: [
      { name: '元旦', from: '2026-01-01', to: '2026-01-03' },
      { name: '春节', from: '2026-02-15', to: '2026-02-23' },
      { name: '清明节', from: '2026-04-04', to: '2026-04-06' },
      { name: '劳动节', from: '2026-05-01', to: '2026-05-05' },
      { name: '端午节', from: '2026-06-19', to: '2026-06-21' },
      { name: '中秋节', from: '2026-09-25', to: '2026-09-27' },
      { name: '国庆节', from: '2026-10-01', to: '2026-10-07' },
    ],
    // 调休上班的周末：这些日子按工作日算
    workdays: [
      '2026-01-04',
      '2026-02-14',
      '2026-02-28',
      '2026-05-09',
      '2026-09-20',
      '2026-10-10',
    ],
  },
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` for a Date in local time. */
export function toDateKey(date) {
  const value = date instanceof Date ? date : new Date(date);
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, '0');
  const d = String(value.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function dayNumber(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

function* daysBetween(fromKey, toKey, limit = 400) {
  const start = dayNumber(fromKey);
  const end = dayNumber(toKey);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
  for (let index = start; index <= end && index - start < limit; index += 1) {
    const value = new Date(index * DAY_MS);
    yield toDateKey(new Date(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  }
}

/** Every built-in holiday date (name included) for the given years. */
export function builtinHolidayMap(years) {
  const map = new Map();
  for (const year of years) {
    const table = HOLIDAY_YEARS[year];
    if (!table) continue;
    for (const entry of table.holidays) {
      for (const key of daysBetween(entry.from, entry.to)) map.set(key, entry.name);
    }
  }
  return map;
}

/** Every built-in 调休上班日 for the given years. */
export function builtinWorkdaySet(years) {
  const set = new Set();
  for (const year of years) {
    const table = HOLIDAY_YEARS[year];
    if (!table) continue;
    for (const key of table.workdays || []) set.add(key);
  }
  return set;
}

/** Expand `2026-01-01` or `2026-01-01..2026-01-03` entries into a Map of dateKey → label. */
export function customHolidayMap(entries) {
  const map = new Map();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const [fromPart, toPart] = text.split(/\.\.|~|至/);
    const from = String(fromPart || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) continue;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(toPart || '').trim()) ? String(toPart).trim() : from;
    for (const key of daysBetween(from, to)) map.set(key, '自定义假日');
  }
  return map;
}

/**
 * 联网同步来的法定节假日表（每年国务院通知不同，内置表只当兜底）。
 *
 * 结构：`Map<year, { source, fetchedAt, offDays: Map<dateKey, name>, workdays: Set<dateKey>, names: string[] }>`
 * 只要某一年有同步表，这一年就以同步表为准（内置表不再参与），避免「旧内置表把新调休算错」。
 *
 * @type {Map<number, {source: string, fetchedAt: number, offDays: Map<string, string>, workdays: Set<string>, names: string[]}>}
 */
const remoteTables = new Map();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** `20260101` / `2026-1-1` / `2026/01/01` → `2026-01-01`。 */
export function normalizeDateKey(value, fallbackYear = 0) {
  const text = String(value ?? '').trim();
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (match) return `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`;
  match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  match = /^(\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (match && fallbackYear) return `${fallbackYear}-${pad2(match[1])}-${pad2(match[2])}`;
  return '';
}

/** holiday-cn 格式：`{ year, holidays: [{name, date, isOffDay}] }`（国务院放假日历的机器可读版）。 */
export function parseHolidayCn(payload, year) {
  const list = Array.isArray(payload?.holidays) ? payload.holidays : [];
  const offDays = new Map();
  const workdays = new Set();
  for (const entry of list) {
    const key = normalizeDateKey(entry?.date, year);
    if (!DATE_RE.test(key)) continue;
    const name = String(entry?.name ?? '').trim() || '节假日';
    if (entry?.isOffDay === false || entry?.isOffDay === 'false') workdays.add(key);
    else offDays.set(key, name);
  }
  return finishTable({ source: 'holiday-cn', year, offDays, workdays });
}

/** timor 格式：`{ holiday: { "01-01": { holiday: true, name: "元旦", ... } } }`。 */
export function parseTimor(payload, year) {
  const table = payload?.holiday ?? {};
  const offDays = new Map();
  const workdays = new Set();
  for (const [key, value] of Object.entries(table)) {
    const dateKey = normalizeDateKey(key, year);
    if (!DATE_RE.test(dateKey)) continue;
    const name = String(value?.name ?? '').trim() || '节假日';
    if (value?.holiday === false) workdays.add(dateKey);
    else offDays.set(dateKey, name);
  }
  return finishTable({ source: 'timor', year, offDays, workdays });
}

function finishTable({ source, year, offDays, workdays }) {
  const days = [...offDays.keys()].filter((key) => key.startsWith(`${year}-`));
  if (days.length < 5 || days.length > 45) {
    throw new Error(`解析出来的节假日天数不合理（${days.length} 天，年份 ${year}）`);
  }
  const names = [...new Set([...offDays.values()])].filter(Boolean);
  return { source, year, fetchedAt: Date.now(), offDays, workdays, names };
}

/** 合法的同步地址，按顺序尝试；两个都是公开的、按国务院通知维护的机器可读数据。 */
export const HOLIDAY_SOURCES = [
  { id: 'holiday-cn', url: (year) => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`, parse: parseHolidayCn },
  { id: 'timor', url: (year) => `https://timor.tech/api/holiday/year/${year}`, parse: parseTimor },
];

/**
 * 联网取某一年的节假日表。按 `HOLIDAY_SOURCES` 依次尝试，全部失败时抛出带原因的错误。
 *
 * @param {{ year: number, fetchImpl?: Function, timeoutMs?: number }} options
 */
export async function fetchHolidayTable({ year, fetchImpl = globalThis.fetch, timeoutMs = 9000 } = {}) {
  const target = Number(year);
  if (!Number.isInteger(target) || target < 2000 || target > 2100) throw new Error(`年份不合法：${year}`);
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch');
  const errors = [];
  for (const source of HOLIDAY_SOURCES) {
    const url = source.url(target);
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!response?.ok) throw new Error(`HTTP ${response?.status ?? '?'}`);
      const text = await response.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error('返回的不是 JSON');
      }
      const table = source.parse(payload, target);
      if (!table.offDays.size) throw new Error('没有解析到放假日期');
      return table;
    } catch (error) {
      errors.push(`${source.id}：${error?.message ?? error}`);
    }
  }
  throw new Error(`节假日表同步失败（${errors.join('；')}）`);
}

/**
 * 把持久化的同步表装进内存（插件启动、或同步成功后调用）。
 * `byYear` 支持 `{ "2026": { offDays: [ {date, name} ] | {date: name}, workdays: [], source, fetchedAt } }`。
 */
export function setRemoteHolidayTables(byYear) {
  remoteTables.clear();
  const entries = byYear instanceof Map ? [...byYear.entries()] : Object.entries(byYear ?? {});
  for (const [yearKey, table] of entries) {
    const year = Number(yearKey);
    if (!Number.isInteger(year) || !table) continue;
    const offDays = new Map();
    const raw = table.offDays ?? table.holidays ?? [];
    if (raw instanceof Map) {
      for (const [date, name] of raw.entries()) {
        const key = normalizeDateKey(date, year);
        if (DATE_RE.test(key)) offDays.set(key, String(name ?? '节假日'));
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        const key = normalizeDateKey(item?.date ?? item?.[0], year);
        if (DATE_RE.test(key)) offDays.set(key, String(item?.name ?? item?.[1] ?? '节假日'));
      }
    } else if (raw && typeof raw === 'object') {
      for (const [date, name] of Object.entries(raw)) {
        const key = normalizeDateKey(date, year);
        if (DATE_RE.test(key)) offDays.set(key, String(name || '节假日'));
      }
    }
    // workdays 可能是 Set（同步解析结果）、数组（持久化后的 JSON）或对象（{date: true}）。
    const rawWorkdays = table.workdays;
    const workdayList = rawWorkdays instanceof Set
      ? [...rawWorkdays]
      : Array.isArray(rawWorkdays)
        ? rawWorkdays
        : Object.keys(rawWorkdays ?? {});
    const workdays = new Set(workdayList.map((item) => normalizeDateKey(item, year)).filter((key) => DATE_RE.test(key)));
    if (!offDays.size) continue;
    remoteTables.set(year, {
      source: String(table.source ?? 'unknown'),
      fetchedAt: Number(table.fetchedAt ?? 0),
      offDays,
      workdays,
      names: [...new Set([...offDays.values()])].filter(Boolean),
    });
  }
  return remoteTables.size;
}

/** 当前内存里有哪些年份的同步表（给界面显示用）。 */
export function holidaySources() {
  return [...remoteTables.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([year, table]) => ({
      year,
      source: table.source,
      fetchedAt: table.fetchedAt,
      offDays: table.offDays.size,
      workdays: table.workdays.size,
      names: [...table.names],
    }));
}

/** 内置表覆盖哪些年份。 */
export function builtinHolidayYears() {
  return Object.keys(HOLIDAY_YEARS).map(Number).sort((a, b) => a - b);
}

/**
 * Resolve whether `date` counts as a holiday.
 *
 * 优先级：同步表（这一年有就完全以它为准）→ 自定义补充 → 内置表兜底。
 * 调休上班日永远优先于「自定义假日」和「放假」（这是国务院安排的硬事实）。
 * Weekends are NOT holidays here — a weekend is simply a day the peak windows do not cover.
 *
 * @returns {{ holiday: boolean, label: string, workday: boolean, source: string }}
 */
export function resolveDay(date, customHolidays = []) {
  const key = toDateKey(date);
  const year = Number(String(key).slice(0, 4));
  const remote = remoteTables.get(year);

  if (remote?.workdays?.has(key)) return { holiday: false, label: '调休上班', workday: true, source: remote.source };
  const customLabel = customHolidayMap(customHolidays).get(key);
  if (customLabel) return { holiday: true, label: customLabel, workday: false, source: 'custom' };
  if (remote) {
    const label = remote.offDays.get(key);
    return label
      ? { holiday: true, label, workday: false, source: remote.source }
      : { holiday: false, label: '', workday: false, source: remote.source };
  }

  const workdays = builtinWorkdaySet([year]);
  if (workdays.has(key)) return { holiday: false, label: '调休上班', workday: true, source: 'builtin' };

  const label = builtinHolidayMap([year]).get(key);
  if (label) return { holiday: true, label, workday: false, source: 'builtin' };

  return { holiday: false, label: '', workday: false, source: '' };
}
