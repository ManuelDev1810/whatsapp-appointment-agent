// Claude through the official SDK. Production brain: better judgement in edge cases,
// bilingual nuance, and reliable tool use. See README for cost per conversation.
import Anthropic from "@anthropic-ai/sdk";
import type { LlmProvider, LlmRequest, LlmResponse, ToolCall, Turn } from "./types.ts";

export interface ClaudeOptions {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
}

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;

export function toAnthropicMessages(turns: Turn[], providerName: string): MessageParam[] {
  const out: MessageParam[] = [];
  for (const t of turns) {
    if (t.role === "user") {
      out.push({ role: "user", content: [{ type: "text", text: t.text }] });
    } else if (t.role === "assistant") {
      if (t.raw && t.provider === providerName && Array.isArray(t.raw) && t.raw.length > 0) {
        out.push({ role: "assistant", content: t.raw as ContentBlockParam[] });
        continue;
      }
      const content: ContentBlockParam[] = [];
      if (t.text) content.push({ type: "text", text: t.text });
      for (const c of t.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
      if (content.length === 0) content.push({ type: "text", text: "…" });
      out.push({ role: "assistant", content });
    } else {
      out.push({
        role: "user",
        content: t.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.id,
          content: r.output,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
    }
  }
  return mergeAdjacent(out);
}

/** The API rejects two consecutive messages with the same role; merge them defensively. */
function mergeAdjacent(msgs: MessageParam[]): MessageParam[] {
  const out: MessageParam[] = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role && Array.isArray(prev.content) && Array.isArray(m.content)) {
      prev.content = [...prev.content, ...m.content];
    } else {
      out.push({ ...m });
    }
  }
  return out;
}

export class ClaudeProvider implements LlmProvider {
  readonly name = "claude";
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: "low" | "medium" | "high";
  private readonly maxTokens: number;

  constructor(opts: ClaudeOptions = {}) {
    this.client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL });
    this.model = opts.model ?? "claude-opus-5-5";
    this.effort = opts.effort ?? "low";
    this.maxTokens = opts.maxTokens ?? 4096;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const params = {
      model: this.model,
      max_tokens: this.maxTokens,
      system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }],
      tools: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.input_schema as Anthropic.Beta.BetaTool.InputSchema,
        strict: true,
      })),
      messages: toAnthropicMessages(req.turns, this.name),
      // Safety-classifier declines are re-run on a fallback model inside the same call.
      betas: ["server-side-fallback-2026-07-01", "thinking-binding-controls-2026-08-01"],
      fallbacks: "default",
      // Thinking is always on for this model family; `drop_block` keeps old turns valid when
      // the business config (and so the system prompt) changes between messages.
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      output_config: { effort: this.effort },
    } as unknown as Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

    const res = await this.client.beta.messages.create(params);
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    const toolCalls: ToolCall[] = res.content
      .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
      .map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
    return {
      text,
      toolCalls,
      raw: res.content,
      refused: res.stop_reason === "refusal",
      usage: { input: res.usage.input_tokens, output: res.usage.output_tokens },
    };
  }
}
