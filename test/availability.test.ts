import assert from "node:assert/strict";
import { test } from "node:test";
import { availableSlots, dayStatus, isWithinHours } from "../src/availability.ts";
import { demoConfig, MONDAY_8AM } from "./helpers.ts";

const config = demoConfig();

test("slots respect lead time, step and the lunch gap", () => {
  const slots = availableSlots({ date: "2026-11-09", durationMin: 30, config, busy: [], now: MONDAY_8AM });
  // now is 08:00, lead 60 min -> first slot 09:00; last morning slot 11:30; afternoon 13:00..16:30
  assert.equal(slots[0], "09:00");
  assert.ok(slots.includes("11:30"));
  assert.ok(!slots.includes("12:00"));
  assert.ok(slots.includes("13:00"));
  assert.equal(slots[slots.length - 1], "16:30");
  assert.equal(slots.length, 6 + 8);
});

test("a 45-minute service cannot start where it would spill past closing", () => {
  const slots = availableSlots({ date: "2026-11-09", durationMin: 45, config, busy: [], now: MONDAY_8AM });
  assert.ok(slots.includes("11:00")); // 11:00-11:45 fits
  assert.ok(!slots.includes("11:30")); // 11:30-12:15 does not
  assert.equal(slots[slots.length - 1], "16:00");
});

test("busy intervals remove overlapping slots", () => {
  const busy = [{ start: "2026-11-09T14:00:00Z", end: "2026-11-09T14:45:00Z" }]; // 10:00-10:45 local
  const slots = availableSlots({ date: "2026-11-09", durationMin: 30, config, busy, now: MONDAY_8AM });
  assert.ok(!slots.includes("10:00"));
  assert.ok(!slots.includes("10:30"));
  assert.ok(slots.includes("11:00"));
  assert.ok(slots.includes("09:30"));
});

test("closed days, past days and far-future days have no slots", () => {
  assert.equal(dayStatus("2026-11-15", config, MONDAY_8AM), "closed"); // Sunday
  assert.equal(dayStatus("2026-11-11", config, MONDAY_8AM), "closed"); // closedDates
  assert.equal(dayStatus("2026-11-08", config, MONDAY_8AM), "past");
  assert.equal(dayStatus("2027-01-15", config, MONDAY_8AM), "too-far");
  assert.equal(dayStatus("nope", config, MONDAY_8AM), "invalid");
  assert.deepEqual(availableSlots({ date: "2026-11-15", durationMin: 30, config, busy: [], now: MONDAY_8AM }), []);
});

test("isWithinHours checks the whole duration", () => {
  const at = (h: number, mi: number) => new Date(Date.UTC(2026, 10, 9, h + 4, mi));
  assert.equal(isWithinHours(at(11, 30), 30, config), true);
  assert.equal(isWithinHours(at(11, 45), 30, config), false); // ends 12:15, lunch
  assert.equal(isWithinHours(at(16, 30), 30, config), true);
  assert.equal(isWithinHours(at(16, 45), 30, config), false);
  assert.equal(isWithinHours(new Date(Date.UTC(2026, 10, 15, 14, 0)), 30, config), false); // Sunday
});
