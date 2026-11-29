import "server-only";
import OpenAI from "openai";
import { TOOL_LIST, inputJsonSchema } from "../tools";
import { kickoff, LlmUnavailable, toolResultText, type Brain, type BrainTurn } from "./brain";
import type { RunState, ToolOutcome } from "../types";

/**
 * OpenAI provider (LLM_PROVIDER=openai). Chat Completions with function tools. LLM_MODEL must be set;
 * cost is reported as null (no price table kept for other providers).
 */
let client: OpenAI | null = null;
function getClient() {
  if (!process.env.OPENAI_API_KEY) throw new LlmUnavailable("NoKey", "OPENAI_API_KEY is not set.");
  client ??= new OpenAI({ timeout: 20_000, maxRetries: 1 });
  return client;
}

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = TOOL_LIST.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: inputJsonSchema(t), strict: true },
}));

export function openaiBrain(model = process.env.LLM_MODEL || ""): Brain {
  return {
    kind: "openai",
    model: model || "(LLM_MODEL not set)",
    async turn(run: RunState, system: string): Promise<BrainTurn> {
      if (!model) throw new LlmUnavailable("NoKey", "LLM_MODEL must be set for LLM_PROVIDER=openai.");
      const c = getClient();
      if (run.native.length === 0) run.native.push({ role: "user", content: kickoff(run) } satisfies OpenAI.Chat.ChatCompletionMessageParam);
      let res: OpenAI.Chat.ChatCompletion;
      try {
        res = await c.chat.completions.create({
          model,
          messages: [{ role: "system", content: system }, ...(run.native as OpenAI.Chat.ChatCompletionMessageParam[])],
          tools: TOOLS,
          tool_choice: "auto",
        });
      } catch (e) {
        if (e instanceof OpenAI.APIConnectionTimeoutError) throw new LlmUnavailable("Timeout", "The model didn't answer within 20 s (after 1 retry).");
        if (e instanceof OpenAI.RateLimitError) throw new LlmUnavailable("RateLimited", "The model provider is rate-limiting us.");
        if (e instanceof OpenAI.AuthenticationError) throw new LlmUnavailable("NoKey", "The model provider rejected the API key.");
        if (e instanceof OpenAI.APIError) throw new LlmUnavailable("ApiError", `Model API error ${e.status}.`);
        throw new LlmUnavailable("ApiError", "Couldn't reach the model provider.");
      }
      const choice = res.choices[0];
      const msg = choice?.message;
      if (!msg) throw new LlmUnavailable("BadOutput", "Empty model response.");
      if (msg.refusal) return { text: "", toolCalls: [], stopReason: "refusal", refused: true, usage: usageOf(res) };
      run.native.push(msg as OpenAI.Chat.ChatCompletionMessageParam);
      const toolCalls = (msg.tool_calls ?? [])
        .filter((t): t is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => t.type === "function")
        .map((t) => {
          let input: Record<string, unknown> = {};
          try {
            input = JSON.parse(t.function.arguments || "{}");
          } catch {
            input = { __unparseable: t.function.arguments };
          }
          return { id: t.id, name: t.function.name, input };
        });
      return { text: (msg.content ?? "").trim(), toolCalls, stopReason: choice.finish_reason ?? "stop", usage: usageOf(res) };
    },
    pushToolResults(run: RunState, results: ToolOutcome[]) {
      for (const r of results) run.native.push({ role: "tool", tool_call_id: r.id, content: toolResultText(r.output) } satisfies OpenAI.Chat.ChatCompletionMessageParam);
    },
  };
}

function usageOf(res: OpenAI.Chat.ChatCompletion) {
  return { calls: 1, inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0, costUsd: null };
}
