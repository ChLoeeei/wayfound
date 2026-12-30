/**
 * Opening hours (plan item 16): is a stop open on the planned day and time?
 *
 * Two inputs, both as the map provider gave them:
 *   OSM syntax (Geoapify, Overpass): "Mo,We-Th 09:30-17:00; Fr-Su 09:30-20:00",
 *     "Tu-Su 09:00-17:00; Mo off", "24/7". Rules with months, public holidays,
 *     sunrise etc. are not understood → "unknown", never a false alarm.
 *   Amap's Chinese text: "周二至周日 08:30-16:30 … 周一全天关闭". Closing days
 *     ("周一闭馆 / 休息 / 关闭 / 不开放") and the first time range are read;
 *     seasonal details are not, so the answer is approximate.
 * Unknown or unparsable → "unknown" (no warning).
 */

export type HoursVerdict = 'open' | 'closed' | 'outside_hours' | 'unknown';

/** Per weekday (0 = Sunday … 6 = Saturday): open intervals in minutes, [] = closed, undefined = not known. */
export type WeekHours = Array<Array<[number, number]> | undefined>;

const OSM_DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const ZH_DAYS: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

const hm = (s: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

function osmDayList(spec: string): number[] | null {
  const out: number[] = [];
  for (const part of spec.split(',')) {
    const [a, b] = part.trim().split('-');
    const i = OSM_DAYS.indexOf(a);
    if (i < 0) return null;
    if (b === undefined) {
      out.push(i);
      continue;
    }
    const j = OSM_DAYS.indexOf(b);
    if (j < 0) return null;
    for (let d = i; ; d = (d + 1) % 7) {
      out.push(d);
      if (d === j) break;
    }
  }
  return out;
}

function timeRanges(spec: string): Array<[number, number]> | null {
  const out: Array<[number, number]> = [];
  for (const r of spec.split(',')) {
    const [a, b] = r.trim().split('-');
    const s = hm(a ?? '');
    let e = hm(b ?? '');
    if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
    if (e <= s) e += 24 * 60; // past midnight
    out.push([s, e]);
  }
  return out;
}

export function parseOsmHours(text: string): WeekHours | null {
  const t = text.trim();
  if (t === '24/7') return Array.from({ length: 7 }, () => [[0, 24 * 60]] as Array<[number, number]>);
  // OSM: a time not covered by any rule is closed ("Mo,We-Su 09:00-17:00" = closed on Tuesdays).
  const week: WeekHours = Array.from({ length: 7 }, () => [] as Array<[number, number]>);
  for (const rule of t.split(';').map(r => r.trim()).filter(Boolean)) {
    // "Mo-Fr 09:00-17:00", "Sa,Su off", "09:00-18:00" (every day)
    const m = /^((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:[-,](?:Mo|Tu|We|Th|Fr|Sa|Su))*)?\s*(.*)$/.exec(rule);
    if (!m) return null;
    const days = m[1] ? osmDayList(m[1]) : [0, 1, 2, 3, 4, 5, 6];
    const rest = m[2].trim();
    if (!days) return null;
    if (/^(off|closed)$/i.test(rest)) {
      for (const d of days) week[d] = [];
      continue;
    }
    const ranges = timeRanges(rest);
    if (!ranges) return null; // months, PH, sunrise…: not understood
    for (const d of days) week[d] = ranges;
  }
  return week;
}

export function parseAmapHours(text: string): WeekHours | null {
  const closed = new Set<number>();
  for (const m of text.matchAll(/(?:周|星期)([一二三四五六日天])(?:全天)?(?:闭馆|闭园|休馆|休息|关闭|不开放|停业|闭店)/g)) closed.add(ZH_DAYS[m[1]]);
  const r = /(\d{1,2}:\d{2})\s*[-–—~至到]\s*(\d{1,2}:\d{2})/.exec(text);
  const ranges = r ? timeRanges(`${r[1]}-${r[2]}`) : null;
  if (!ranges && closed.size === 0) return null;
  return Array.from({ length: 7 }, (_, d) => (closed.has(d) ? [] : ranges ?? undefined));
}

export function parseHours(text: string | undefined): WeekHours | null {
  if (!text?.trim()) return null;
  return /[一-鿿]/.test(text) ? parseAmapHours(text) : parseOsmHours(text);
}

/** Verdict for a visit on `date` (YYYY-MM-DD) from `start` to `end` minutes. */
export function checkHours(text: string | undefined, date: string | undefined, start: number, end: number): HoursVerdict {
  const week = parseHours(text);
  if (!week || !date) return 'unknown';
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const day = week[d.getUTCDay()];
  if (day === undefined) return 'unknown';
  if (day.length === 0) return 'closed';
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'open';
  return day.some(([s, e]) => start >= s && end <= e) ? 'open' : 'outside_hours';
}
