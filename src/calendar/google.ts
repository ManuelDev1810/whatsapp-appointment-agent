// Google Calendar through a service account. No SDK: a signed JWT exchanged for an
// access token, then the REST API. Share the calendar with the service-account
// email ("Make changes to events") for this to work.
import { createSign } from "node:crypto";
import type { Appointment, Interval } from "../types.ts";
import type { CalendarSync } from "./types.ts";

export interface GoogleCalendarOptions {
  calendarId: string;
  clientEmail: string;
  privateKey: string;
  timezone: string;
  /** Overridable for tests */
  tokenUrl?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

interface TokenCache {
  token: string;
  expiresAt: number;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export class GoogleCalendar implements CalendarSync {
  readonly name = "google";
  private readonly opts: Required<Omit<GoogleCalendarOptions, "fetchImpl">> & { fetchImpl: typeof fetch };
  private cache: TokenCache | null = null;

  constructor(opts: GoogleCalendarOptions) {
    this.opts = {
      ...opts,
      privateKey: opts.privateKey.replace(/\\n/g, "\n"),
      tokenUrl: opts.tokenUrl ?? "https://oauth2.googleapis.com/token",
      apiBase: opts.apiBase ?? "https://www.googleapis.com/calendar/v3",
      fetchImpl: opts.fetchImpl ?? fetch,
    };
  }

  /** Builds and signs the service-account assertion (RS256). */
  assertion(now = Date.now()): string {
    const iat = Math.floor(now / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({
        iss: this.opts.clientEmail,
        scope: "https://www.googleapis.com/auth/calendar",
        aud: this.opts.tokenUrl,
        iat,
        exp: iat + 3600,
      }),
    );
    const data = `${header}.${claims}`;
    const sig = createSign("RSA-SHA256").update(data).sign(this.opts.privateKey);
    return `${data}.${b64url(sig)}`;
  }

  private async token(): Promise<string> {
    if (this.cache && this.cache.expiresAt > Date.now() + 60_000) return this.cache.token;
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: this.assertion(),
    });
    const res = await this.opts.fetchImpl(this.opts.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) throw new Error(`google token ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.cache = { token: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return this.cache.token;
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.token();
    const res = await this.opts.fetchImpl(`${this.opts.apiBase}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    });
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      throw new Error(`google calendar ${res.status}: ${await res.text()}`);
    }
    return res;
  }

  async listBusy(from: Date, to: Date): Promise<Interval[]> {
    const res = await this.api("/freeBusy", {
      method: "POST",
      body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: this.opts.calendarId }] }),
    });
    const json = (await res.json()) as { calendars?: Record<string, { busy?: Interval[] }> };
    return json.calendars?.[this.opts.calendarId]?.busy ?? [];
  }

  private event(appt: Appointment, summary: string, description: string) {
    return {
      summary,
      description,
      start: { dateTime: appt.start, timeZone: this.opts.timezone },
      end: { dateTime: appt.end, timeZone: this.opts.timezone },
      extendedProperties: { private: { code: appt.code, customerId: appt.customerId } },
    };
  }

  async create(appt: Appointment, summary: string, description: string): Promise<string | undefined> {
    const res = await this.api(`/calendars/${encodeURIComponent(this.opts.calendarId)}/events`, {
      method: "POST",
      body: JSON.stringify(this.event(appt, summary, description)),
    });
    const json = (await res.json()) as { id?: string };
    return json.id;
  }

  async update(appt: Appointment, summary: string, description: string): Promise<void> {
    if (!appt.externalId) {
      appt.externalId = await this.create(appt, summary, description);
      return;
    }
    await this.api(`/calendars/${encodeURIComponent(this.opts.calendarId)}/events/${encodeURIComponent(appt.externalId)}`, {
      method: "PATCH",
      body: JSON.stringify(this.event(appt, summary, description)),
    });
  }

  async remove(appt: Appointment): Promise<void> {
    if (!appt.externalId) return;
    await this.api(`/calendars/${encodeURIComponent(this.opts.calendarId)}/events/${encodeURIComponent(appt.externalId)}`, {
      method: "DELETE",
    });
  }
}
