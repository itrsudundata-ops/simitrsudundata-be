import { randomBytes, randomInt } from 'node:crypto';
import { fail } from './app-error';

const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Makassar';

interface ZonedParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

function getZonedParts(date: Date = new Date(), timeZone = APP_TIMEZONE): ZonedParts {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map: Record<string, string> = {};
  for (const p of dtf.formatToParts(date)) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  return {
    year: map.year || '1970',
    month: map.month || '01',
    day: map.day || '01',
    hour: map.hour === '24' ? '00' : map.hour || '00',
    minute: map.minute || '00',
    second: map.second || '00',
  };
}

export function pad2(n: number | string): string {
  return String(n).padStart(2, '0');
}

/** Current wall-clock 'YYYY-MM-DD HH:mm:ss' in Asia/Makassar */
export function nowSql(): string {
  const p = getZonedParts(new Date());
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Current wall-clock 'YYYY-MM-DD HH:mm' in Asia/Makassar */
export function nowYmdHm(): string {
  const p = getZonedParts(new Date());
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Future wall-clock 'YYYY-MM-DD HH:mm:ss' in Asia/Makassar after +seconds */
export function futureSql(addSeconds: number): string {
  const p = getZonedParts(new Date(Date.now() + addSeconds * 1000));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Current wall-clock 'YYYY-MM-DD' in Asia/Makassar */
export function todayStr(): string {
  const p = getZonedParts(new Date());
  return `${p.year}-${p.month}-${p.day}`;
}

/** Current wall-clock 'HH:mm' in Asia/Makassar */
export function nowHm(): string {
  const p = getZonedParts(new Date());
  return `${p.hour}:${p.minute}`;
}

/** Current 'yyMMddHHmmss' in Asia/Makassar */
export function nowCompactStamp(): string {
  const p = getZonedParts(new Date());
  return `${p.year.slice(2)}${p.month}${p.day}${p.hour}${p.minute}${p.second}`;
}

/** Current 'yyMMdd-HHmmss' in Asia/Makassar */
export function nowDiskStamp(): string {
  const p = getZonedParts(new Date());
  return `${p.year.slice(2)}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
}

/** Convert MySQL Date object (which Prisma constructs with literal Y-M-D H:m:s in UTC fields) to string */
export function mysqlDateToLiteral(d: Date): string {
  const y = d.getUTCFullYear();
  const m = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  if (hh === '00' && mm === '00' && ss === '00') {
    return `${y}-${m}-${day} 00:00:00`;
  }
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

/** Equivalent to PHP s($v): trimmed string, null/array/false -> '' */
export function s(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'true' : '';
  if (v instanceof Date) return mysqlDateToLiteral(v);
  if (typeof v === 'object') {
    if ('toFixed' in (v as Record<string, unknown>) && typeof (v as { toString?: () => string }).toString === 'function') {
      return String(v).trim();
    }
    return '';
  }
  return String(v).trim();
}

export function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'bigint') return Number(v);
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : fallback;
}

export function toInt(v: unknown, fallback = 0): number {
  return Math.trunc(toNum(v, fallback));
}

/** Equivalent to PHP sim_date / fmt_date: returns 'YYYY-MM-DD' or '' */
export function simDate(v: unknown): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    return `${v.getUTCFullYear()}-${pad2(v.getUTCMonth() + 1)}-${pad2(v.getUTCDate())}`;
  }
  const x = s(v);
  if (!x || x.startsWith('0000-00-00')) return '';
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(x);
  if (iso) return `${iso[1]}-${pad2(iso[2])}-${pad2(iso[3])}`;
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(x);
  if (dmy) return `${dmy[3]}-${pad2(dmy[2])}-${pad2(dmy[1])}`;
  return '';
}

export const fmtDate = simDate;

export function simReqDate(v: unknown, label: string): string {
  const d = simDate(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    fail(`${label} wajib diisi (format tanggal tidak valid).`);
  }
  return d;
}

export function sqlDate(v: unknown): string | null {
  const d = simDate(v);
  return d === '' ? null : d;
}

/** Equivalent to PHP fmt_hm: returns 'HH:mm' or '' */
export function fmtHm(v: unknown): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    return `${pad2(v.getUTCHours())}:${pad2(v.getUTCMinutes())}`;
  }
  const x = s(v);
  if (!x) return '';
  const dt = /^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/.exec(x);
  if (dt) return `${dt[1]}:${dt[2]}`;
  const hm = /^(\d{1,2}):(\d{2})/.exec(x);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h > 23 || m > 59) return '';
    return `${pad2(h)}:${hm[2]}`;
  }
  return '';
}

/** Equivalent to PHP fmt_datetime: returns 'YYYY-MM-DD HH:mm' */
export function fmtDatetime(v: unknown): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    return `${v.getUTCFullYear()}-${pad2(v.getUTCMonth() + 1)}-${pad2(v.getUTCDate())} ${pad2(v.getUTCHours())}:${pad2(v.getUTCMinutes())}`;
  }
  const x = s(v);
  if (!x || x.startsWith('0000-00-00')) return '';
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(x);
  if (m) return `${m[1]} ${m[2]}`;
  return x;
}

/** Equivalent to PHP fmt_dmy_hm: returns 'DD/MM/YYYY HH:mm' */
export function fmtDmyHm(v: unknown): string {
  const x = fmtDatetime(v);
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(x);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]} ${m[4]}`;
}

export function simAddDays(d: string, n: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const [y, m, day] = d.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, day + n));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function simAddMonths(d: string, months: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const [y, m, day] = d.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, day));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function normJam(v: unknown, def: string): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(s(v));
  if (!m) return def;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return def;
  return `${pad2(h)}:${m[2]}`;
}

/** Parse 'YYYY-MM-DD' + 'HH:mm' (or 'YYYY-MM-DD HH:mm:ss') into epoch ms consistently */
export function parseWallClockMs(input: unknown, jam?: string): number | null {
  if (!input) return null;
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input.getTime();
  }
  const raw = s(input);
  if (!raw || raw.startsWith('0000-00-00')) return null;
  if (jam !== undefined) {
    const d = simDate(raw);
    if (!d) return null;
    const hm = fmtHm(jam) || '00:00';
    const [y, mo, da] = d.split('-').map(Number);
    const [h, mi] = hm.split(':').map(Number);
    return Date.UTC(y, mo - 1, da, h, mi, 0);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw);
  if (!m) return null;
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] || 0),
    Number(m[5] || 0),
    Number(m[6] || 0),
  );
}

/** Difference in hours rounded to 2 decimal places (minimum 0) */
export function calcHours(a: unknown, b: unknown): number | null {
  const msA = typeof a === 'number' ? a : parseWallClockMs(a);
  const msB = typeof b === 'number' ? b : parseWallClockMs(b);
  if (msA === null || msB === null) return null;
  const h = (msB - msA) / 3_600_000;
  return h < 0 ? 0 : Math.round(h * 100) / 100;
}

export function uniqStr(arr: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of arr) {
    const x = s(raw);
    if (x !== '' && !seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

export function checkRef(
  label: string,
  value: unknown,
  list: string[],
  required: boolean,
): string {
  const v = s(value);
  if (v === '') {
    if (required) fail(`${label} wajib diisi.`);
    return '';
  }
  if (!list || list.length === 0) return v;
  const lower = v.toLowerCase();
  for (const item of list) {
    const candidate = s(item);
    if (candidate.toLowerCase() === lower) {
      return candidate;
    }
  }
  fail(`${label} "${v}" tidak ada di daftar. Pilihan: ${list.join(', ')}`);
}

export function sanitizeName(n: unknown): string {
  return String(n ?? '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .slice(0, 120);
}

export function cut(v: unknown, max: number): string {
  return Array.from(s(v)).slice(0, max).join('');
}

export function stampId(prefix: string, digits = 4): string {
  const min = Math.pow(10, digits - 1);
  const max = Math.pow(10, digits);
  return `${prefix}-${nowCompactStamp()}-${randomInt(min, max)}`;
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}
