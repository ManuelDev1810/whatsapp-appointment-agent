import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, daysBetween, localParts, parseDate, parseTime, stamp, tzOffsetMinutes, weekdayOf, zonedToUtc } from "../src/time.ts";

const SD = "America/Santo_Domingo";
const NY = "America/New_York";

test("zonedToUtc: Santo Domingo is UTC-4 all year", () => {
  assert.equal(zonedToUtc(2026, 11, 9, 8, 0, SD).toISOString(), "2026-11-09T12:00:00.000Z");
  assert.equal(zonedToUtc(2026, 7, 1, 8, 0, SD).toISOString(), "2026-07-01T12:00:00.000Z");
  assert.equal(tzOffsetMinutes(new Date("2026-11-09T12:00:00Z"), SD), -240);
});

test("zonedToUtc: handles DST in New York", () => {
  assert.equal(zonedToUtc(2026, 7, 1, 8, 0, NY).toISOString(), "2026-07-01T12:00:00.000Z"); // EDT
  assert.equal(zonedToUtc(2026, 1, 15, 8, 0, NY).toISOString(), "2026-01-15T13:00:00.000Z"); // EST
});

test("localParts round-trips", () => {
  const p = localParts(new Date("2026-11-09T12:05:00Z"), SD);
  assert.deepEqual(p, { y: 2026, m: 11, d: 9, h: 8, mi: 5, weekday: "mon" });
  assert.equal(stamp(new Date("2026-11-09T23:30:00Z"), SD), "2026-11-09 19:30");
});

test("parseDate / parseTime reject garbage", () => {
  assert.deepEqual(parseDate("2026-11-09"), { y: 2026, m: 11, d: 9 });
  assert.equal(parseDate("2026-02-31"), null);
  assert.equal(parseDate("9/11/2026"), null);
  assert.deepEqual(parseTime("9:05"), { h: 9, mi: 5 });
  assert.equal(parseTime("25:00"), null);
  assert.equal(parseTime("2 pm"), null);
});

test("addDays, daysBetween, weekdayOf", () => {
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(daysBetween("2026-11-09", "2026-11-16"), 7);
  assert.equal(weekdayOf("2026-11-09", SD), "mon");
  assert.equal(weekdayOf("2026-11-15", SD), "sun");
});
