import { readFileSync } from "node:fs";
import type { BusinessConfig, Weekday } from "./types.ts";

const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export function env(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export function loadBusinessConfig(path = env("BUSINESS_CONFIG", "./config/business.json")): BusinessConfig {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<BusinessConfig>;
  return validateBusinessConfig(raw);
}

export function validateBusinessConfig(raw: Partial<BusinessConfig>): BusinessConfig {
  const problems: string[] = [];
  if (!raw.name) problems.push("name is required");
  if (!raw.timezone) problems.push("timezone is required (e.g. America/Santo_Domingo)");
  if (!raw.address) problems.push("address is required");
  if (!raw.services || raw.services.length === 0) problems.push("at least one service is required");
  if (!raw.hours) problems.push("hours is required");
  if (raw.timezone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: raw.timezone });
    } catch {
      problems.push(`unknown timezone ${raw.timezone}`);
    }
  }
  for (const s of raw.services ?? []) {
    if (!s.id || !/^[a-z0-9_-]+$/.test(s.id)) problems.push(`service id "${s.id}" must be lowercase letters, digits, - or _`);
    if (!s.name) problems.push(`service ${s.id} needs a name`);
    if (!Number.isInteger(s.durationMin) || s.durationMin <= 0) problems.push(`service ${s.id} needs durationMin > 0`);
  }
  if (problems.length) throw new Error(`business config invalid:\n- ${problems.join("\n- ")}`);
  const hours = {} as Record<Weekday, [string, string][]>;
  for (const d of WEEKDAYS) hours[d] = raw.hours?.[d] ?? [];
  return {
    name: raw.name!,
    timezone: raw.timezone!,
    locale: raw.locale ?? "es-DO",
    address: raw.address!,
    phone: raw.phone,
    description: raw.description ?? { es: "", en: "" },
    hours,
    closedDates: raw.closedDates ?? [],
    slotStepMin: raw.slotStepMin ?? 30,
    minLeadMinutes: raw.minLeadMinutes ?? 60,
    maxDaysAhead: raw.maxDaysAhead ?? 30,
    services: raw.services!.map((s) => ({ ...s, nameEn: s.nameEn ?? s.name })),
    faq: raw.faq ?? [],
    policies: raw.policies ?? [],
    handoffNote: raw.handoffNote,
    bookingEnabled: raw.bookingEnabled ?? true,
    bookingNote: raw.bookingNote,
    handoffPauseHours: raw.handoffPauseHours ?? 12,
  };
}
