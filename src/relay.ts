// Human handoff over WhatsApp. When the assistant hands a chat to staff it alerts the owner's own
// WhatsApp and goes quiet with that customer. The owner answers by swiping "reply" on the alert
// (or "#1234 text" with the last digits of the customer's number); the message reaches the
// customer from the business number. "listo"/"done" gives the chat back to the assistant.
import type { Agent } from "./agent.ts";
import type { IncomingMessage, WhatsAppClient } from "./channels/whatsapp.ts";
import { env } from "./config.ts";

export interface OwnerRelayOptions {
  agent: Agent;
  whatsapp: WhatsAppClient;
  /** Owner's personal WhatsApp number, digits only with country code (e.g. 18095550123). */
  ownerPhone: string;
  /**
   * Approved template used when a plain message can't be delivered (the owner hasn't written to the
   * business number in 24 h). Body with two variables: {{1}} customer, {{2}} reason.
   */
  template?: { name: string; lang: string };
  log?: (msg: string) => void;
}

const DONE = new Set(["listo", "done", "fin", "bot", "resuelto", "terminado", "ok bot"]);

const T = {
  es: {
    alert: (who: string, reason: string, last: string) =>
      `🔔 ${who} necesita una persona.\nMotivo: ${reason}\nÚltimo mensaje: "${last}"\n\nEl asistente está en pausa con este cliente. Desliza este mensaje para responder: tu respuesta le llega al cliente. Cuando termines, responde "listo" y el asistente vuelve a atender.`,
    forward: (who: string, text: string) => `💬 ${who}: ${text}`,
    media: (type: string) => `[envió un ${type}; pídele que lo escriba o míralo en la app]`,
    back: (who: string) => `✅ El asistente volvió a atender a ${who}.`,
    help: (waiting: string) =>
      `No sé a qué cliente va tu mensaje. Desliza para responder a la alerta del cliente, o escribe #1234 seguido del mensaje (últimos 4 dígitos de su número).${waiting ? `\nEsperando: ${waiting}` : "\nNo hay clientes esperando."}`,
    failed: "No pude entregar tu mensaje al cliente. Puede que hayan pasado más de 24 horas desde su último mensaje.",
  },
  en: {
    alert: (who: string, reason: string, last: string) =>
      `🔔 ${who} needs a person.\nReason: ${reason}\nLast message: "${last}"\n\nThe assistant is paused for this customer. Swipe to reply to this message: your answer goes to the customer. When you're done, reply "done" and the assistant takes over again.`,
    forward: (who: string, text: string) => `💬 ${who}: ${text}`,
    media: (type: string) => `[sent a ${type}; ask them to type it or check the app]`,
    back: (who: string) => `✅ The assistant is answering ${who} again.`,
    help: (waiting: string) =>
      `I don't know which customer this is for. Swipe to reply to the customer's alert, or type #1234 and the message (last 4 digits of their number).${waiting ? `\nWaiting: ${waiting}` : "\nNo customers are waiting."}`,
    failed: "I couldn't deliver your message. More than 24 hours may have passed since the customer's last message.",
  },
};

export class OwnerRelay {
  private readonly o: OwnerRelayOptions;
  private readonly t: (typeof T)["es"];
  private readonly log: (msg: string) => void;

  constructor(o: OwnerRelayOptions) {
    this.o = o;
    this.t = o.agent.config.locale?.startsWith("en") ? T.en : T.es;
    this.log = o.log ?? (() => {});
  }

  isOwner(from: string): boolean {
    return from === this.o.ownerPhone;
  }

  private who(customerId: string): string {
    const name = this.o.agent.store.findConversation(customerId)?.name;
    return name ? `${name} (+${customerId})` : `+${customerId}`;
  }

  /** Sends to the owner and remembers which customer the message is about, so a swipe-reply finds them. */
  private async toOwner(customerId: string, text: string, templateParams?: string[]): Promise<void> {
    const { whatsapp, ownerPhone, template, agent } = this.o;
    let id = "";
    try {
      id = await whatsapp.sendText(ownerPhone, text);
    } catch (err) {
      if (!template || !templateParams) throw err;
      this.log(`owner text failed, using template ${template.name}: ${err instanceof Error ? err.message : String(err)}`);
      id = await whatsapp.sendTemplate(ownerPhone, template.name, template.lang, templateParams);
    }
    if (id) {
      agent.store.rememberRelay(id, customerId);
      agent.store.save();
    }
  }

  /** The assistant just handed this customer to staff. */
  async alert(customerId: string, reason: string, lastText: string): Promise<void> {
    const who = this.who(customerId);
    await this.toOwner(customerId, this.t.alert(who, reason, lastText || "-"), [who, reason]);
  }

  /** A customer wrote while paused: pass it to the owner instead of the assistant. */
  async forward(m: IncomingMessage): Promise<void> {
    const text = m.text || this.t.media(m.type);
    this.o.agent.addStaffNote(m.from, "whatsapp", `Cliente / Customer: ${text}`);
    await this.toOwner(m.from, this.t.forward(this.who(m.from), text));
  }

  /** A message from the owner: relay it to a customer, hand a chat back, or explain how. */
  async fromOwner(m: IncomingMessage): Promise<void> {
    const { agent, whatsapp, ownerPhone } = this.o;
    let target = m.replyTo ? agent.store.relayTarget(m.replyTo) : undefined;
    let text = m.text;
    if (!target) {
      const tagged = /^#(\d{4,15})\s+([\s\S]+)$/.exec(text);
      if (tagged) {
        const matches = this.waiting().filter((id) => id.endsWith(tagged[1]!));
        if (matches.length === 1) {
          target = matches[0];
          text = tagged[2]!.trim();
        }
      }
    }
    if (!target || !text) {
      const list = this.waiting().map((id) => `${this.who(id)} #${id.slice(-4)}`).join(", ");
      await whatsapp.sendText(ownerPhone, this.t.help(list));
      return;
    }
    if (DONE.has(text.toLowerCase().replace(/[.!]/g, "").trim())) {
      agent.resume(target);
      await whatsapp.sendText(ownerPhone, this.t.back(this.who(target)));
      this.log(`handoff resolved for ${target}`);
      return;
    }
    if (!agent.isPaused(target)) agent.pause(target, "whatsapp", "staff replied");
    try {
      await whatsapp.sendText(target, text);
    } catch (err) {
      this.log(`relay to ${target} failed: ${err instanceof Error ? err.message : String(err)}`);
      await whatsapp.sendText(ownerPhone, this.t.failed);
      return;
    }
    agent.addStaffNote(target, "whatsapp", `Equipo / Staff: ${text}`);
  }

  /** Customers currently handled by staff. */
  waiting(): string[] {
    return this.o.agent.store
      .listHandoffs()
      .map((c) => c.customerId)
      .filter((id) => this.o.agent.isPaused(id));
  }
}

export function relayFromEnv(agent: Agent, whatsapp: WhatsAppClient | null, log?: (msg: string) => void): OwnerRelay | null {
  const ownerPhone = env("OWNER_WHATSAPP").replace(/\D/g, "");
  if (!whatsapp || !ownerPhone) return null;
  const name = env("OWNER_ALERT_TEMPLATE");
  const opts: OwnerRelayOptions = { agent, whatsapp, ownerPhone };
  if (name) opts.template = { name, lang: env("OWNER_ALERT_TEMPLATE_LANG", "es") };
  if (log) opts.log = log;
  return new OwnerRelay(opts);
}
