import { env } from "../config.ts";
import { GoogleCalendar } from "./google.ts";
import { LocalCalendar } from "./local.ts";
import type { CalendarSync } from "./types.ts";

export type { CalendarSync } from "./types.ts";
export { GoogleCalendar, LocalCalendar };

export function calendarFromEnv(timezone: string): CalendarSync {
  const provider = env("CALENDAR_PROVIDER", "local").toLowerCase();
  if (provider === "google") {
    const calendarId = env("GOOGLE_CALENDAR_ID");
    const clientEmail = env("GOOGLE_SERVICE_ACCOUNT_EMAIL");
    const privateKey = env("GOOGLE_PRIVATE_KEY");
    if (!calendarId || !clientEmail || !privateKey) {
      throw new Error("CALENDAR_PROVIDER=google needs GOOGLE_CALENDAR_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY");
    }
    return new GoogleCalendar({ calendarId, clientEmail, privateKey, timezone });
  }
  return new LocalCalendar();
}
