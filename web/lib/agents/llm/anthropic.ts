import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { TOOL_LIST, inputJsonSchema } from "../tools";
import { kickoff, LlmUnavailable, toolResultText, type Brain, type BrainTurn } from "./brain";
import type { RunState, ToolOutcome } from "../types";

/** $ per million tokens (input, output, cache write 5 min, cache read). Unknown models → cost null. */
const PRICES: Record<string, { in: number; out: number; cw: number; cr: number }> = {
  "claude-sonnet-5-5": { in: 2, out: 10, cw: 2.5, cr: 0.1 },
  "claude-opus-5-5": { in: 4, out: 20, cw: 5, cr: 0.2 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cw: 0.125, cr: 0.01 },
};
import { DEFAULT_ANTHROPIC_MODEL } from "../config";
export { DEFAULT_ANTHROPIC_MODEL };

let client: Anthropic | null = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) throw new LlmUnavailable("NoKey", "ANTHROPIC_API_KEY is not set.");
  // 20 s per attempt, 1 retry (the SDK retries 408/409/429/5xx and connection errors only)
  client ??= new Anthropic({ timeout: 20_000, maxRetries: 1 });
  return client;
}

const TOOLS: Anthropic.Beta.BetaTool[] = TOOL_LIST.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: inputJsonSchema(t) as Anthropic.Beta.BetaTool["input_schema"],
  strict: true,
}));

export function anthropicBrain(model = process.env.LLM_MODEL || DEFAULT_ANTHROPIC_MODEL): Brain {
  return {
    kind: "anthropic",
    model,
    async turn(run: RunState, system: string): Promise<BrainTurn> {
      const c = getClient();
      if (run.native.length === 0) run.native.push({ role: "user", content: kickoff(run) } satisfies Anthropic.Beta.BetaMessageParam);
      let res: Anthropic.Beta.BetaMessage;
      try {
        res = await c.beta.messages.create({
          model,
          max_tokens: 4096,
          // the system prompt is frozen per version, so it caches across turns and runs
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          tools: TOOLS,
          messages: run.native as Anthropic.Beta.BetaMessageParam[],
          output_config: { effort: "medium" },
          // server-side refusal fallback: on a policy decline the API re-runs the turn on a fallback model
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        });
      } catch (e) {
        if (e instanceof Anthropic.APIConnectionTimeoutError) throw new LlmUnavailable("Timeout", "The model didn't answer within 20 s (after 1 retry).");
        if (e instanceof Anthropic.RateLimitError) throw new LlmUnavailable("RateLimited", "The model provider is rate-limiting us.");
        if (e instanceof Anthropic.AuthenticationError) throw new LlmUnavailable("NoKey", "The model provider rejected the API key.");
        if (e instanceof Anthropic.APIError) {
          // the API's own message is safe to show (no secrets) and tells the operator what to fix, e.g. "credit balance is too low"
          const apiMsg = (e as { error?: { error?: { message?: string } } }).error?.error?.message;
          throw new LlmUnavailable("ApiError", `Model API error ${e.status}${apiMsg ? `: ${apiMsg.slice(0, 140)}` : "."}`);
        }
        throw new LlmUnavailable("ApiError", "Couldn't reach the model provider.");
      }
      const p = PRICES[model];
      const u = res.usage;
      const usage = {
        calls: 1,
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
        costUsd: p ? (u.input_tokens * p.in + u.output_tokens * p.out + (u.cache_creation_input_tokens ?? 0) * p.cw + (u.cache_read_input_tokens ?? 0) * p.cr) / 1e6 : null,
      };
      if (res.stop_reason === "refusal") return { text: "", toolCalls: [], stopReason: "refusal", usage, refused: true };
      if (res.stop_reason === "max_tokens") throw new LlmUnavailable("BadOutput", "The model's turn was cut off (max_tokens).");
      // store the assistant content unchanged (thinking blocks included) so the next turn replays it exactly
      run.native.push({ role: "assistant", content: res.content } satisfies Anthropic.Beta.BetaMessageParam);
      const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
      const toolCalls = res.content
        .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
      return { text, toolCalls, stopReason: res.stop_reason ?? "end_turn", usage };
    },
    pushToolResults(run: RunState, results: ToolOutcome[]) {
      run.native.push({
        role: "user",
        content: results.map((r) => ({ type: "tool_result" as const, tool_use_id: r.id, content: toolResultText(r.output), is_error: r.isError || undefined })),
      } satisfies Anthropic.Beta.BetaMessageParam);
    },
  };
}

/** Plain text completion (underwriter explanation). */
export async function anthropicText(system: string, user: string, model = process.env.LLM_MODEL || DEFAULT_ANTHROPIC_MODEL) {
  const c = getClient();
  try {
    const res = await c.beta.messages.create({
      model,
      max_tokens: 600,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (res.stop_reason === "refusal") throw new LlmUnavailable("Refused", "The model declined.");
    const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join(" ").replace(/\s+/g, " ").trim();
    return { text, model, tokens: res.usage.input_tokens + res.usage.output_tokens };
  } catch (e) {
    if (e instanceof LlmUnavailable) throw e;
    if (e instanceof Anthropic.RateLimitError) throw new LlmUnavailable("RateLimited", "The model provider is rate-limiting us.");
    if (e instanceof Anthropic.APIError) throw new LlmUnavailable("ApiError", `Model API error ${e.status}.`);
    throw new LlmUnavailable("ApiError", "Couldn't reach the model provider.");
  }
}
