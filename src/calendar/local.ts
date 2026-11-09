import type { Appointment, Interval } from "../types.ts";
import type { CalendarSync } from "./types.ts";

/** No external calendar: the JSON store alone holds the appointments. */
export class LocalCalendar implements CalendarSync {
  readonly name = "local";
  async listBusy(_from: Date, _to: Date): Promise<Interval[]> {
    return [];
  }
  async create(_appt: Appointment): Promise<string | undefined> {
    return undefined;
  }
  async update(_appt: Appointment): Promise<void> {}
  async remove(_appt: Appointment): Promise<void> {}
}
