import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";
import { ClaudeProvider } from "../src/llm/claude.ts";
import { OllamaProvider, toOllamaMessages } from "../src/llm/ollama.ts";
import type { ToolDef, Turn } from "../src/llm/types.ts";

interface Captured {
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

/** Tiny fake API: replies from a queue and records what it received. */
async function fakeApi(replies: unknown[]): Promise<{ url: string; captured: Captured[]; server: Server }> {
  const captured: Captured[] = [];
  const queue = [...replies];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      captured.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown> });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(queue.shift() ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, captured, server };
}

const tools: ToolDef[] = [
  { name: "ping", description: "ping", input_schema: { type: "object", properties: { x: { type: "string" } }, required: ["x"], additionalProperties: false } },
];
const turns: Turn[] = [
  { role: "user", text: "[2026-11-09 08:00] hola", at: "" },
  { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "ping", input: { x: "1" } }], at: "" },
  { role: "tool", results: [{ id: "c1", name: "ping", output: '{"ok":true}' }], at: "" },
];

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

test("ollama: maps turns to its chat format and parses tool calls", async () => {
  const api = await fakeApi([
    { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "ping", arguments: { x: "2" } } }] }, prompt_eval_count: 10, eval_count: 5 },
    { message: { role: "assistant", content: "<think>hmm</think>¡Listo!" } },
  ]);
  servers.push(api.server);
  const p = new OllamaProvider({ baseUrl: api.url, model: "qwen3:14b" });

  const r1 = await p.complete({ system: "sys", turns, tools });
  assert.equal(r1.toolCalls.length, 1);
  assert.equal(r1.toolCalls[0]?.name, "ping");
  assert.deepEqual(r1.toolCalls[0]?.input, { x: "2" });
  assert.deepEqual(r1.usage, { input: 10, output: 5 });

  const body = api.captured[0]!.body;
  assert.equal(body["model"], "qwen3:14b");
  assert.equal(body["stream"], false);
  const msgs = body["messages"] as { role: string; content: string; tool_name?: string; tool_calls?: unknown[] }[];
  assert.deepEqual(
    msgs.map((m) => m.role),
    ["system", "user", "assistant", "tool"],
  );
  assert.equal(msgs[3]?.tool_name, "ping");
  assert.equal((body["tools"] as { type: string; function: { name: string } }[])[0]?.function.name, "ping");

  const r2 = await p.complete({ system: "sys", turns, tools });
  assert.equal(r2.text, "¡Listo!");
  assert.equal(r2.toolCalls.length, 0);
});

test("ollama: message mapping is pure and keeps order", () => {
  const msgs = toOllamaMessages("sys", turns);
  assert.equal(msgs.length, 4);
  assert.equal(msgs[2]?.tool_calls?.length, 1);
});

test("claude: sends strict tools, cached system, fallbacks and binding controls; parses tool_use", async () => {
  const api = await fakeApi([
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "Un momento" },
        { type: "tool_use", id: "toolu_1", name: "ping", input: { x: "3" } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20 },
    },
    {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Listo" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 5 },
    },
  ]);
  servers.push(api.server);
  const p = new ClaudeProvider({ apiKey: "test-key", baseURL: api.url, model: "claude-opus-5-5", effort: "low" });

  const r1 = await p.complete({ system: "sys", turns, tools });
  assert.equal(r1.text, "Un momento");
  assert.deepEqual(r1.toolCalls, [{ id: "toolu_1", name: "ping", input: { x: "3" } }]);
  assert.ok(Array.isArray(r1.raw) && r1.raw.length === 3);
  assert.deepEqual(r1.usage, { input: 100, output: 20 });

  const req = api.captured[0]!;
  const betas = String(req.headers["anthropic-beta"] ?? "");
  assert.match(betas, /server-side-fallback-2026-07-01/);
  assert.match(betas, /thinking-binding-controls-2026-08-01/);
  const body = req.body;
  assert.equal(body["fallbacks"], "default");
  assert.deepEqual(body["thinking"], { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  assert.deepEqual(body["output_config"], { effort: "low" });
  assert.equal((body["tools"] as { strict: boolean }[])[0]?.strict, true);
  assert.deepEqual((body["system"] as { cache_control: unknown }[])[0]?.cache_control, { type: "ephemeral" });
  const msgs = body["messages"] as { role: string; content: { type: string; tool_use_id?: string }[] }[];
  assert.deepEqual(
    msgs.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.equal(msgs[2]?.content[0]?.type, "tool_result");
  assert.equal(msgs[2]?.content[0]?.tool_use_id, "c1");

  // A previous Claude turn is replayed verbatim (thinking block included)
  const withRaw: Turn[] = [...turns, { role: "assistant", text: r1.text, toolCalls: r1.toolCalls, raw: r1.raw, provider: "claude", at: "" }, { role: "tool", results: [{ id: "toolu_1", name: "ping", output: "{}" }], at: "" }];
  const r2 = await p.complete({ system: "sys", turns: withRaw, tools });
  assert.equal(r2.text, "Listo");
  const replay = api.captured[1]!.body["messages"] as { role: string; content: { type: string }[] }[];
  assert.equal(replay[3]?.content[0]?.type, "thinking");
});
