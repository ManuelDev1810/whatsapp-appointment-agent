import assert from "node:assert/strict";
import { test } from "node:test";
import { detectLang } from "../src/agent.ts";
import type { ToolResult } from "../src/llm/types.ts";
import { buildOptions, mentionedTimes } from "../src/options.ts";
import { executeTool, toolDefs } from "../src/tools.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { Store } from "../src/store.ts";
import { LocalCalendar } from "../src/calendar/local.ts";
import { demoConfig, MONDAY_8AM } from "./helpers.ts";

const slots = (days: { date: string; status?: string; times: string[] }[]): ToolResult => ({
  id: "t",
  name: "get_available_slots",
  output: JSON.stringify({ ok: true, days: days.map((d) => ({ status: "open", ...d })) }),
});

test("mentionedTimes reads 12h and 24h times, ignores bare numbers", () => {
  assert.deepEqual([...mentionedTimes("Monday the 23rd at 1:00 pm, 1:30 pm, 2:00 pm or 2:30 pm").times], ["13:00", "13:30", "14:00", "14:30"]);
  assert.deepEqual([...mentionedTimes("Thursday at 3 pm works").times], ["15:00"]);
  assert.deepEqual([...mentionedTimes("a las 9:30 a. m. o 12 p. m.").times], ["09:30", "12:00"]);
  assert.deepEqual([...mentionedTimes("10:00").times], ["10:00", "22:00"]);
  assert.equal(mentionedTimes("el lunes 23 a las 3").times.size, 0);
});

test("offered times become a WhatsApp list, only times the tool returned", () => {
  const cfg = demoConfig();
  const reply = "I have afternoon slots on Monday the 23rd at 1:00 pm, 1:30 pm, 2:00 pm or 2:30 pm. Would any of these work?";
  const opts = buildOptions(reply, [slots([{ date: "2026-11-23", times: ["08:00", "13:00", "13:30", "14:00", "15:00"] }, { date: "2026-11-24", times: ["13:00"] }])], cfg, "en");
  assert.equal(opts?.kind, "list");
  if (opts?.kind !== "list") return;
  assert.equal(opts.button, "See times");
  assert.deepEqual(
    opts.rows.map((r) => r.id),
    ["slot:2026-11-23T13:00", "slot:2026-11-23T13:30", "slot:2026-11-23T14:00", "slot:other"], // 2:30 pm was not free, Tuesday not mentioned
  );
  assert.equal(opts.rows[0]?.title, "Mon 23 · 1:00 pm");
  assert.equal(opts.rows[0]?.description, "Monday, November 23");
  assert.ok(opts.rows.every((r) => r.title.length <= 24));
});

test("Spanish list, single day needs no day mention", () => {
  const opts = buildOptions("Tengo 9:00 am y 10:30 am. ¿Cuál prefieres?", [slots([{ date: "2026-11-10", times: ["09:00", "10:30", "11:00"] }])], demoConfig(), "es");
  assert.equal(opts?.kind, "list");
  if (opts?.kind !== "list") return;
  assert.equal(opts.button, "Ver horarios");
  assert.match(opts.rows[0]!.title, /^Mar,? 10 · 9:00 am$/);
  assert.match(opts.rows[0]!.description ?? "", /martes, 10 de noviembre/);
  assert.equal(opts.rows.at(-1)?.title, "Otro día u hora");
});

test("no list for a single time, a booking that went through, or no slots call", () => {
  const cfg = demoConfig();
  const s = slots([{ date: "2026-11-26", times: ["15:00", "15:30"] }]);
  assert.equal(buildOptions("Thursday the 26th at 3:00 pm is available. Is your name Laura?", [s], cfg, "en"), undefined);
  const booked: ToolResult = { id: "b", name: "book_appointment", output: JSON.stringify({ ok: true, appointment: {} }) };
  assert.equal(buildOptions("Booked for 3:00 pm or 3:30 pm", [s, booked], cfg, "en"), undefined);
  assert.equal(buildOptions("We open at 8:00 am and close at 5:00 pm", [], cfg, "en"), undefined);
});

test("a pending booking gets yes / change buttons in the customer's language", () => {
  const gate: ToolResult = { id: "b", name: "book_appointment", output: JSON.stringify({ ok: false, needs_confirmation: true, summary: {} }) };
  assert.deepEqual(buildOptions("¿Confirmo?", [gate], demoConfig(), "es"), {
    kind: "buttons",
    buttons: [{ id: "confirm:yes", title: "Sí, confirmo" }, { id: "confirm:change", title: "Cambiar algo" }],
  });
  const en = buildOptions("Confirm?", [gate], demoConfig(), "en");
  assert.equal(en?.kind === "buttons" && en.buttons[0]?.title, "Yes, confirm");
});

test("detectLang keeps unknown for messages with no clue", () => {
  assert.equal(detectLang("Hi! How much is a dental cleaning?"), "en");
  assert.equal(detectLang("Hola buenas, cuánto cuesta una limpieza?"), "es");
  assert.equal(detectLang("Sí, confírmala"), "es");
  assert.equal(detectLang("3 pm"), undefined);
});

test("booking switched off: only the handoff tool, booking calls refused, prompt says so", async () => {
  const cfg = demoConfig({ bookingEnabled: false, bookingNote: "Llama al 809-555-0123 para agendar." });
  assert.deepEqual(toolDefs(cfg).map((d) => d.name), ["handoff_to_human"]);
  const r = await executeTool(
    { id: "x", name: "get_available_slots", input: { date: "2026-11-10", service_id: "consulta", days: 1 } },
    { config: cfg, store: new Store(null), calendar: new LocalCalendar(), customerId: "1", channel: "test", now: () => MONDAY_8AM },
  );
  assert.match(r.output, /turned off/);
  const p = buildSystemPrompt(cfg, MONDAY_8AM, { customerId: "1", channel: "whatsapp" });
  assert.match(p, /NO se agendan/);
  assert.match(p, /Llama al 809-555-0123 para agendar\./);
  assert.doesNotMatch(p, /get_available_slots/);
  assert.match(buildSystemPrompt(demoConfig(), MONDAY_8AM, { customerId: "1", channel: "whatsapp" }), /get_available_slots/);
});
