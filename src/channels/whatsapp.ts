// WhatsApp Cloud API (Meta). Webhook verification, signature check, payload parsing, sending.
import { createHmac, timingSafeEqual } from "node:crypto";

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
          interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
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
                ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "")
                : "";
        out.push({ id: m.id, from: m.from, name: names.get(m.from) || undefined, timestamp: Number(m.timestamp ?? 0), type, text: text.trim() });
      }
    }
  }
  return out;
}

export class WhatsAppClient {
  private readonly cfg: WhatsAppConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;

  constructor(cfg: WhatsAppConfig) {
    this.cfg = cfg;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.base = `${cfg.graphBase ?? "https://graph.facebook.com"}/${cfg.apiVersion ?? "v23.0"}/${cfg.phoneNumberId}`;
  }

  private async post(body: Record<string, unknown>): Promise<void> {
    const res = await this.fetchImpl(`${this.base}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.cfg.token}`, "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
    });
    if (!res.ok) throw new Error(`whatsapp send ${res.status}: ${await res.text()}`);
  }

  /** WhatsApp caps a text message at 4096 chars; longer replies are split on paragraph breaks. */
  async sendText(to: string, text: string): Promise<void> {
    for (const chunk of splitMessage(text)) {
      await this.post({ recipient_type: "individual", to, type: "text", text: { preview_url: false, body: chunk } });
    }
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
