// The six actions the assistant can take. Definitions are plain JSON Schema so both
// providers can use them; execution talks to the store and the calendar.
import { availableSlots, dayStatus, isWithinHours } from "./availability.ts";
import type { CalendarSync } from "./calendar/types.ts";
import type { ToolCall, ToolDef, ToolResult } from "./llm/types.ts";
import type { Store } from "./store.ts";
import { addDays, formatLocal, localParts, parseDate, parseTime, toDateString, toTimeString, weekdayOf, zonedToUtc } from "./time.ts";
import type { Appointment, BusinessConfig, ServiceDef } from "./types.ts";

export interface ToolContext {
  config: BusinessConfig;
  store: Store;
  calendar: CalendarSync;
  customerId: string;
  channel: string;
  now: () => Date;
  log?: (msg: string) => void;
  /**
   * Index of the customer message being handled. When set, booking, cancelling and
   * rescheduling need two calls in different turns: the first returns a summary to
   * confirm, the second (after the customer said yes) executes. Unset = no gate.
   */
  turn?: number;
}

/**
 * Enforces "ask the customer first" in code: the same action must be requested again in a
 * later turn (after a new customer message) before it runs. Returns null when it may run.
 */
function confirmGate(ctx: ToolContext, action: string, args: Record<string, unknown>, summary: Record<string, unknown>): Record<string, unknown> | null {
  if (ctx.turn === undefined) return null;
  const convo = ctx.store.getConversation(ctx.customerId, ctx.channel);
  const key = JSON.stringify({ action, ...args });
  if (convo.proposal && convo.proposal.key === key && convo.proposal.turn < ctx.turn) {
    convo.proposal = undefined;
    return null;
  }
  convo.proposal = { key, turn: ctx.turn };
  ctx.store.save();
  return {
    ok: false,
    needs_confirmation: true,
    summary,
    instruction: "Not done yet. Send this summary to the customer and ask them to confirm. When they answer yes, call this tool again with exactly the same arguments.",
  };
}

/** Times returned per day: a few spread over the day, or the ones nearest to what the customer asked for. */
const SPREAD_PER_DAY = 6;
const NEAREST_PER_DAY = 4;

const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Picks what to show: nearest to the preferred time, else evenly spread (first and last included). */
export function pickTimes(times: string[], partOfDay: string, preferred: string): string[] {
  const pool = times.filter((t) => (partOfDay === "morning" ? t < "12:00" : partOfDay === "afternoon" ? t >= "12:00" : true));
  if (preferred) {
    const p = minutes(preferred);
    return [...pool].sort((a, b) => Math.abs(minutes(a) - p) - Math.abs(minutes(b) - p)).slice(0, NEAREST_PER_DAY).sort();
  }
  if (pool.length <= SPREAD_PER_DAY) return pool;
  const picked = new Set<string>();
  for (let i = 0; i < SPREAD_PER_DAY; i++) picked.add(pool[Math.round((i * (pool.length - 1)) / (SPREAD_PER_DAY - 1))]!);
  return [...picked];
}

/** "10:00", "10am", "3 pm", "15:30" -> "HH:MM"; anything else -> "". */
function normalizeTime(raw: string): string {
  const p = parseTime(raw);
  if (p) return toTimeString(p);
  const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\.?$/i.exec(raw.trim());
  if (!m) return "";
  let h = Number(m[1]);
  if (m[3]!.toLowerCase() === "p" && h < 12) h += 12;
  if (m[3]!.toLowerCase() === "a" && h === 12) h = 0;
  return h < 24 ? toTimeString({ h, mi: Number(m[2] ?? 0) }) : "";
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/**
 * A name the customer really gave: no digits or option labels, and (once the customer has written
 * anything) at least one of its words appears in their own messages or channel profile name.
 * Stops small models from booking as "Mar 1" after a tapped list row or inventing "Cliente".
 */
function nameProblem(ctx: ToolContext, name: string): string | null {
  if (/[\d·]/.test(name) || /\b(am|pm)\b/i.test(name)) return "That is not a person's name. Ask the customer for their full name.";
  const convo = ctx.store.findConversation(ctx.customerId);
  const said = (convo?.turns ?? []).filter((t) => t.role === "user").map((t) => (t.role === "user" ? fold(t.text) : ""));
  if (said.length === 0) return null;
  const haystack = ` ${[...said, fold(convo?.name ?? "")].join(" ").replace(/[^\p{L}\s]/gu, " ")} `;
  const words = fold(name).split(/\s+/).filter((w) => w.length >= 2);
  if (words.some((w) => haystack.includes(` ${w} `))) return null;
  return "The customer has not told you this name. Ask for their full name and use exactly what they write; never invent one.";
}

const BOOKING_TOOLS = new Set(["get_available_slots", "book_appointment", "list_my_appointments", "cancel_appointment", "reschedule_appointment"]);

/** Tools offered to the model. With booking turned off (FAQ-only tier) only the handoff remains. */
export function toolDefs(config: BusinessConfig): ToolDef[] {
  const all = allToolDefs(config);
  return config.bookingEnabled ? all : all.filter((d) => !BOOKING_TOOLS.has(d.name));
}

function allToolDefs(config: BusinessConfig): ToolDef[] {
  const serviceIds = config.services.map((s) => s.id);
  const date = { type: "string", description: "Date in the business time zone, format YYYY-MM-DD" };
  const time = { type: "string", description: "Local start time, 24h format HH:MM (e.g. 14:30)" };
  const code = { type: "string", description: "Appointment code the customer received, like ABC-123" };
  return [
    {
      name: "get_available_slots",
      description:
        "Free start times for a service on one or more days. Call this before offering any time to the customer. Returns per-day status, a few times to offer and, when the customer named a time, whether that exact time is free.",
      input_schema: {
        type: "object",
        properties: {
          date,
          service_id: { type: "string", enum: serviceIds, description: "Service id from the services list" },
          days: { type: "integer", minimum: 1, maximum: 7, description: "How many consecutive days to check starting at date (1-7)" },
          part_of_day: { type: "string", enum: ["any", "morning", "afternoon"], description: "morning/afternoon if the customer asked for one, else any" },
          preferred_time: { type: "string", description: "Time the customer asked for, HH:MM 24h (\"10am\" -> 10:00), or empty string" },
        },
        required: ["date", "service_id", "days", "part_of_day", "preferred_time"],
        additionalProperties: false,
      },
    },
    {
      name: "book_appointment",
      description: "Book an appointment once the customer confirmed service, date, time and their name. Returns a confirmation code.",
      input_schema: {
        type: "object",
        properties: {
          service_id: { type: "string", enum: serviceIds },
          date,
          time,
          customer_name: { type: "string", description: "Customer's full name as they gave it" },
          notes: { type: "string", description: "Anything relevant for the staff (symptoms, preferences). Empty string if none." },
        },
        required: ["service_id", "date", "time", "customer_name", "notes"],
        additionalProperties: false,
      },
    },
    {
      name: "list_my_appointments",
      description: "Upcoming appointments of this customer (by their phone number). Use before cancelling or rescheduling when the customer gives no code.",
      input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
    {
      name: "cancel_appointment",
      description: "Cancel one of this customer's appointments after they confirm they want to cancel.",
      input_schema: { type: "object", properties: { code }, required: ["code"], additionalProperties: false },
    },
    {
      name: "reschedule_appointment",
      description: "Move one of this customer's appointments to a new date and time after they confirm.",
      input_schema: { type: "object", properties: { code, date, time }, required: ["code", "date", "time"], additionalProperties: false },
    },
    {
      name: "handoff_to_human",
      description:
        "Flag this conversation for a staff member: the customer asks for a person, is upset, has a question the business info does not answer, or wants something outside booking.",
      input_schema: {
        type: "object",
        properties: { reason: { type: "string", description: "One line for the staff about what the customer needs" } },
        required: ["reason"],
        additionalProperties: false,
      },
    },
  ];
}

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  return typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim();
}

function findService(config: BusinessConfig, id: string): ServiceDef | undefined {
  const norm = id.trim().toLowerCase();
  return config.services.find((s) => s.id === norm) ?? config.services.find((s) => s.name.toLowerCase() === norm || s.nameEn.toLowerCase() === norm);
}

function serviceOut(s: ServiceDef) {
  return { id: s.id, name: s.name, name_en: s.nameEn, duration_min: s.durationMin, price: s.price ?? "" };
}

async function busyFor(ctx: ToolContext, from: Date, to: Date) {
  const external = await ctx.calendar.listBusy(from, to);
  return [...ctx.store.busyIntervals(from, to), ...external];
}

function dayBounds(date: string, tz: string): [Date, Date] {
  const p = parseDate(date)!;
  const n = parseDate(addDays(date, 1))!;
  return [zonedToUtc(p.y, p.m, p.d, 0, 0, tz), zonedToUtc(n.y, n.m, n.d, 0, 0, tz)];
}

/** "lunes, 23 de noviembre de 2026" in the business locale. */
function dayLabel(date: string, config: BusinessConfig): string {
  const p = parseDate(date)!;
  return formatLocal(zonedToUtc(p.y, p.m, p.d, 12, 0, config.timezone), config.timezone, config.locale, false);
}

function apptOut(a: Appointment, ctx: ToolContext) {
  const s = findService(ctx.config, a.serviceId);
  const start = new Date(a.start);
  const lp = localParts(start, ctx.config.timezone);
  return {
    code: a.code,
    service: s?.name ?? a.serviceId,
    date: toDateString(lp),
    time: toTimeString(lp),
    label: dayLabel(toDateString(lp), ctx.config),
    when: formatLocal(start, ctx.config.timezone, ctx.config.locale),
    status: a.status,
  };
}

/** Validates a requested start for a service; returns the instant or a reason. */
async function validateStart(
  ctx: ToolContext,
  service: ServiceDef,
  date: string,
  time: string,
  ignoreCode?: string,
): Promise<{ ok: true; start: Date; end: Date } | { ok: false; reason: string; alternatives?: string[] }> {
  const { config } = ctx;
  const p = parseDate(date);
  const t = parseTime(time);
  if (!p) return { ok: false, reason: `Invalid date "${date}", expected YYYY-MM-DD` };
  if (!t) return { ok: false, reason: `Invalid time "${time}", expected HH:MM` };
  const status = dayStatus(date, config, ctx.now());
  if (status !== "open") return { ok: false, reason: `The business is ${status === "closed" ? "closed" : status === "past" ? "not taking past dates" : "not booking that far ahead"} on ${date}` };
  const start = zonedToUtc(p.y, p.m, p.d, t.h, t.mi, config.timezone);
  const end = new Date(start.getTime() + service.durationMin * 60000);
  const [from, to] = dayBounds(date, config.timezone);
  const busy = await busyFor(ctx, from, to);
  const alternatives = availableSlots({ date, durationMin: service.durationMin, config, busy, now: ctx.now() });
  if (!isWithinHours(start, service.durationMin, config)) return { ok: false, reason: `${time} is outside opening hours on ${date}`, alternatives };
  if (start.getTime() < ctx.now().getTime() + config.minLeadMinutes * 60000) {
    return { ok: false, reason: `${time} is too soon; bookings need at least ${config.minLeadMinutes} minutes notice`, alternatives };
  }
  const conflict =
    ctx.store.hasConflict(start, end, ignoreCode) ||
    busy.some((b) => start.getTime() < Date.parse(b.end) && Date.parse(b.start) < end.getTime());
  if (conflict) return { ok: false, reason: `${time} on ${date} is already taken`, alternatives };
  return { ok: true, start, end };
}

function summaryFor(a: Appointment, config: BusinessConfig): { summary: string; description: string } {
  const s = config.services.find((x) => x.id === a.serviceId);
  return {
    summary: `${s?.name ?? a.serviceId} - ${a.customerName}`,
    description: `Código: ${a.code}\nCliente: ${a.customerName}\nTeléfono: ${a.customerId}\nCanal: ${a.channel}${a.notes ? `\nNotas: ${a.notes}` : ""}`,
  };
}

export async function executeTool(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  const done = (output: unknown, isError = false): ToolResult => ({ id: call.id, name: call.name, output: JSON.stringify(output), isError });
  try {
    const input = call.input ?? {};
    const { config, store } = ctx;
    if (!config.bookingEnabled && BOOKING_TOOLS.has(call.name)) {
      return done({ ok: false, reason: "Booking is turned off for this business. Do not offer times; follow the booking instructions in the system prompt." });
    }
    switch (call.name) {
      case "get_available_slots": {
        const service = findService(config, str(input, "service_id"));
        if (!service) return done({ ok: false, reason: `Unknown service. Valid ids: ${config.services.map((s) => s.id).join(", ")}` });
        const first = str(input, "date");
        if (!parseDate(first)) return done({ ok: false, reason: `Invalid date "${first}", expected YYYY-MM-DD` });
        const days = Math.min(7, Math.max(1, Number(input["days"]) || 1));
        const partOfDay = str(input, "part_of_day") || "any";
        const preferred = normalizeTime(str(input, "preferred_time"));
        const out: { date: string; weekday: string; label: string; status: string; times: string[]; free_count: number; preferred_time_available?: boolean }[] = [];
        for (let i = 0; i < days; i++) {
          const date = addDays(first, i);
          const status = dayStatus(date, config, ctx.now());
          const weekday = weekdayOf(date, config.timezone);
          const label = dayLabel(date, config);
          if (status !== "open") {
            out.push({ date, weekday, label, status, times: [], free_count: 0 });
            continue;
          }
          const [from, to] = dayBounds(date, config.timezone);
          const busy = await busyFor(ctx, from, to);
          const times = availableSlots({ date, durationMin: service.durationMin, config, busy, now: ctx.now() });
          const row: (typeof out)[number] = {
            date,
            weekday,
            label,
            status: times.length ? "open" : "full",
            times: pickTimes(times, partOfDay, preferred),
            free_count: times.length,
          };
          if (preferred) row.preferred_time_available = times.includes(preferred);
          out.push(row);
        }
        return done({ ok: true, service: serviceOut(service), days: out, hint: "Offer at most 4 of these times. Name the day exactly as in label and write times as 12-hour with am/pm (e.g. 3:00 pm). If preferred_time_available is true, do not list times: say that time is available and ask for what is still missing (usually the customer's full name). If it is false, say so and offer the times listed." });
      }
      case "book_appointment": {
        const service = findService(config, str(input, "service_id"));
        if (!service) return done({ ok: false, reason: `Unknown service. Valid ids: ${config.services.map((s) => s.id).join(", ")}` });
        const name = str(input, "customer_name");
        if (name.length < 2) return done({ ok: false, reason: "customer_name is required" });
        const badName = nameProblem(ctx, name);
        if (badName) return done({ ok: false, reason: badName });
        const v = await validateStart(ctx, service, str(input, "date"), str(input, "time"));
        if (!v.ok) return done({ ok: false, reason: v.reason, alternatives: v.alternatives?.slice(0, 6) });
        const args = { service_id: service.id, date: str(input, "date"), time: str(input, "time"), customer_name: name };
        const gate = confirmGate(ctx, "book", args, {
          service: service.name,
          label: dayLabel(args.date, config),
          date: args.date,
          time: args.time,
          customer_name: name,
          duration_min: service.durationMin,
          price: service.price ?? "",
        });
        if (gate) return done(gate);
        const nowIso = ctx.now().toISOString();
        const appt: Appointment = {
          code: store.newCode(),
          customerId: ctx.customerId,
          customerName: name,
          serviceId: service.id,
          start: v.start.toISOString(),
          end: v.end.toISOString(),
          notes: str(input, "notes") || undefined,
          status: "confirmed",
          channel: ctx.channel,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const { summary, description } = summaryFor(appt, config);
        appt.externalId = await ctx.calendar.create(appt, summary, description);
        store.addAppointment(appt);
        store.save();
        ctx.log?.(`booked ${appt.code} ${appt.serviceId} ${appt.start} for ${ctx.customerId}`);
        return done({ ok: true, appointment: apptOut(appt, ctx), duration_min: service.durationMin, price: service.price ?? "" });
      }
      case "list_my_appointments": {
        const list = store.listAppointments({ customerId: ctx.customerId, from: ctx.now() }).map((a) => apptOut(a, ctx));
        return done({ ok: true, appointments: list, count: list.length });
      }
      case "cancel_appointment": {
        const appt = store.findByCode(str(input, "code"));
        if (!appt || appt.customerId !== ctx.customerId) return done({ ok: false, reason: "No appointment with that code for this customer" });
        if (appt.status === "cancelled") return done({ ok: true, already_cancelled: true, appointment: apptOut(appt, ctx) });
        const gate = confirmGate(ctx, "cancel", { code: appt.code }, { action: "cancel", appointment: apptOut(appt, ctx) });
        if (gate) return done(gate);
        appt.status = "cancelled";
        appt.updatedAt = ctx.now().toISOString();
        await ctx.calendar.remove(appt);
        store.save();
        ctx.log?.(`cancelled ${appt.code}`);
        return done({ ok: true, appointment: apptOut(appt, ctx) });
      }
      case "reschedule_appointment": {
        const appt = store.findByCode(str(input, "code"));
        if (!appt || appt.customerId !== ctx.customerId) return done({ ok: false, reason: "No appointment with that code for this customer" });
        if (appt.status === "cancelled") return done({ ok: false, reason: "That appointment was cancelled; book a new one instead" });
        const service = findService(config, appt.serviceId);
        if (!service) return done({ ok: false, reason: "Service no longer offered; book a new appointment" });
        const v = await validateStart(ctx, service, str(input, "date"), str(input, "time"), appt.code);
        if (!v.ok) return done({ ok: false, reason: v.reason, alternatives: v.alternatives?.slice(0, 6) });
        const previous = apptOut(appt, ctx);
        const to = { date: str(input, "date"), time: str(input, "time") };
        const gate = confirmGate(ctx, "reschedule", { code: appt.code, ...to }, { action: "reschedule", from: previous, to: { ...to, label: dayLabel(to.date, config) } });
        if (gate) return done(gate);
        appt.start = v.start.toISOString();
        appt.end = v.end.toISOString();
        appt.updatedAt = ctx.now().toISOString();
        const { summary, description } = summaryFor(appt, config);
        await ctx.calendar.update(appt, summary, description);
        store.save();
        ctx.log?.(`rescheduled ${appt.code} -> ${appt.start}`);
        return done({ ok: true, previous, appointment: apptOut(appt, ctx) });
      }
      case "handoff_to_human": {
        const convo = store.getConversation(ctx.customerId, ctx.channel);
        convo.handoff = { reason: str(input, "reason") || "customer asked for a person", at: ctx.now().toISOString() };
        store.save();
        ctx.log?.(`handoff ${ctx.customerId}: ${convo.handoff.reason}`);
        return done({ ok: true, note: config.handoffNote ?? "A team member will follow up in this chat." });
      }
      default:
        return done({ ok: false, reason: `Unknown tool ${call.name}` }, true);
    }
  } catch (err) {
    return done({ ok: false, reason: err instanceof Error ? err.message : String(err) }, true);
  }
}
