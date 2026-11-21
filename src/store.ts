// Tiny JSON database: appointments + conversations. Atomic writes, no dependencies.
// Good for one business with hundreds of appointments a month; swap for Postgres beyond that.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import type { Appointment, Interval } from "./types.ts";
import type { Turn } from "./llm/types.ts";
import { overlaps } from "./availability.ts";

export interface Conversation {
  customerId: string;
  channel: string;
  name?: string;
  turns: Turn[];
  handoff?: { reason: string; at: string };
  /** Number of customer messages handled so far. */
  turn?: number;
  /** A booking/cancel/reschedule the model asked for and the customer has not confirmed yet. */
  proposal?: { key: string; turn: number };
  updatedAt: string;
}

interface Db {
  appointments: Appointment[];
  conversations: Record<string, Conversation>;
}

const MAX_TURNS = 40;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export class Store {
  readonly path: string | null;
  private db: Db;

  /** `path` null = in-memory (tests). */
  constructor(path: string | null) {
    this.path = path;
    this.db = { appointments: [], conversations: {} };
    if (path && existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Db>;
      this.db = { appointments: raw.appointments ?? [], conversations: raw.conversations ?? {} };
    }
  }

  save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.db, null, 2));
    renameSync(tmp, this.path);
  }

  // ---- conversations ----

  getConversation(customerId: string, channel: string): Conversation {
    let c = this.db.conversations[customerId];
    if (!c) {
      c = { customerId, channel, turns: [], updatedAt: new Date().toISOString() };
      this.db.conversations[customerId] = c;
    }
    return c;
  }

  /** Drop the oldest turns, always cutting at a user turn so tool calls stay paired with their results. */
  trimConversation(c: Conversation, maxTurns = MAX_TURNS): void {
    if (c.turns.length <= maxTurns) return;
    let cut = c.turns.length - maxTurns;
    while (cut < c.turns.length && c.turns[cut]?.role !== "user") cut++;
    c.turns = c.turns.slice(cut);
  }

  resetConversation(customerId: string): void {
    delete this.db.conversations[customerId];
  }

  listHandoffs(): Conversation[] {
    return Object.values(this.db.conversations).filter((c) => c.handoff);
  }

  // ---- appointments ----

  newCode(): string {
    for (;;) {
      const bytes = randomBytes(6);
      let code = "";
      for (let i = 0; i < 6; i++) code += CODE_ALPHABET[(bytes[i] ?? 0) % CODE_ALPHABET.length];
      const pretty = `${code.slice(0, 3)}-${code.slice(3)}`;
      if (!this.findByCode(pretty)) return pretty;
    }
  }

  findByCode(code: string): Appointment | undefined {
    const norm = code.trim().toUpperCase();
    return this.db.appointments.find((a) => a.code === norm);
  }

  addAppointment(a: Appointment): void {
    this.db.appointments.push(a);
  }

  listAppointments(opts: { customerId?: string; from?: Date; includeCancelled?: boolean } = {}): Appointment[] {
    return this.db.appointments
      .filter((a) => (opts.customerId ? a.customerId === opts.customerId : true))
      .filter((a) => (opts.includeCancelled ? true : a.status === "confirmed"))
      .filter((a) => (opts.from ? Date.parse(a.end) >= opts.from.getTime() : true))
      .sort((a, b) => a.start.localeCompare(b.start));
  }

  /** Confirmed appointments overlapping [from, to]. */
  busyIntervals(from: Date, to: Date): Interval[] {
    const f = from.getTime();
    const t = to.getTime();
    return this.db.appointments
      .filter((a) => a.status === "confirmed" && overlaps(Date.parse(a.start), Date.parse(a.end), f, t))
      .map((a) => ({ start: a.start, end: a.end }));
  }

  hasConflict(start: Date, end: Date, ignoreCode?: string): boolean {
    const s = start.getTime();
    const e = end.getTime();
    return this.db.appointments.some(
      (a) => a.status === "confirmed" && a.code !== ignoreCode && overlaps(s, e, Date.parse(a.start), Date.parse(a.end)),
    );
  }
}
