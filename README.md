# whatsapp-appointment-agent

A WhatsApp receptionist for clinics, salons, barbershops, law offices and anyone who lives by a calendar. It answers questions in Spanish or English, checks **real** availability and books, reschedules or cancels appointments. Customers get a confirmation code; the owner gets the event in Google Calendar.

Runs on **Claude** (production) or on a **local model through Ollama** (free, nothing leaves your machine). Same code, one environment variable.

![demo](demo/chat.png)

## What it does

- **Answers the questions a receptionist gets all day**: prices, hours, insurance, parking, what to bring. All from one JSON file you edit, so it never invents a price.
- **Books only real slots.** Availability is computed from your opening hours, service durations, lead time and what is already in the calendar. The model never guesses a time.
- **Books, reschedules, cancels** with a confirmation code tied to the customer's phone number. Nobody can cancel someone else's appointment.
- **Hands off to a human** when the customer asks for one, is upset, or asks something outside the script. The conversation is flagged for the owner.
- **Bilingual** by default: replies in the customer's language, Dominican Spanish flavor out of the box.
- **Safe to run**: webhook signature verification, per-customer message queue, duplicate delivery protection, model failure fallback with handoff.

## Quick start (local model, free)

```bash
git clone https://github.com/ManuelDev1810/whatsapp-appointment-agent
cd whatsapp-appointment-agent
npm install
cp .env.example .env

# Install Ollama (https://ollama.com), then pull a tool-capable model
ollama pull qwen3:14b          # ~9 GB, needs ~12 GB RAM. qwen3:8b works on smaller machines.

npm run chat                   # terminal chat
npm run dev                    # web chat at http://localhost:3000
```

Switch to Claude for production: set `ANTHROPIC_API_KEY` (and optionally `LLM_PROVIDER=claude`). A full booking conversation costs about US$0.10 on Claude Opus 5.5 and under a cent on Claude Haiku 5.5 (`CLAUDE_MODEL=claude-haiku-5-5`).

## Configure your business

Everything the assistant knows lives in [`config/business.json`](config/business.json):

```json
{
  "name": "Clínica Dental Sonrisa",
  "timezone": "America/Santo_Domingo",
  "hours": { "mon": [["08:00","12:00"],["13:00","17:00"]], "sat": [["08:00","12:00"]], "sun": [] },
  "services": [ { "id": "limpieza", "name": "Limpieza dental", "nameEn": "Dental cleaning", "durationMin": 45, "price": "RD$2,500" } ],
  "faq": [ { "q": "¿Aceptan seguro?", "a": "Sí: ARS Humano, Senasa..." } ],
  "policies": [ "Cancelaciones con 24 horas de anticipación." ],
  "slotStepMin": 30, "minLeadMinutes": 60, "maxDaysAhead": 45
}
```

Change the file, restart, done. No prompt engineering required.

## Connect WhatsApp

1. In [Meta for Developers](https://developers.facebook.com) create an app, add the **WhatsApp** product. You get a test number and a temporary token immediately.
2. Fill `.env`: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` (App settings → Basic), and choose any `WHATSAPP_VERIFY_TOKEN`.
3. Expose the server (`npm run dev`) with a public URL, for example `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`.
4. In the app's WhatsApp → Configuration, set the webhook to `https://your-url/webhook`, paste your verify token, subscribe to the `messages` field.
5. Send "hola" from a phone registered as a test recipient. Go live by adding a real number and a permanent system-user token.

## Connect Google Calendar

1. Google Cloud → create a service account, download its JSON key, enable the **Google Calendar API**.
2. Share the calendar with the service account email (permission: *Make changes to events*).
3. `.env`: `CALENDAR_PROVIDER=google`, `GOOGLE_CALENDAR_ID` (from the calendar's settings), `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY` (the `private_key` field, `\n` escapes kept).

Busy events in that calendar (vacations, walk-ins, lunch with a friend) block slots automatically. Each booking becomes an event with the customer's name, phone and code.

## Architecture

```
WhatsApp Cloud API ─┐                      ┌─ get_available_slots ─┐
web chat (demo) ────┼─► Agent loop ─► LLM ─┼─ book / reschedule   ─┼─► Store (JSON)  ─► Google Calendar
terminal ───────────┘    (src/agent.ts)    ├─ cancel / list        ┘
                                           └─ handoff_to_human
LLM = ClaudeProvider (official SDK)  |  OllamaProvider (local)
```

- `src/agent.ts` runs the conversation loop: user message → model → tools → model, up to 6 round-trips, with a fallback reply and handoff flag if anything fails.
- `src/tools.ts` defines the six tools as plain JSON Schema (strict, every field required) and executes them against the store and calendar.
- `src/availability.ts` and `src/time.ts` do the calendar math with `Intl` only, so any IANA time zone works.
- `src/llm/claude.ts` uses prompt caching for the system prompt, strict tool schemas, server-side refusal fallbacks and thinking-block binding controls so a config change mid-conversation never breaks the chat.
- `src/llm/ollama.ts` talks to Ollama's native chat API with tools; thinking is off for speed.
- `src/channels/whatsapp.ts` handles the Meta webhook handshake, HMAC signature, payload parsing and sending (long replies are split).
- `src/store.ts` is a JSON file with atomic writes. Fine for one business; swap for Postgres when you run many.

Zero runtime dependencies besides the Anthropic SDK. Node 24 runs the TypeScript directly.

## Owner views

- `GET /admin/appointments?token=ADMIN_TOKEN` – every appointment, including cancelled.
- `GET /admin/handoffs?token=ADMIN_TOKEN` – conversations waiting for a human, with the reason.
- `GET /health`

## Tests

```bash
npm test
```

Nine test files (34 tests) cover time-zone math (including DST), slot generation, conflicts, ownership rules, the agent loop with a scripted model, both LLM providers against fake HTTP servers, the WhatsApp webhook (handshake, signature, dedupe, async reply), the HTTP server and the Google Calendar client (JWT signing verified with the public key). No network access needed.

## Deploy

```bash
docker build -t appointment-agent .
docker run -p 3000:3000 -v $PWD/data:/data --env-file .env appointment-agent
```

Works as-is on Fly.io, Railway, Render or a US$5 VPS. For Ollama in production, point `OLLAMA_URL` at a GPU box or keep Claude for the live number and Ollama for development.

## Not included (yet)

Voice notes and images (replied with a polite "text only"), payments and deposits, reminders before the appointment, multiple staff members with separate calendars. All of these are a few hours each on top of this base.

## Need this for your business?

I build and deploy assistants like this one, connected to your WhatsApp number, calendar and CRM, in English or Spanish.
**Manuel Guerrero** · [Upwork](https://www.upwork.com/freelancers/~010fe827ccfbcb5d9a) · [GitHub](https://github.com/ManuelDev1810)

MIT License.
