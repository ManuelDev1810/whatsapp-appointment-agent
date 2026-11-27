import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { parseIncoming, splitMessage, verifySignature, verifyWebhook, WhatsAppClient } from "../src/channels/whatsapp.ts";

const SAMPLE = {
  object: "whatsapp_business_account",
  entry: [
    {
      id: "123",
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: "18095550123", phone_number_id: "111" },
            contacts: [{ profile: { name: "Ana Pérez" }, wa_id: "18095551234" }],
            messages: [
              { from: "18095551234", id: "wamid.1", timestamp: "1762700000", type: "text", text: { body: "Hola, quiero una cita " } },
              { from: "18095551234", id: "wamid.2", timestamp: "1762700001", type: "audio", audio: { id: "a1" } },
              { from: "18095551234", id: "wamid.3", timestamp: "1762700002", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "b", title: "Sí" } } },
            ],
          },
        },
      ],
    },
  ],
};

test("webhook verification handshake", () => {
  const q = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": "secret", "hub.challenge": "42" });
  assert.equal(verifyWebhook(q, "secret"), "42");
  assert.equal(verifyWebhook(q, "other"), null);
  assert.equal(verifyWebhook(q, ""), null);
});

test("signature check uses HMAC-SHA256 of the raw body", () => {
  const body = Buffer.from(JSON.stringify(SAMPLE));
  const good = `sha256=${createHmac("sha256", "app-secret").update(body).digest("hex")}`;
  assert.equal(verifySignature(body, good, "app-secret"), true);
  assert.equal(verifySignature(body, good, "wrong"), false);
  assert.equal(verifySignature(body, undefined, "app-secret"), false);
  assert.equal(verifySignature(body, "sha256=00", "app-secret"), false);
  assert.equal(verifySignature(body, undefined, undefined), true); // dev mode
});

test("parseIncoming extracts text and button replies, keeps the profile name", () => {
  const msgs = parseIncoming(SAMPLE);
  assert.equal(msgs.length, 3);
  assert.deepEqual(msgs[0], { id: "wamid.1", from: "18095551234", name: "Ana Pérez", timestamp: 1762700000, type: "text", text: "Hola, quiero una cita" });
  assert.equal(msgs[1]?.type, "audio");
  assert.equal(msgs[1]?.text, "");
  assert.equal(msgs[2]?.text, "Sí");
  assert.deepEqual(parseIncoming({ object: "page" }), []);
  assert.deepEqual(parseIncoming(null), []);
});

test("sendText posts to the Graph API and splits long messages", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const wa = new WhatsAppClient({ token: "tok", phoneNumberId: "111", verifyToken: "v", apiVersion: "v23.0", fetchImpl });
  await wa.sendText("18095551234", "Hola Ana");
  assert.equal(calls[0]?.url, "https://graph.facebook.com/v23.0/111/messages");
  assert.deepEqual(calls[0]?.body, { messaging_product: "whatsapp", recipient_type: "individual", to: "18095551234", type: "text", text: { preview_url: false, body: "Hola Ana" } });

  const long = Array.from({ length: 300 }, (_, i) => `línea ${i} con algo de texto`).join("\n");
  const parts = splitMessage(long);
  assert.ok(parts.length >= 2);
  assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join("\n"), long);
});

test("list replies carry their description, swipe-replies carry the quoted message id", () => {
  const msgs = parseIncoming({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: { messages: [
      { from: "1", id: "w1", timestamp: "1", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "slot:2026-11-23T13:00", title: "Mon 23 · 1:00 pm", description: "Monday, November 23" } } },
      { from: "2", id: "w2", timestamp: "1", type: "text", text: { body: "Hola Ana" }, context: { from: "111", id: "wamid.alert" } },
    ] } }] }],
  });
  assert.equal(msgs[0]?.text, "Mon 23 · 1:00 pm (Monday, November 23)");
  assert.equal(msgs[0]?.replyTo, undefined);
  assert.equal(msgs[1]?.replyTo, "wamid.alert");
});

test("sendReply sends lists and buttons within WhatsApp limits, long bodies go first as text", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ messages: [{ id: `wamid.${bodies.length}` }] });
  }) as typeof fetch;
  const wa = new WhatsAppClient({ token: "tok", phoneNumberId: "111", verifyToken: "v", fetchImpl });

  const id = await wa.sendReply("1", "Pick a time", { kind: "list", button: "See times", rows: [{ id: "slot:a", title: "Mon 23 · 1:00 pm", description: "Monday, November 23" }, { id: "slot:other", title: "Another day or time" }] });
  assert.equal(id, "wamid.1");
  assert.deepEqual(bodies[0], {
    messaging_product: "whatsapp", recipient_type: "individual", to: "1", type: "interactive",
    interactive: { type: "list", body: { text: "Pick a time" }, action: { button: "See times", sections: [{ rows: [
      { id: "slot:a", title: "Mon 23 · 1:00 pm", description: "Monday, November 23" },
      { id: "slot:other", title: "Another day or time" },
    ] }] } },
  });

  await wa.sendReply("1", "x".repeat(1500), { kind: "buttons", buttons: [{ id: "confirm:yes", title: "Yes, confirm and book it now" }] }, "Pick one 👇");
  assert.equal(bodies[1]?.["type"], "text");
  const btn = bodies[2] as { interactive: { type: string; body: { text: string }; action: { buttons: { reply: { title: string } }[] } } };
  assert.equal(btn.interactive.type, "button");
  assert.equal(btn.interactive.body.text, "Pick one 👇");
  assert.equal(btn.interactive.action.buttons[0]?.reply.title.length, 20);

  await wa.sendReply("1", "plain");
  assert.equal(bodies[3]?.["type"], "text");
});
