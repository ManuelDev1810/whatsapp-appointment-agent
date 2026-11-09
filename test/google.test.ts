import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { GoogleCalendar } from "../src/calendar/google.ts";
import type { Appointment } from "../src/types.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const calls: { url: string; method: string; body?: string; auth?: string }[] = [];
const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  calls.push({ url: u, method: init?.method ?? "GET", body: init?.body ? String(init.body) : undefined, auth: headers["authorization"] });
  if (u.endsWith("/token")) return Response.json({ access_token: "at-1", expires_in: 3600 });
  if (u.endsWith("/freeBusy")) return Response.json({ calendars: { "cal@group.calendar.google.com": { busy: [{ start: "2026-11-09T14:00:00Z", end: "2026-11-09T15:00:00Z" }] } } });
  if (u.includes("/events") && (init?.method ?? "GET") === "POST") return Response.json({ id: "evt_1" });
  return new Response(null, { status: 204 });
}) as typeof fetch;

const cal = new GoogleCalendar({
  calendarId: "cal@group.calendar.google.com",
  clientEmail: "bot@project.iam.gserviceaccount.com",
  privateKey: pem.replace(/\n/g, "\\n"), // as it comes from a .env file
  timezone: "America/Santo_Domingo",
  tokenUrl: "http://fake/token",
  apiBase: "http://fake/calendar/v3",
  fetchImpl,
});

const appt: Appointment = {
  code: "ABC-123",
  customerId: "18095551234",
  customerName: "Ana",
  serviceId: "consulta",
  start: "2026-11-10T14:00:00.000Z",
  end: "2026-11-10T14:30:00.000Z",
  status: "confirmed",
  channel: "whatsapp",
  createdAt: "",
  updatedAt: "",
};

test("service-account assertion is a valid RS256 JWT", () => {
  const jwt = cal.assertion(1_700_000_000_000);
  const [h, c, s] = jwt.split(".");
  assert.ok(h && c && s);
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(c, "base64url").toString()) as Record<string, unknown>;
  assert.equal(claims["iss"], "bot@project.iam.gserviceaccount.com");
  assert.equal(claims["aud"], "http://fake/token");
  assert.equal(claims["exp"], 1_700_000_000 + 3600);
  assert.equal(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s, "base64url")), true);
});

test("token is fetched once, then events are created, updated, removed; busy is parsed", async () => {
  assert.equal(await cal.create(appt, "Consulta - Ana", "Código: ABC-123"), "evt_1");
  appt.externalId = "evt_1";
  await cal.update(appt, "Consulta - Ana", "moved");
  await cal.remove(appt);
  const busy = await cal.listBusy(new Date("2026-11-09T00:00:00Z"), new Date("2026-11-10T00:00:00Z"));
  assert.deepEqual(busy, [{ start: "2026-11-09T14:00:00Z", end: "2026-11-09T15:00:00Z" }]);

  assert.equal(calls.filter((c) => c.url.endsWith("/token")).length, 1);
  const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/events"));
  assert.ok(create);
  assert.equal(create.auth, "Bearer at-1");
  const ev = JSON.parse(create.body!) as { summary: string; start: { dateTime: string; timeZone: string }; extendedProperties: { private: { code: string } } };
  assert.equal(ev.summary, "Consulta - Ana");
  assert.equal(ev.start.dateTime, "2026-11-10T14:00:00.000Z");
  assert.equal(ev.extendedProperties.private.code, "ABC-123");
  assert.ok(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/events/evt_1")));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/events/evt_1")));
});
