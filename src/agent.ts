// The conversation loop: user message -> model -> tools -> model ... -> reply.
import type { CalendarSync } from "./calendar/types.ts";
import type { LlmProvider, Turn } from "./llm/types.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { Store } from "./store.ts";
import { stamp } from "./time.ts";
import { executeTool, toolDefs } from "./tools.ts";
import type { BusinessConfig } from "./types.ts";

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

const FALLBACK_ES = "Disculpa, tuve un problema técnico. Un miembro del equipo te escribirá por aquí en horario de oficina.";
const FALLBACK_EN = "Sorry, I ran into a technical problem. A team member will reply here during office hours.";

function looksEnglish(text: string): boolean {
  const t = ` ${text.toLowerCase()} `;
  const en = [" the ", " i ", " want ", " can ", " book ", " appointment ", " hello ", " hi ", " please ", " thanks "];
  const es = [" el ", " la ", " quiero ", " cita ", " hola ", " por ", " gracias ", " para ", " una ", " puedo "];
  const score = (words: string[]) => words.reduce((n, w) => n + (t.includes(w) ? 1 : 0), 0);
  return score(en) > score(es);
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
    const convo = this.store.getConversation(customerId, channel);
    if (opts.name && !convo.name) convo.name = opts.name;
    convo.turn = (convo.turn ?? 0) + 1;
    const at = this.now().toISOString();
    const userText = `[${stamp(this.now(), this.config.timezone)}] ${text.trim()}`;
    convo.turns.push({ role: "user", text: userText, at });

    const system = buildSystemPrompt(this.config, this.now(), { customerId, channel, customerName: convo.name });
    const tools = toolDefs(this.config);
    const ctx = { config: this.config, store: this.store, calendar: this.calendar, customerId, channel, now: this.now, log: this.log, turn: convo.turn };
    const fallback = looksEnglish(text) ? FALLBACK_EN : FALLBACK_ES;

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
        const results = await Promise.all(res.toolCalls.map((c) => executeTool(c, ctx)));
        convo.turns.push({ role: "tool", results, at: this.now().toISOString() });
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
    return reply;
  }
}
