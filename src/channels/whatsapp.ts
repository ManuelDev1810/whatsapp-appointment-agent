// WhatsApp Cloud API (Meta). Webhook verification, signature check, payload parsing, sending.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ReplyOptions } from "../types.ts";

export interface WhatsAppConfig {
  token: string;
  phoneNumberId: string;
  verifyToken: string;
  appSecret?: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  graphBase?: string;
}

export interface IncomingMessage {
  id: string;
  from: string;
  name?: string;
  timestamp: number;
  type: string;
  text: string;
  /** Id of the message this one answers (the user swiped "reply" on it). */
  replyTo?: string;
}

/** GET /webhook handshake. Returns the challenge to echo back, or null to reject. */
export function verifyWebhook(query: URLSearchParams, verifyToken: string): string | null {
  const mode = query.get("hub.mode");
  const token = query.get("hub.verify_token");
  const challenge = query.get("hub.challenge");
  if (mode === "subscribe" && token && verifyToken && token === verifyToken && challenge !== null) return challenge;
  return null;
}

/** X-Hub-Signature-256 check. With no app secret configured the check is skipped (dev only). */
export function verifySignature(rawBody: Buffer, header: string | undefined, appSecret: string | undefined): boolean {
  if (!appSecret) return true;
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const given = header.slice("sha256=".length);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

interface WebhookPayload {
  object?: string;
  entry?: {
    changes?: {
      field?: string;
      value?: {
        contacts?: { wa_id?: string; profile?: { name?: string } }[];
        messages?: {
          id?: string;
          from?: string;
          timestamp?: string;
          type?: string;
          text?: { body?: string };
          button?: { text?: string };
          interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string; description?: string } };
          context?: { id?: string };
        }[];
      };
    }[];
  }[];
}

/** Extracts customer messages (text, button and list replies). Other types come back with empty text. */
export function parseIncoming(payload: unknown): IncomingMessage[] {
  const out: IncomingMessage[] = [];
  const p = payload as WebhookPayload;
  if (!p || p.object !== "whatsapp_business_account") return out;
  for (const entry of p.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value?.messages) continue;
      const names = new Map((value.contacts ?? []).map((c) => [c.wa_id ?? "", c.profile?.name ?? ""]));
      for (const m of value.messages) {
        if (!m.id || !m.from) continue;
        const type = m.type ?? "unknown";
        const text =
          type === "text"
            ? (m.text?.body ?? "")
            : type === "button"
              ? (m.button?.text ?? "")
              : type === "interactive"
                ? interactiveText(m.interactive)
                : "";
        const msg: IncomingMessage = { id: m.id, from: m.from, name: names.get(m.from) || undefined, timestamp: Number(m.timestamp ?? 0), type, text: text.trim() };
        if (m.context?.id) msg.replyTo = m.context.id;
        out.push(msg);
      }
    }
  }
  return out;
}

/** A tapped list row arrives as its title; the description carries the full date, so pass both to the model. */
function interactiveText(i: { button_reply?: { title?: string }; list_reply?: { title?: string; description?: string } } | undefined): string {
  if (i?.button_reply?.title) return i.button_reply.title;
  const row = i?.list_reply;
  if (!row?.title) return "";
  return row.description ? `${row.title} (${row.description})` : row.title;
}

const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const BODY_MAX = 1024;

export class WhatsAppClient {
  private readonly cfg: WhatsAppConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;

  constructor(cfg: WhatsAppConfig) {
    this.cfg = cfg;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.base = `${cfg.graphBase ?? "https://graph.facebook.com"}/${cfg.apiVersion ?? "v23.0"}/${cfg.phoneNumberId}`;
  }

  /** Returns the id of the sent message ("" when the API did not return one). */
  private async post(body: Record<string, unknown>): Promise<string> {
    const res = await this.fetchImpl(`${this.base}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.cfg.token}`, "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
    });
    if (!res.ok) throw new Error(`whatsapp send ${res.status}: ${await res.text()}`);
    const json = (await res.json().catch(() => ({}))) as { messages?: { id?: string }[] };
    return json.messages?.[0]?.id ?? "";
  }

  /** WhatsApp caps a text message at 4096 chars; longer replies are split on paragraph breaks. Returns the last message id. */
  async sendText(to: string, text: string): Promise<string> {
    let id = "";
    for (const chunk of splitMessage(text)) {
      id = await this.post({ recipient_type: "individual", to, type: "text", text: { preview_url: false, body: chunk } });
    }
    return id;
  }

  /**
   * Text plus tappable choices: up to 3 reply buttons or a list of up to 10 rows.
   * WhatsApp limits: body 1024, button title 20, row title 24, row description 72.
   * A body that is too long goes out as plain text first, with a short prompt on the choices.
   */
  async sendReply(to: string, text: string, options?: ReplyOptions, shortPrompt = "👇"): Promise<string> {
    if (!options) return this.sendText(to, text);
    let body = text.trim();
    if (body.length > BODY_MAX) {
      await this.sendText(to, body);
      body = shortPrompt;
    }
    const action =
      options.kind === "buttons"
        ? { buttons: options.buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: cut(b.id, 256), title: cut(b.title, 20) } })) }
        : {
            button: cut(options.button, 20),
            sections: [
              {
                rows: options.rows.slice(0, 10).map((r) => ({
                  id: cut(r.id, 200),
                  title: cut(r.title, 24),
                  ...(r.description ? { description: cut(r.description, 72) } : {}),
                })),
              },
            ],
          };
    return this.post({
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: { type: options.kind === "buttons" ? "button" : "list", body: { text: body }, action },
    });
  }

  /** Approved template message: the only kind WhatsApp delivers outside the 24-hour customer service window. */
  async sendTemplate(to: string, name: string, lang: string, params: string[]): Promise<string> {
    return this.post({
      recipient_type: "individual",
      to,
      type: "template",
      template: {
        name,
        language: { code: lang },
        components: params.length ? [{ type: "body", parameters: params.map((p) => ({ type: "text", text: cut(p, 1000) })) }] : [],
      },
    });
  }

  async markRead(messageId: string): Promise<void> {
    await this.post({ status: "read", message_id: messageId });
  }
}

export function splitMessage(text: string, max = 4000): string[] {
  const t = text.trim();
  if (t.length <= max) return [t];
  const parts: string[] = [];
  let rest = t;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function whatsappFromEnv(): WhatsAppClient | null {
  const token = process.env["WHATSAPP_TOKEN"];
  const phoneNumberId = process.env["WHATSAPP_PHONE_NUMBER_ID"];
  const verifyToken = process.env["WHATSAPP_VERIFY_TOKEN"];
  if (!token || !phoneNumberId || !verifyToken) return null;
  return new WhatsAppClient({
    token,
    phoneNumberId,
    verifyToken,
    appSecret: process.env["WHATSAPP_APP_SECRET"] || undefined,
    apiVersion: process.env["WHATSAPP_API_VERSION"] || "v23.0",
  });
}
