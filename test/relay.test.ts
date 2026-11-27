import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Agent } from "../src/agent.ts";
import { LocalCalendar } from "../src/calendar/local.ts";
import { WhatsAppClient } from "../src/channels/whatsapp.ts";
import { OwnerRelay } from "../src/relay.ts";
import { createAppServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { call, demoConfig, MONDAY_8AM, ScriptedProvider, text } from "./helpers.ts";

const OWNER = "18095550001";
const CUSTOMER = "18095551234";

type Sent = { id: string; to: string; type: string; body: string; raw: Record<string, unknown> };
const sent: Sent[] = [];
let n = 0;
const waFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  const b = JSON.parse(String(init?.body)) as Record<string, unknown> & { to?: string; type?: string; text?: { body: string }; interactive?: { body: { text: string } } };
  if (!b.to) return new Response("{}", { status: 200 }); // mark-as-read
  const id = `wamid.out${++n}`;
  sent.push({ id, to: b.to, type: b.type ?? "", body: b.text?.body ?? b.interactive?.body.text ?? "", raw: b });
  return Response.json({ messages: [{ id }] });
}) as typeof fetch;

let now = MONDAY_8AM;
const provider = new ScriptedProvider([
  call("h1", "handoff_to_human", { reason: "quiere hablar con la doctora" }),
  text("Claro, un miembro del equipo te escribirá por aquí."),
  text("¡Perfecto! ¿Algo más en que te ayude?"),
]);
const store = new Store(null);
const agent = new Agent({ config: demoConfig(), store, calendar: new LocalCalendar(), provider, now: () => now });
const whatsapp = new WhatsAppClient({ token: "t", phoneNumberId: "111", verifyToken: "v", fetchImpl: waFetch });
const relay = new OwnerRelay({ agent, whatsapp, ownerPhone: OWNER });
const server = createAppServer({ agent, whatsapp, relay, verifyToken: "v", log: () => {} });
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
after(() => server.close());

let inId = 0;
async function incoming(from: string, body: string, context?: string, name = "Ana"): Promise<void> {
  const before = sent.length;
  const msg: Record<string, unknown> = { id: `wamid.in${++inId}`, from, timestamp: "1", type: "text", text: { body } };
  if (context) msg["context"] = { id: context };
  const payload = { object: "whatsapp_business_account", entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name } }], messages: [msg] } }] }] };
  await fetch(`${base}/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  for (let i = 0; i < 100 && sent.length === before; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
}

test("handoff: owner alerted, assistant pauses, owner replies through the business number, 'listo' hands back", async () => {
  await incoming(CUSTOMER, "Quiero hablar con la doctora por favor");
  const [toCustomer, alert] = sent;
  assert.equal(toCustomer?.to, CUSTOMER);
  assert.match(toCustomer?.body ?? "", /un miembro del equipo/);
  assert.equal(alert?.to, OWNER);
  assert.match(alert?.body ?? "", /Ana \(\+18095551234\) necesita una persona/);
  assert.match(alert?.body ?? "", /quiere hablar con la doctora/);
  assert.equal(agent.isPaused(CUSTOMER), true);

  // Customer writes again: goes to the owner, not to the model (its script has no reply for this).
  await incoming(CUSTOMER, "¿Hola? ¿Siguen ahí?");
  assert.equal(sent.at(-1)?.to, OWNER);
  assert.equal(sent.at(-1)?.body, "💬 Ana (+18095551234): ¿Hola? ¿Siguen ahí?");
  assert.equal(provider.requests.length, 2);

  // Owner swipes "reply" on the alert.
  await incoming(OWNER, "Hola Ana, soy la Dra. Gómez. Te llamo en 10 minutos.", alert?.id, "Dra");
  assert.deepEqual([sent.at(-1)?.to, sent.at(-1)?.body], [CUSTOMER, "Hola Ana, soy la Dra. Gómez. Te llamo en 10 minutos."]);

  // Owner hands the chat back.
  await incoming(OWNER, "Listo", alert?.id, "Dra");
  assert.equal(sent.at(-1)?.to, OWNER);
  assert.match(sent.at(-1)?.body ?? "", /El asistente volvió a atender a Ana/);
  assert.equal(agent.isPaused(CUSTOMER), false);

  // Next customer message reaches the model, with what happened meanwhile.
  await incoming(CUSTOMER, "Gracias, ya hablé con ella");
  assert.equal(sent.at(-1)?.to, CUSTOMER);
  const lastUser = provider.requests.at(-1)!.turns.filter((t) => t.role === "user").at(-1);
  assert.ok(lastUser?.role === "user");
  assert.match(lastUser.text, /Cliente \/ Customer: ¿Hola\? ¿Siguen ahí\?/);
  assert.match(lastUser.text, /Equipo \/ Staff: Hola Ana, soy la Dra\. Gómez/);
  assert.match(lastUser.text, /\] Gracias, ya hablé con ella$/);
});

test("owner message with no target gets instructions; #last4 works; pause expires on its own", async () => {
  agent.pause(CUSTOMER, "whatsapp", "test");
  await incoming(OWNER, "hola");
  assert.match(sent.at(-1)?.body ?? "", /No sé a qué cliente va.*\n.*Esperando: Ana \(\+18095551234\) #1234/s);

  await incoming(OWNER, "#1234 Ya te confirmé por teléfono", undefined, "Dra");
  assert.deepEqual([sent.at(-1)?.to, sent.at(-1)?.body], [CUSTOMER, "Ya te confirmé por teléfono"]);

  now = new Date(MONDAY_8AM.getTime() + 13 * 3_600_000);
  assert.equal(agent.isPaused(CUSTOMER), false);
  now = MONDAY_8AM;
});

test("alert falls back to the approved template when plain text is refused", async () => {
  const calls: Record<string, unknown>[] = [];
  const failingText = (async (_u: string | URL | Request, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push(b);
    if (b["type"] === "text") return new Response('{"error":{"code":131047}}', { status: 400 });
    return Response.json({ messages: [{ id: "wamid.tpl" }] });
  }) as typeof fetch;
  const wa = new WhatsAppClient({ token: "t", phoneNumberId: "111", verifyToken: "v", fetchImpl: failingText });
  const s = new Store(null);
  const a = new Agent({ config: demoConfig(), store: s, calendar: new LocalCalendar(), provider: new ScriptedProvider([]), now: () => MONDAY_8AM });
  const r = new OwnerRelay({ agent: a, whatsapp: wa, ownerPhone: OWNER, template: { name: "handoff_alert", lang: "es" } });
  await r.alert(CUSTOMER, "urgencia", "me duele mucho");
  const tpl = calls.at(-1) as { type: string; template: { name: string; components: { parameters: { text: string }[] }[] } };
  assert.equal(tpl.type, "template");
  assert.equal(tpl.template.name, "handoff_alert");
  assert.deepEqual(tpl.template.components[0]?.parameters.map((p) => p.text), ["+18095551234", "urgencia"]);
  assert.equal(s.relayTarget("wamid.tpl"), CUSTOMER);
});
