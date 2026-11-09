import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, test } from "node:test";
import { Agent } from "../src/agent.ts";
import { LocalCalendar } from "../src/calendar/local.ts";
import { WhatsAppClient } from "../src/channels/whatsapp.ts";
import { createAppServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { demoConfig, MONDAY_8AM, ScriptedProvider, text } from "./helpers.ts";

const sent: { to: string; body: string }[] = [];
const waFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  const b = JSON.parse(String(init?.body)) as { to?: string; text?: { body: string }; status?: string };
  if (b.text) sent.push({ to: b.to ?? "", body: b.text.body });
  return new Response("{}", { status: 200 });
}) as typeof fetch;

const provider = new ScriptedProvider([text("Hola desde la web"), text("Hola desde WhatsApp")]);
const store = new Store(null);
const agent = new Agent({ config: demoConfig(), store, calendar: new LocalCalendar(), provider, now: () => MONDAY_8AM });
const whatsapp = new WhatsAppClient({ token: "t", phoneNumberId: "111", verifyToken: "v", fetchImpl: waFetch });
const server = createAppServer({ agent, whatsapp, verifyToken: "v", appSecret: "s3cret", adminToken: "admin", log: () => {} });
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
after(() => server.close());

test("health and web chat", async () => {
  const h = (await (await fetch(`${base}/health`)).json()) as { ok: boolean; model: string };
  assert.equal(h.ok, true);
  assert.equal(h.model, "scripted/test");

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<title>Chat demo<\/title>/);

  const r = await fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "abc", message: "hola" }) });
  assert.deepEqual(await r.json(), { reply: "Hola desde la web" });
  assert.equal(store.getConversation("web:abc", "web").turns.length, 2);

  const empty = await fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "abc", message: " " }) });
  assert.equal(empty.status, 400);
});

test("webhook: verification, signature, async reply through WhatsApp", async () => {
  const ok = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=v&hub.challenge=777`);
  assert.equal(await ok.text(), "777");
  const bad = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=777`);
  assert.equal(bad.status, 403);

  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: { contacts: [{ wa_id: "18095551234", profile: { name: "Ana" } }], messages: [{ id: "wamid.9", from: "18095551234", timestamp: "1", type: "text", text: { body: "hola" } }] } }] }],
  });
  const unsigned = await fetch(`${base}/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
  assert.equal(unsigned.status, 401);

  const sig = `sha256=${createHmac("sha256", "s3cret").update(payload).digest("hex")}`;
  const signed = await fetch(`${base}/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body: payload });
  assert.equal(signed.status, 200);
  // duplicate delivery is ignored
  await fetch(`${base}/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body: payload });

  for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, [{ to: "18095551234", body: "Hola desde WhatsApp" }]);
  assert.equal(store.getConversation("18095551234", "whatsapp").name, "Ana");
});

test("admin endpoints need the token", async () => {
  assert.equal((await fetch(`${base}/admin/appointments`)).status, 401);
  const r = (await (await fetch(`${base}/admin/appointments?token=admin`)).json()) as { appointments: unknown[] };
  assert.deepEqual(r.appointments, []);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});
