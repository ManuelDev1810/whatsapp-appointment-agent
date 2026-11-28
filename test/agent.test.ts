import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, plainText } from "../src/agent.ts";
import { LocalCalendar } from "../src/calendar/local.ts";
import { Store } from "../src/store.ts";
import { call, demoConfig, FailingProvider, MONDAY_8AM, ScriptedProvider, text } from "./helpers.ts";

function agentWith(provider: ScriptedProvider | FailingProvider) {
  const store = new Store(null);
  const agent = new Agent({ config: demoConfig(), store, calendar: new LocalCalendar(), provider, now: () => MONDAY_8AM });
  return { agent, store };
}

test("plain answer: system prompt carries the business, user text carries the time stamp", async () => {
  const provider = new ScriptedProvider([text("¡Hola! ¿En qué te ayudo?")]);
  const { agent, store } = agentWith(provider);
  const reply = await agent.handle("18095551234", "whatsapp", "hola", { name: "Ana" });
  assert.equal(reply, "¡Hola! ¿En qué te ayudo?");
  const req = provider.requests[0]!;
  assert.match(req.system, /Clínica Test/);
  assert.match(req.system, /hoy es .*2026-11-09/i);
  assert.match(req.system, /"Ana"/);
  assert.match(req.system, /martes, 10 de noviembre de 2026 = 2026-11-10 \(mañana \/ tomorrow\)/);
  assert.match(req.system, /2026-11-15.*cerrado/);
  assert.equal(req.tools.length, 6);
  const first = req.turns[0]!;
  assert.equal(first.role, "user");
  assert.equal(first.role === "user" && first.text, "[2026-11-09 08:00] hola");
  assert.equal(store.getConversation("18095551234", "whatsapp").turns.length, 2);
});

test("tool loop: availability then booking, results fed back, appointment stored", async () => {
  const provider = new ScriptedProvider([
    call("c1", "get_available_slots", { date: "2026-11-10", service_id: "consulta", days: 1 }, "Déjame ver…"),
    text("Tengo 9:00, 10:00, 13:00 y 15:00. ¿Cuál prefieres?"),
    call("c2", "book_appointment", { service_id: "consulta", date: "2026-11-10", time: "10:00", customer_name: "Ana Pérez", notes: "" }),
    text("Resumen: consulta, martes 10 de noviembre a las 10:00 am, a nombre de Ana Pérez. ¿Confirmo?"),
    call("c3", "book_appointment", { service_id: "consulta", date: "2026-11-10", time: "10:00", customer_name: "Ana Pérez", notes: "" }),
    text("Listo, martes 10 a las 10:00 am."),
  ]);
  const { agent, store } = agentWith(provider);
  const r1 = await agent.handle("18095551234", "whatsapp", "quiero una consulta mañana");
  assert.match(r1, /9:00/);
  // second request carried the tool result back to the model
  const second = provider.requests[1]!;
  const toolTurn = second.turns.find((t) => t.role === "tool");
  assert.ok(toolTurn && toolTurn.role === "tool");
  const out = JSON.parse(toolTurn.results[0]!.output) as { ok: boolean; days: { times: string[] }[] };
  assert.equal(out.ok, true);
  assert.deepEqual(out.days[0]!.times, ["08:00", "09:30", "11:00", "13:30", "15:00", "16:30"], "a few times spread over the day, not all 16");

  const r2 = await agent.handle("18095551234", "whatsapp", "a las 10 por favor, soy Ana Pérez");
  assert.match(r2, /Confirmo/);
  assert.equal(store.listAppointments({ customerId: "18095551234" }).length, 0, "nothing booked before the customer confirms");
  const gateReq = provider.requests[3]!;
  const gateTurn = gateReq.turns[gateReq.turns.length - 1]!;
  assert.ok(gateTurn.role === "tool");
  assert.equal((JSON.parse(gateTurn.results[0]!.output) as { needs_confirmation: boolean }).needs_confirmation, true);

  const r3 = await agent.handle("18095551234", "whatsapp", "sí");
  assert.match(r3, /Listo/);
  const appts = store.listAppointments({ customerId: "18095551234" });
  assert.equal(appts.length, 1);
  assert.equal(appts[0]!.start, "2026-11-10T14:00:00.000Z");
  assert.equal(appts[0]!.channel, "whatsapp");
});

test("provider failure: graceful fallback, handoff flagged, history stays well-formed", async () => {
  const { agent, store } = agentWith(new FailingProvider());
  const es = await agent.handle("1", "web", "hola, quiero una cita");
  assert.match(es, /problema técnico/);
  const en = await agent.handle("2", "web", "hi, I want to book an appointment please");
  assert.match(en, /technical problem/);
  const c = store.getConversation("1", "web");
  assert.ok(c.handoff);
  assert.deepEqual(
    c.turns.map((t) => t.role),
    ["user", "assistant"],
  );
});

test("model refusal is treated like a failure, not sent to the customer", async () => {
  const provider = new ScriptedProvider([{ text: "", toolCalls: [], refused: true }]);
  const { agent, store } = agentWith(provider);
  const reply = await agent.handle("1", "web", "hola");
  assert.match(reply, /problema técnico/);
  assert.equal(store.getConversation("1", "web").handoff?.reason, "model declined to answer");
});

test("runaway tool loops stop at maxIterations", async () => {
  const loop = Array.from({ length: 10 }, (_, i) => call(`c${i}`, "list_my_appointments", {}, "un momento"));
  const provider = new ScriptedProvider(loop);
  const store = new Store(null);
  const agent = new Agent({ config: demoConfig(), store, calendar: new LocalCalendar(), provider, now: () => MONDAY_8AM, maxIterations: 3 });
  const reply = await agent.handle("1", "web", "mis citas");
  assert.equal(provider.requests.length, 3);
  assert.equal(reply, "un momento");
});

test("plainText strips markdown that chat channels would show literally", () => {
  assert.equal(plainText("Código: **ABC-123**\n## Nota\n- uno\n* dos"), "Código: ABC-123\nNota\n• uno\n• dos");
});
