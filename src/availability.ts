import type { BusinessConfig, Interval } from "./types.ts";
import { daysBetween, localParts, parseDate, parseTime, toDateString, toTimeString, weekdayOf, zonedToUtc } from "./time.ts";

export function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export interface SlotQuery {
  /** YYYY-MM-DD in the business time zone */
  date: string;
  durationMin: number;
  config: BusinessConfig;
  busy: Interval[];
  now: Date;
}

/** Reasons a day has no slots, for better answers to the customer. */
export type DayStatus = "open" | "closed" | "past" | "too-far" | "invalid";

export function dayStatus(date: string, config: BusinessConfig, now: Date): DayStatus {
  const p = parseDate(date);
  if (!p) return "invalid";
  const today = toDateString(localParts(now, config.timezone));
  if (date < today) return "past";
  if (daysBetween(today, date) > config.maxDaysAhead) return "too-far";
  if (config.closedDates?.includes(date)) return "closed";
  const ranges = config.hours[weekdayOf(date, config.timezone)] ?? [];
  return ranges.length === 0 ? "closed" : "open";
}

/** Free start times ("HH:MM", local) for a service of `durationMin` on `date`. */
export function availableSlots(q: SlotQuery): string[] {
  const { date, durationMin, config, busy, now } = q;
  if (dayStatus(date, config, now) !== "open") return [];
  const p = parseDate(date);
  if (!p) return [];
  const tz = config.timezone;
  const ranges = config.hours[weekdayOf(date, tz)] ?? [];
  const earliest = now.getTime() + config.minLeadMinutes * 60000;
  const busyMs = busy.map((b) => [Date.parse(b.start), Date.parse(b.end)] as const);
  const durMs = durationMin * 60000;
  const stepMs = Math.max(5, config.slotStepMin) * 60000;
  const out: string[] = [];
  for (const [from, to] of ranges) {
    const f = parseTime(from);
    const t = parseTime(to);
    if (!f || !t) continue;
    const rangeStart = zonedToUtc(p.y, p.m, p.d, f.h, f.mi, tz).getTime();
    const rangeEnd = zonedToUtc(p.y, p.m, p.d, t.h, t.mi, tz).getTime();
    for (let s = rangeStart; s + durMs <= rangeEnd; s += stepMs) {
      const e = s + durMs;
      if (s < earliest) continue;
      if (busyMs.some(([bs, be]) => overlaps(s, e, bs, be))) continue;
      out.push(toTimeString(localParts(new Date(s), tz)));
    }
  }
  return out;
}

/** True when [start, start+duration) sits fully inside one opening range of that day. */
export function isWithinHours(start: Date, durationMin: number, config: BusinessConfig): boolean {
  const tz = config.timezone;
  const lp = localParts(start, tz);
  const date = toDateString(lp);
  if (config.closedDates?.includes(date)) return false;
  const ranges = config.hours[lp.weekday] ?? [];
  const s = start.getTime();
  const e = s + durationMin * 60000;
  return ranges.some(([from, to]) => {
    const f = parseTime(from);
    const t = parseTime(to);
    if (!f || !t) return false;
    const rs = zonedToUtc(lp.y, lp.m, lp.d, f.h, f.mi, tz).getTime();
    const re = zonedToUtc(lp.y, lp.m, lp.d, t.h, t.mi, tz).getTime();
    return s >= rs && e <= re;
  });
}
