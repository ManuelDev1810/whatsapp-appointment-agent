import type { Appointment, Interval } from "../types.ts";

/**
 * Mirrors appointments into an external calendar and reports busy time from it.
 * The local store stays the source of truth for codes and customer ownership.
 */
export interface CalendarSync {
  readonly name: string;
  /** Busy intervals from the external calendar between two instants (ISO UTC). */
  listBusy(from: Date, to: Date): Promise<Interval[]>;
  /** Create the mirrored event; returns its external id. */
  create(appt: Appointment, summary: string, description: string): Promise<string | undefined>;
  update(appt: Appointment, summary: string, description: string): Promise<void>;
  remove(appt: Appointment): Promise<void>;
}
