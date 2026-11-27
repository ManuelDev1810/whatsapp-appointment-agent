// Tappable choices for a reply, derived from what the tools returned in this turn (never from the
// model's imagination): the free times the reply offers become a list, and a pending booking,
// cancellation or reschedule gets "yes / change" buttons. Plain text keeps working either way.
import type { ToolResult } from "./llm/types.ts";
import { parseDate, zonedToUtc } from "./time.ts";
import type { BusinessConfig, ReplyOptions } from "./types.ts";

export type Lang = "es" | "en";

const GATED = new Set(["book_appointment", "cancel_appointment", "reschedule_appointment"]);
const MAX_ROWS = 9; // + "another day or time" = WhatsApp's 10-row limit

const WEEKDAYS: Record<Lang, string[]> = {
  es: ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"],
  en: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
};

const UI = {
  es: { yes: "Sí, confirmo", change: "Cambiar algo", button: "Ver horarios", other: "Otro día u hora", prompt: "Elige una opción 👇" },
  en: { yes: "Yes, confirm", change: "Change something", button: "See times", other: "Another day or time", prompt: "Pick one 👇" },
};

export function shortPrompt(lang: Lang): string {
  return UI[lang].prompt;
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

const TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)?(?![\d])/gi;

/** Every "HH:MM" (24h) the text could mean: "3 pm" -> 15:00, "1:30" -> 01:30 and 13:30. Bare numbers ("23rd") are not times. */
export function mentionedTimes(text: string): { times: Set<string>; rest: string } {
  const times = new Set<string>();
  const rest = text.replace(TIME_RE, (whole, h: string, m: string | undefined, ap: string | undefined) => {
    if (!m && !ap) return whole;
    let hour = Number(h);
    const min = m ?? "00";
    if (hour > 23 || Number(min) > 59) return whole;
    const pad = (n: number) => `${String(n).padStart(2, "0")}:${min}`;
    if (ap) {
      const pm = ap.toLowerCase().startsWith("p");
      if (pm && hour < 12) hour += 12;
      if (!pm && hour === 12) hour = 0;
      times.add(pad(hour));
    } else {
      times.add(pad(hour));
      if (hour < 12) times.add(pad(hour + 12));
    }
    return " ";
  });
  return { times, rest };
}

function to12h(t: string): string {
  const [h, m] = t.split(":").map(Number) as [number, number];
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

function dayNames(date: string, tz: string, lang: Lang): { short: string; long: string; weekdayIdx: number; day: number } {
  const p = parseDate(date)!;
  const noon = zonedToUtc(p.y, p.m, p.d, 12, 0, tz);
  const locale = lang === "en" ? "en-US" : "es-DO";
  const wd = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: tz }).format(noon).replace(".", "");
  const short = `${wd} ${p.d}`;
  const long = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(noon);
  const weekdayIdx = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return { short: cap(short), long, weekdayIdx, day: p.d };
}

interface SlotDay {
  date: string;
  status: string;
  times: string[];
}

function lastRelevant(results: ToolResult[]): { name: string; out: Record<string, unknown> } | undefined {
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i]!;
    if (r.name !== "get_available_slots" && !GATED.has(r.name)) continue;
    try {
      return { name: r.name, out: JSON.parse(r.output) as Record<string, unknown> };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Choices to attach to `reply`, or undefined for a plain message. */
export function buildOptions(reply: string, results: ToolResult[], config: BusinessConfig, lang: Lang): ReplyOptions | undefined {
  const last = lastRelevant(results);
  if (!last) return undefined;
  const ui = UI[lang];

  if (GATED.has(last.name)) {
    if (last.out["needs_confirmation"] !== true) return undefined;
    return { kind: "buttons", buttons: [{ id: "confirm:yes", title: ui.yes }, { id: "confirm:change", title: ui.change }] };
  }

  if (last.out["ok"] !== true || !Array.isArray(last.out["days"])) return undefined;
  const days = (last.out["days"] as SlotDay[]).filter((d) => d.status === "open" && d.times.length > 0);
  if (days.length === 0) return undefined;

  const { times, rest } = mentionedTimes(reply);
  if (times.size < 2) return undefined;
  const text = fold(rest);

  const named = days.filter((d) => {
    const n = dayNames(d.date, config.timezone, lang);
    const mentionsWeekday = [WEEKDAYS.es[n.weekdayIdx]!, WEEKDAYS.en[n.weekdayIdx]!].some((w) => text.includes(w));
    const mentionsNumber = new RegExp(`(^|[^\\d])${n.day}(st|nd|rd|th)?(?![\\d])`).test(text);
    return mentionsWeekday || mentionsNumber;
  });
  const candidates = named.length > 0 ? named : days.length === 1 ? days : [];

  const rows: { id: string; title: string; description?: string }[] = [];
  for (const d of candidates) {
    const n = dayNames(d.date, config.timezone, lang);
    for (const t of d.times) {
      if (!times.has(t) || rows.length >= MAX_ROWS) continue;
      rows.push({ id: `slot:${d.date}T${t}`, title: `${n.short} · ${to12h(t)}`, description: n.long });
    }
  }
  if (rows.length < 2) return undefined;
  rows.push({ id: "slot:other", title: ui.other });
  return { kind: "list", button: ui.button, rows };
}
