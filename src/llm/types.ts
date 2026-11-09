// Provider-neutral conversation format. Each provider maps it to its own wire shape.

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  output: string;
  isError?: boolean;
}

export type Turn =
  | { role: "user"; text: string; at: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      at: string;
      /** Provider-specific response content, replayed verbatim when the same provider continues the chat. */
      raw?: unknown;
      provider?: string;
    }
  | { role: "tool"; results: ToolResult[]; at: string };

export interface LlmRequest {
  system: string;
  turns: Turn[];
  tools: ToolDef[];
}

export interface LlmResponse {
  text: string;
  toolCalls: ToolCall[];
  raw?: unknown;
  usage?: { input: number; output: number };
  /** Set when the model declined to answer (safety) instead of producing text. */
  refused?: boolean;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}
