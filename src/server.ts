// HTTP server: WhatsApp webhook, web chat for demos, owner views. No framework.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Agent } from "./agent.ts";
import { parseIncoming, verifySignature, verifyWebhook, whatsappFromEnv, type WhatsAppClient } from "./channels/whatsapp.ts";
import { env } from "./config.ts";
import { shortPrompt } from "./options.ts";
import { relayFromEnv, type OwnerRelay } from "./relay.ts";

const MAX_BODY = 1_000_000;
const NON_TEXT_REPLY = "Por ahora solo puedo leer mensajes de texto 🙏 Escríbeme lo que necesitas.\nFor now I can only read text messages. Type what you need.";

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** One worker per customer so two quick messages never interleave their tool calls. */
class PerCustomerQueue {
  private tails = new Map<string, Promise<void>>();
  run(key: string, job: () => Promise<void>): void {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(job, job).catch(() => {});
    this.tails.set(key, next);
    void next.then(() => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
  }
}

export interface ServerOptions {
  agent: Agent;
  whatsapp?: WhatsAppClient | null;
  verifyToken?: string;
  appSecret?: string;
  adminToken?: string;
  /** Owner alerts and replies for human handoff. Without it handoffs are only flagged at /admin/handoffs. */
  relay?: OwnerRelay | null;
  log?: (msg: string) => void;
}

export function createAppServer(opts: ServerOptions) {
  const log = opts.log ?? ((m: string) => console.log(`[server] ${m}`));
  const here = dirname(fileURLToPath(import.meta.url));
  const indexHtml = readFileSync(join(here, "..", "public", "index.html"));
  const seen = new Set<string>();
  const queue = new PerCustomerQueue();

  const remember = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > 2000) {
      const first = seen.values().next().value;
      if (first) seen.delete(first);
    }
    return true;
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true, business: opts.agent.config.name, model: `${opts.agent.provider.name}/${opts.agent.provider.model}` });

      if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(indexHtml);
      }

      if (req.method === "GET" && path === "/config") {
        const c = opts.agent.config;
        return json(res, 200, { name: c.name, address: c.address, services: c.services, hours: c.hours, timezone: c.timezone });
      }

      if (req.method === "POST" && path === "/chat") {
        const body = JSON.parse((await readBody(req)).toString("utf8") || "{}") as { sessionId?: string; message?: string; reset?: boolean };
        const sessionId = String(body.sessionId ?? "").slice(0, 64) || "web-anonymous";
        if (body.reset) {
          opts.agent.store.resetConversation(`web:${sessionId}`);
          opts.agent.store.save();
          return json(res, 200, { ok: true });
        }
        const message = String(body.message ?? "").slice(0, 2000).trim();
        if (!message) return json(res, 400, { error: "message is required" });
        const r = await opts.agent.handleRich(`web:${sessionId}`, "web", message);
        return json(res, 200, r.options ? { reply: r.text, options: r.options } : { reply: r.text });
      }

      if (path === "/webhook" && req.method === "GET") {
        const challenge = verifyWebhook(url.searchParams, opts.verifyToken ?? "");
        if (challenge === null) return json(res, 403, { error: "verification failed" });
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(challenge);
      }

      if (path === "/webhook" && req.method === "POST") {
        const raw = await readBody(req);
        if (!verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined, opts.appSecret)) {
          return json(res, 401, { error: "bad signature" });
        }
        // Meta retries anything slower than a few seconds, so acknowledge first and work after.
        json(res, 200, { ok: true });
        const wa = opts.whatsapp;
        if (!wa) return;
        for (const m of parseIncoming(JSON.parse(raw.toString("utf8")))) {
          if (!remember(m.id)) continue;
          queue.run(m.from, async () => {
            try {
              await wa.markRead(m.id).catch(() => {});
              const relay = opts.relay;
              if (relay?.isOwner(m.from)) return await relay.fromOwner(m);
              if (relay && opts.agent.isPaused(m.from)) return await relay.forward(m);
              if (!m.text) {
                await wa.sendText(m.from, NON_TEXT_REPLY);
                return;
              }
              const r = await opts.agent.handleRich(m.from, "whatsapp", m.text, { name: m.name });
              await wa.sendReply(m.from, r.text, r.options, shortPrompt(r.lang));
              if (r.handoff && relay) await relay.alert(m.from, r.handoff.reason, m.text);
            } catch (err) {
              log(`whatsapp ${m.from}: ${err instanceof Error ? err.message : String(err)}`);
            }
          });
        }
        return;
      }

      if (req.method === "GET" && path.startsWith("/admin/")) {
        if (!opts.adminToken || url.searchParams.get("token") !== opts.adminToken) return json(res, 401, { error: "unauthorized" });
        if (path === "/admin/appointments") return json(res, 200, { appointments: opts.agent.store.listAppointments({ includeCancelled: true }) });
        if (path === "/admin/handoffs") {
          return json(res, 200, {
            handoffs: opts.agent.store.listHandoffs().map((c) => ({ customerId: c.customerId, channel: c.channel, name: c.name, handoff: c.handoff, updatedAt: c.updatedAt })),
          });
        }
      }

      json(res, 404, { error: "not found" });
    } catch (err) {
      log(`error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { createApp } = await import("./app.ts");
  const agent = createApp();
  const whatsapp = whatsappFromEnv();
  const port = Number(env("PORT", "3000"));
  const relay = relayFromEnv(agent, whatsapp, (m) => console.log(`[relay] ${m}`));
  createAppServer({ agent, whatsapp, relay, verifyToken: env("WHATSAPP_VERIFY_TOKEN"), appSecret: env("WHATSAPP_APP_SECRET") || undefined, adminToken: env("ADMIN_TOKEN") || undefined }).listen(port, () => {
    console.log(`[server] http://localhost:${port}  (web chat)  ·  POST /webhook  (WhatsApp${whatsapp ? "" : ": not configured"})  ·  handoff alerts: ${relay ? "on" : "off (set OWNER_WHATSAPP)"}`);
  });
}
