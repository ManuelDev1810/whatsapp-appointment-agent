// Time-zone helpers built on Intl only (no dependencies).
import type { Weekday } from "./types.ts";

export interface LocalParts {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  weekday: Weekday;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of an instant in the given IANA time zone. */
export function localParts(date: Date, tz: string): LocalParts {
  const parts = formatter(tz).formatToParts(date);
  const get = (t: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === t)?.value ?? "";
  return {
    y: Number(get("year")),
    m: Number(get("month")),
    d: Number(get("day")),
    h: Number(get("hour")) % 24,
    mi: Number(get("minute")),
    weekday: get("weekday").toLowerCase().slice(0, 3) as Weekday,
  };
}

/** Offset of `tz` from UTC at the given instant, in minutes (east positive). */
export function tzOffsetMinutes(date: Date, tz: string): number {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, date.getUTCSeconds(), date.getUTCMilliseconds());
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** Instant for a wall-clock time in `tz`. Handles DST by a second pass. */
export function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const off1 = tzOffsetMinutes(new Date(guess), tz);
  let utc = guess - off1 * 60000;
  const off2 = tzOffsetMinutes(new Date(utc), tz);
  if (off2 !== off1) utc = guess - off2 * 60000;
  return new Date(utc);
}

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function parseDate(s: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  // Reject impossible dates like 2026-02-31
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

export function parseTime(s: string): { h: number; mi: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return { h, mi };
}

export function toDateString(p: { y: number; m: number; d: number }): string {
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

export function toTimeString(p: { h: number; mi: number }): string {
  return `${pad2(p.h)}:${pad2(p.mi)}`;
}

/** Add whole days to a YYYY-MM-DD string. */
export function addDays(dateStr: string, n: number): string {
  const p = parseDate(dateStr);
  if (!p) throw new Error(`bad date ${dateStr}`);
  const t = Date.UTC(p.y, p.m - 1, p.d + n, 12);
  const d = new Date(t);
  return toDateString({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() });
}

export function daysBetween(a: string, b: string): number {
  const pa = parseDate(a);
  const pb = parseDate(b);
  if (!pa || !pb) throw new Error("bad date");
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

export function weekdayOf(dateStr: string, tz: string): Weekday {
  const p = parseDate(dateStr);
  if (!p) throw new Error(`bad date ${dateStr}`);
  return localParts(zonedToUtc(p.y, p.m, p.d, 12, 0, tz), tz).weekday;
}

/** "domingo, 9 de noviembre de 2026, 19:05" */
export function formatLocal(date: Date, tz: string, locale = "es-DO", withTime = true): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : {}),
  }).format(date);
}

/** "2026-11-09 19:05" in the zone */
export function stamp(date: Date, tz: string): string {
  const p = localParts(date, tz);
  return `${toDateString(p)} ${toTimeString(p)}`;
}
