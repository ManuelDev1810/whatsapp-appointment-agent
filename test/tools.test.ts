import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalCalendar } from "../src/calendar/local.ts";
import { Store } from "../src/store.ts";
import { executeTool, toolDefs, type ToolContext } from "../src/tools.ts";
import { demoConfig, MONDAY_8AM } from "./helpers.ts";

function ctx(customerId = "18095551234"): ToolContext {
  return { config: demoConfig(), store: new Store(null), calendar: new LocalCalendar(), customerId, channel: "test", now: () => MONDAY_8AM };
}

const run = async (c: ToolContext, name: string, input: Record<string, unknown>) => {
  const r = await executeTool({ id: "t1", name, input }, c);
  return { ...r, json: JSON.parse(r.output) as Record<string, unknown> };
};

test("tool definitions are strict JSON schemas with service ids baked in", () => {
  const defs = toolDefs(demoConfig());
  assert.deepEqual(
    defs.map((d) => d.name),
    ["get_available_slots", "book_appointment", "list_my_appointments", "cancel_appointment", "reschedule_appointment", "handoff_to_human"],
  );
  for (const d of defs) {
    const s = d.input_schema as { additionalProperties?: boolean; required?: string[]; properties: Record<string, unknown> };
    assert.equal(s.additionalProperties, false, d.name);
    assert.deepEqual(s.required, Object.keys(s.properties), d.name);
  }
  const slots = defs[0]!.input_schema as { properties: { service_id: { enum: string[] } } };
  assert.deepEqual(slots.properties.service_id.enum, ["consulta", "limpieza"]);
});

test("get_available_slots covers several days and marks closed ones", async () => {
  const c = ctx();
  const r = await run(c, "get_available_slots", { date: "2026-11-14", service_id: "consulta", days: 3 });
  assert.equal(r.json["ok"], true);
  const days = r.json["days"] as { date: string; status: string; times: string[] }[];
  assert.equal(days.length, 3);
  assert.equal(days[0]?.status, "open"); // Saturday
  assert.equal(days[0]?.times[0], "08:00");
  assert.equal(days[1]?.status, "closed"); // Sunday
  assert.equal(days[2]?.status, "open"); // Monday
});

test("book, list, reschedule, cancel; ownership enforced", async () => {
  const c = ctx();
  const bad = await run(c, "book_appointment", { service_id: "consulta", date: "2026-11-09", time: "08:15", customer_name: "Ana Pérez", notes: "" });
  assert.equal(bad.json["ok"], false); // too soon (lead time)
  assert.ok(Array.isArray(bad.json["alternatives"]));

  const ok = await run(c, "book_appointment", { service_id: "consulta", date: "2026-11-09", time: "10:00", customer_name: "Ana Pérez", notes: "dolor muela" });
  assert.equal(ok.json["ok"], true);
  const appt = ok.json["appointment"] as { code: string; date: string; time: string };
  assert.match(appt.code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  assert.equal(appt.time, "10:00");

  const dup = await run(c, "book_appointment", { service_id: "limpieza", date: "2026-11-09", time: "10:15", customer_name: "Otro", notes: "" });
  assert.equal(dup.json["ok"], false);
  assert.match(String(dup.json["reason"]), /taken/);

  const list = await run(c, "list_my_appointments", {});
  assert.equal(list.json["count"], 1);

  const stranger = { ...c, customerId: "18290000000" };
  const notMine = await run(stranger, "cancel_appointment", { code: appt.code });
  assert.equal(notMine.json["ok"], false);

  const moved = await run(c, "reschedule_appointment", { code: appt.code.toLowerCase(), date: "2026-11-10", time: "13:00" });
  assert.equal(moved.json["ok"], true);
  assert.equal((moved.json["appointment"] as { date: string }).date, "2026-11-10");

  const cancelled = await run(c, "cancel_appointment", { code: appt.code });
  assert.equal(cancelled.json["ok"], true);
  assert.equal(c.store.listAppointments({ customerId: c.customerId }).length, 0);

  const again = await run(c, "cancel_appointment", { code: appt.code });
  assert.equal(again.json["already_cancelled"], true);
});

test("handoff flags the conversation; unknown tool is an error result", async () => {
  const c = ctx();
  const r = await run(c, "handoff_to_human", { reason: "quiere hablar con el doctor" });
  assert.equal(r.json["ok"], true);
  assert.equal(c.store.getConversation(c.customerId, "test").handoff?.reason, "quiere hablar con el doctor");
  const bad = await run(c, "teleport", {});
  assert.equal(bad.isError, true);
});

test("with a turn index, book / cancel / reschedule need a confirmation in a later turn", async () => {
  const c = { ...ctx(), turn: 1 };
  const args = { service_id: "consulta", date: "2026-11-10", time: "10:00", customer_name: "Ana", notes: "" };
  const first = await run(c, "book_appointment", args);
  assert.equal(first.json["needs_confirmation"], true);
  assert.equal((first.json["summary"] as { label: string }).label, "martes, 10 de noviembre de 2026");
  // same turn again: still not booked
  assert.equal((await run(c, "book_appointment", args)).json["needs_confirmation"], true);
  // changed details: a new proposal, still not booked
  c.turn = 2;
  assert.equal((await run(c, "book_appointment", { ...args, time: "11:00" })).json["needs_confirmation"], true);
  c.turn = 3;
  const booked = await run(c, "book_appointment", { ...args, time: "11:00" });
  assert.equal(booked.json["ok"], true);
  const code = (booked.json["appointment"] as { code: string }).code;

  c.turn = 4;
  assert.equal((await run(c, "reschedule_appointment", { code, date: "2026-11-12", time: "09:00" })).json["needs_confirmation"], true);
  c.turn = 5;
  assert.equal((await run(c, "reschedule_appointment", { code, date: "2026-11-12", time: "09:00" })).json["ok"], true);
  c.turn = 6;
  assert.equal((await run(c, "cancel_appointment", { code })).json["needs_confirmation"], true);
  assert.equal(c.store.listAppointments({ customerId: c.customerId }).length, 1);
  c.turn = 7;
  assert.equal((await run(c, "cancel_appointment", { code })).json["ok"], true);
  assert.equal(c.store.listAppointments({ customerId: c.customerId }).length, 0);
});

test("slots: a named time says if it is free and returns the 4 nearest; part of day filters", async () => {
  const c = ctx();
  const r = await run(c, "get_available_slots", { date: "2026-11-10", service_id: "consulta", days: 1, part_of_day: "any", preferred_time: "10am" });
  const day = (r.json["days"] as { times: string[]; preferred_time_available: boolean; free_count: number }[])[0]!;
  assert.equal(day.preferred_time_available, true);
  assert.deepEqual(day.times, ["09:00", "09:30", "10:00", "10:30"]);
  assert.equal(day.free_count, 16);
  const pm = await run(c, "get_available_slots", { date: "2026-11-10", service_id: "consulta", days: 1, part_of_day: "afternoon", preferred_time: "" });
  const pmDay = (pm.json["days"] as { times: string[] }[])[0]!;
  assert.ok(pmDay.times.length <= 6 && pmDay.times.every((t) => t >= "13:00"));
});

test("booking refuses names the customer never gave (tapped option labels, invented names)", async () => {
  const c = ctx();
  const convo = c.store.getConversation(c.customerId, "test");
  convo.turns.push({ role: "user", text: "[2026-11-09 08:00] Mar 10 · 10:30 am (martes, 10 de noviembre)", at: "" });
  const args = { service_id: "consulta", date: "2026-11-10", time: "10:30", notes: "" };
  assert.match(String((await run(c, "book_appointment", { ...args, customer_name: "Mar 10" })).json["reason"]), /not a person's name/);
  assert.match(String((await run(c, "book_appointment", { ...args, customer_name: "Cliente" })).json["reason"]), /has not told you this name/);
  convo.turns.push({ role: "user", text: "[2026-11-09 08:01] me llamo laura mejia", at: "" });
  assert.equal((await run(c, "book_appointment", { ...args, customer_name: "Laura Mejía" })).json["ok"], true);
});
