import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.ts";
import type { Appointment } from "../src/types.ts";

function appt(code: string, start: string, minutes = 30, customerId = "c1"): Appointment {
  const s = new Date(start);
  return {
    code,
    customerId,
    customerName: "Ana",
    serviceId: "consulta",
    start: s.toISOString(),
    end: new Date(s.getTime() + minutes * 60000).toISOString(),
    status: "confirmed",
    channel: "test",
    createdAt: s.toISOString(),
    updatedAt: s.toISOString(),
  };
}

test("codes look like ABC-123 and never repeat", () => {
  const store = new Store(null);
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const c = store.newCode();
    assert.match(c, /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);
    seen.add(c);
  }
  assert.equal(seen.size, 50);
});

test("conflicts, busy intervals and listing", () => {
  const store = new Store(null);
  store.addAppointment(appt("AAA-111", "2026-11-09T14:00:00Z"));
  store.addAppointment(appt("BBB-222", "2026-11-10T14:00:00Z", 30, "c2"));
  assert.equal(store.hasConflict(new Date("2026-11-09T14:15:00Z"), new Date("2026-11-09T14:45:00Z")), true);
  assert.equal(store.hasConflict(new Date("2026-11-09T14:30:00Z"), new Date("2026-11-09T15:00:00Z")), false);
  assert.equal(store.hasConflict(new Date("2026-11-09T14:00:00Z"), new Date("2026-11-09T14:30:00Z"), "AAA-111"), false);
  assert.equal(store.busyIntervals(new Date("2026-11-09T00:00:00Z"), new Date("2026-11-10T00:00:00Z")).length, 1);
  assert.equal(store.listAppointments({ customerId: "c1" }).length, 1);
  assert.equal(store.listAppointments({ from: new Date("2026-11-10T00:00:00Z") }).length, 1);
  const a = store.findByCode("aaa-111");
  assert.ok(a);
  a.status = "cancelled";
  assert.equal(store.listAppointments({ customerId: "c1" }).length, 0);
  assert.equal(store.listAppointments({ customerId: "c1", includeCancelled: true }).length, 1);
});

test("trimConversation cuts at a user turn", () => {
  const store = new Store(null);
  const c = store.getConversation("x", "test");
  for (let i = 0; i < 10; i++) {
    c.turns.push({ role: "user", text: `u${i}`, at: "" });
    c.turns.push({ role: "assistant", text: "", toolCalls: [{ id: `t${i}`, name: "list_my_appointments", input: {} }], at: "" });
    c.turns.push({ role: "tool", results: [{ id: `t${i}`, name: "list_my_appointments", output: "{}" }], at: "" });
    c.turns.push({ role: "assistant", text: `a${i}`, toolCalls: [], at: "" });
  }
  store.trimConversation(c, 10);
  assert.equal(c.turns[0]?.role, "user");
  assert.ok(c.turns.length <= 10);
  assert.equal(c.turns[c.turns.length - 1]?.role, "assistant");
});
