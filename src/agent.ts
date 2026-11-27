// The conversation loop: user message -> model -> tools -> model ... -> reply.
import type { CalendarSync } from "./calendar/types.ts";
import type { LlmProvider, ToolResult, Turn } from "./llm/types.ts";
import { buildOptions, type Lang } from "./options.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { Store } from "./store.ts";
import { stamp } from "./time.ts";
import { executeTool, toolDefs } from "./tools.ts";
import type { BusinessConfig, ReplyOptions } from "./types.ts";

export interface AgentDeps {
  config: BusinessConfig;
  store: Store;
  calendar: CalendarSync;
  provider: LlmProvider;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Max model round-trips per customer message. */
  maxIterations?: number;
}

export interface HandleOptions {
  /** Display name from the channel (WhatsApp profile name). */
  name?: string;
}

export interface AgentReply {
  text: string;
  /** Tappable choices for channels that support them. */
  options?: ReplyOptions;
  /** Set when this message made the assistant pass the chat to staff. */
  handoff?: { reason: string };
  lang: Lang;
}

const FALLBACK_ES = "Disculpa, tuve un problema técnico. Un miembro del equipo te escribirá por aquí en horario de oficina.";
const FALLBACK_EN = "Sorry, I ran into a technical problem. A team member will reply here during office hours.";

/** "en", "es", or undefined when the text gives no clue ("ok", "3 pm", a tapped option). */
export function detectLang(text: string): Lang | undefined {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\s]/gu, " ")} `;
  const en = [" the ", " i ", " want ", " can ", " book ", " appointment ", " hello ", " hi ", " please ", " thanks ", " yes ", " how ", " is ", " do ", " you ", " what ", " confirm "];
  const es = [" el ", " la ", " quiero ", " cita ", " hola ", " por ", " gracias ", " para ", " una ", " puedo ", " sí ", " si ", " cuánto ", " cuanto ", " tienen ", " confirmo ", " buenas "];
  const score = (words: string[]) => words.reduce((n, w) => n + (t.includes(w) ? 1 : 0), 0);
  const a = score(en);
  const b = score(es);
  return a > b ? "en" : b > a ? "es" : undefined;
}

/** Chat channels show markdown literally, so strip the bits small models still emit. */
export function plainText(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .trim();
}

export class Agent {
  readonly config: BusinessConfig;
  readonly store: Store;
  readonly calendar: CalendarSync;
  readonly provider: LlmProvider;
  readonly now: () => Date;
  readonly log: (msg: string) => void;
  readonly maxIterations: number;

  constructor(deps: AgentDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.calendar = deps.calendar;
    this.provider = deps.provider;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
    this.maxIterations = deps.maxIterations ?? 6;
  }

  async handle(customerId: string, channel: string, text: string, opts: HandleOptions = {}): Promise<string> {
    return (await this.handleRich(customerId, channel, text, opts)).text;
  }

  /** True while staff is handling this customer (after a handoff, until handed back or the pause runs out). */
  isPaused(customerId: string): boolean {
    const h = this.store.findConversation(customerId)?.handoff;
    if (!h || h.resolvedAt) return false;
    return this.now().getTime() < Date.parse(h.at) + this.config.handoffPauseHours * 3_600_000;
  }

  /** Staff takes over a chat (also used when staff writes to a customer whose pause had ended). */
  pause(customerId: string, channel: string, reason: string): void {
    const convo = this.store.getConversation(customerId, channel);
    convo.handoff = { reason, at: this.now().toISOString() };
    this.store.save();
  }

  /** Staff hands the chat back to the assistant. */
  resume(customerId: string): void {
    const h = this.store.findConversation(customerId)?.handoff;
    if (h && !h.resolvedAt) h.resolvedAt = this.now().toISOString();
    this.store.save();
  }

  /** Records what was said while paused, so the model knows it on the next turn. */
  addStaffNote(customerId: string, channel: string, line: string): void {
    const convo = this.store.getConversation(customerId, channel);
    convo.staffNotes = [...(convo.staffNotes ?? []), line].slice(-20);
    convo.updatedAt = this.now().toISOString();
    this.store.save();
  }

  async handleRich(customerId: string, channel: string, text: string, opts: HandleOptions = {}): Promise<AgentReply> {
    const convo = this.store.getConversation(customerId, channel);
    if (opts.name && !convo.name) convo.name = opts.name;
    convo.lang = detectLang(text) ?? convo.lang;
    const lang: Lang = convo.lang ?? (this.config.locale?.startsWith("en") ? "en" : "es");
    const handoffBefore = convo.handoff?.at;
    convo.turn = (convo.turn ?? 0) + 1;
    const at = this.now().toISOString();
    let notes = "";
    if (convo.staffNotes?.length) {
      notes = `(Mientras estabas en pausa, el equipo atendió este chat / Staff handled this chat while you were paused:\n${convo.staffNotes.join("\n")})\n`;
      convo.staffNotes = undefined;
    }
    const userText = `${notes}[${stamp(this.now(), this.config.timezone)}] ${text.trim()}`;
    convo.turns.push({ role: "user", text: userText, at });

    const system = buildSystemPrompt(this.config, this.now(), { customerId, channel, customerName: convo.name });
    const tools = toolDefs(this.config);
    const ctx = { config: this.config, store: this.store, calendar: this.calendar, customerId, channel, now: this.now, log: this.log, turn: convo.turn };
    const fallback = lang === "en" ? FALLBACK_EN : FALLBACK_ES;
    const results: ToolResult[] = [];

    let reply = "";
    try {
      for (let i = 0; i < this.maxIterations; i++) {
        const res = await this.provider.complete({ system, turns: convo.turns, tools });
        const turn: Turn = {
          role: "assistant",
          text: res.text,
          toolCalls: res.toolCalls,
          raw: res.raw,
          provider: this.provider.name,
          at: this.now().toISOString(),
        };
        convo.turns.push(turn);
        if (res.usage) this.log(`${this.provider.name}/${this.provider.model} in=${res.usage.input} out=${res.usage.output} tools=${res.toolCalls.map((c) => c.name).join(",") || "-"}`);
        if (res.refused) {
          reply = fallback;
          convo.handoff = { reason: "model declined to answer", at: turn.at };
          break;
        }
        if (res.toolCalls.length === 0) {
          reply = res.text;
          break;
        }
        const batch = await Promise.all(res.toolCalls.map((c) => executeTool(c, ctx)));
        results.push(...batch);
        convo.turns.push({ role: "tool", results: batch, at: this.now().toISOString() });
        if (i === this.maxIterations - 1) reply = res.text;
      }
    } catch (err) {
      this.log(`provider error: ${err instanceof Error ? err.message : String(err)}`);
      convo.handoff = { reason: `technical error: ${err instanceof Error ? err.message : String(err)}`, at: this.now().toISOString() };
      const last = convo.turns[convo.turns.length - 1];
      // Keep user/assistant alternation valid for the next request.
      if (last && last.role !== "assistant") convo.turns.push({ role: "assistant", text: fallback, toolCalls: [], at: this.now().toISOString() });
      reply = fallback;
    }

    if (!reply) reply = fallback;
    reply = plainText(reply);
    convo.updatedAt = this.now().toISOString();
    this.store.trimConversation(convo);
    this.store.save();
    const out: AgentReply = { text: reply, lang };
    const options = reply === fallback ? undefined : buildOptions(reply, results, this.config, lang);
    if (options) out.options = options;
    if (convo.handoff && convo.handoff.at !== handoffBefore) out.handoff = { reason: convo.handoff.reason };
    return out;
  }
}
