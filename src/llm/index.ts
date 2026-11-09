import { env } from "../config.ts";
import { ClaudeProvider } from "./claude.ts";
import { OllamaProvider } from "./ollama.ts";
import type { LlmProvider } from "./types.ts";

export type { LlmProvider, LlmRequest, LlmResponse, ToolCall, ToolDef, ToolResult, Turn } from "./types.ts";
export { ClaudeProvider, OllamaProvider };

export function providerFromEnv(): LlmProvider {
  const chosen = env("LLM_PROVIDER", env("ANTHROPIC_API_KEY") ? "claude" : "ollama").toLowerCase();
  if (chosen === "claude") {
    const effort = env("CLAUDE_EFFORT", "low");
    return new ClaudeProvider({
      model: env("CLAUDE_MODEL", "claude-opus-5-5"),
      effort: effort === "medium" || effort === "high" ? effort : "low",
    });
  }
  if (chosen === "ollama") {
    return new OllamaProvider({ baseUrl: env("OLLAMA_URL", "http://127.0.0.1:11434"), model: env("OLLAMA_MODEL", "qwen3:14b") });
  }
  throw new Error(`LLM_PROVIDER must be "claude" or "ollama", got "${chosen}"`);
}
