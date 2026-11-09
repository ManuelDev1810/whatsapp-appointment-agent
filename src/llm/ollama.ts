// Local models through Ollama's native chat API with tool calling.
// Works with any tool-capable model: qwen3, llama3.1+, mistral, gemma3 (12b+), etc.
import type { LlmProvider, LlmRequest, LlmResponse, ToolCall, Turn } from "./types.ts";

export interface OllamaOptions {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  /** Context window requested from the model. 8k is enough for a booking chat. */
  numCtx?: number;
}

interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  tool_name?: string;
}

interface OllamaChatResponse {
  message?: {
    role: string;
    content?: string;
    tool_calls?: { function: { name: string; arguments: unknown } }[];
  };
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

function parseArgs(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object") return args as Record<string, unknown>;
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args);
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      /* fall through */
    }
  }
  return {};
}

export function toOllamaMessages(system: string, turns: Turn[]): OllamaMessage[] {
  const out: OllamaMessage[] = [{ role: "system", content: system }];
  for (const t of turns) {
    if (t.role === "user") {
      out.push({ role: "user", content: t.text });
    } else if (t.role === "assistant") {
      const msg: OllamaMessage = { role: "assistant", content: t.text };
      if (t.toolCalls.length) msg.tool_calls = t.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.input } }));
      out.push(msg);
    } else {
      for (const r of t.results) out.push({ role: "tool", content: r.output, tool_name: r.name });
    }
  }
  return out;
}

export class OllamaProvider implements LlmProvider {
  readonly name = "ollama";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly numCtx: number;

  constructor(opts: OllamaOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://127.0.0.1:11434").replace(/\/$/, "");
    this.model = opts.model ?? "qwen3:14b";
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.numCtx = opts.numCtx ?? 8192;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const body = {
      model: this.model,
      messages: toOllamaMessages(req.system, req.turns),
      tools: req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      })),
      stream: false,
      think: false,
      options: { temperature: 0.2, num_ctx: this.numCtx },
    };
    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as OllamaChatResponse;
    if (data.error) throw new Error(`ollama: ${data.error}`);
    const msg = data.message ?? { role: "assistant" };
    const stamp = Date.now().toString(36);
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((c, i) => ({
      id: `call_${stamp}_${i}`,
      name: c.function.name,
      input: parseArgs(c.function.arguments),
    }));
    // Some small models leak their reasoning in <think> tags even with think:false.
    const text = (msg.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    return {
      text,
      toolCalls,
      usage: { input: data.prompt_eval_count ?? 0, output: data.eval_count ?? 0 },
    };
  }
}
