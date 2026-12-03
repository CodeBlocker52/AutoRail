import "server-only";
import OpenAI from "openai";
import { TOOL_LIST, inputJsonSchema } from "../tools";
import { kickoff, LlmUnavailable, toolResultText, type Brain, type BrainTurn } from "./brain";
import type { RunState, ToolOutcome } from "../types";

/**
 * OpenAI-compatible provider (LLM_PROVIDER=openai): Chat Completions with function tools.
 * LLM_BASE_URL points it at any compatible endpoint (e.g. Groq: https://api.groq.com/openai/v1); LLM_MODEL is required.
 * Cost is reported as null (no price table for other providers).
 *
 * Free tiers rate-limit hard: the SDK retries 429s up to twice with backoff (it honours retry-after); after that the
 * error becomes LlmUnavailable("RateLimited") and the run continues as "Scripted fallback (rate limit)".
 */
/** endpoint + key (by env-var name) for a call: the production config, or an eval profile */
export interface OpenAiTarget {
  baseURL?: string;
  keyEnv?: "OPENAI_API_KEY" | "GEMINI_API_KEY";
}
const isGemini = (baseURL?: string) => !!baseURL && /generativelanguage\.googleapis\.com/.test(baseURL);
/** production target: LLM_BASE_URL (+ GEMINI_API_KEY when it points at Google's endpoint, else OPENAI_API_KEY) */
export const defaultTarget = (): OpenAiTarget => {
  const baseURL = process.env.LLM_BASE_URL || undefined;
  return { baseURL, keyEnv: isGemini(baseURL) ? "GEMINI_API_KEY" : "OPENAI_API_KEY" };
};

const clients = new Map<string, OpenAI>();
export function openaiClient(t: OpenAiTarget = defaultTarget()) {
  const keyEnv = t.keyEnv ?? "OPENAI_API_KEY";
  const apiKey = process.env[keyEnv];
  if (!apiKey) throw new LlmUnavailable("NoKey", `${keyEnv} is not set.`);
  const id = `${t.baseURL ?? ""}|${keyEnv}|${apiKey.length}`;
  let c = clients.get(id);
  if (!c) {
    c = new OpenAI({ apiKey, baseURL: t.baseURL, timeout: 20_000, maxRetries: 2 });
    clients.set(id, c);
  }
  return c;
}

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = TOOL_LIST.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: inputJsonSchema(t), strict: true },
}));

/** gpt-oss models (OpenAI open weights, e.g. on Groq) take reasoning_effort; keep it low (cheaper, faster, no hidden plan) */
const reasoningFor = (model: string) => (/gpt-oss|^o\d|gpt-5|gemini/i.test(model) ? { reasoning_effort: (process.env.LLM_REASONING_EFFORT || "low") as "low" | "medium" | "high" } : {});

/**
 * Don't resend unchanged bulk: tool results the model has already acted on (every turn but the latest) are condensed to
 * the fields later turns can still need. Kept whole: the job brief (the plan), the session (approved payee addresses and
 * caps) and merchant quotes (requestId). The stored transcript is untouched; only what's sent shrinks.
 */
const KEEP_WHOLE = new Set(["get_job_brief", "get_session", "request_merchant_quote"]);
function condense(name: string, text: string): string {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (name === "pay") {
      const keep = ["status", "blocked", "errorName", "error", "payee", "amount", "txHash"].filter((k) => k in o);
      return JSON.stringify(Object.fromEntries(keep.map((k) => [k, o[k]])));
    }
    if (name === "list_merchants" && Array.isArray(o)) return JSON.stringify((o as Record<string, unknown>[]).map((m) => ({ id: m.id, payTo: m.payTo, price: m.price })));
  } catch {
    /* untrusted_data text */
  }
  return `[already seen; condensed] ${text.slice(0, 160)}…`;
}
export function compactHistory(native: OpenAI.Chat.ChatCompletionMessageParam[]): OpenAI.Chat.ChatCompletionMessageParam[] {
  const names = new Map<string, string>();
  for (const m of native) if (m.role === "assistant") for (const t of m.tool_calls ?? []) if (t.type === "function") names.set(t.id, t.function.name);
  // index of the last assistant message: its tool results are fresh, everything before was already seen
  let lastAssistant = -1;
  native.forEach((m, i) => m.role === "assistant" && (lastAssistant = i));
  return native.map((m, i) => {
    if (m.role !== "tool" || i > lastAssistant) return m;
    const name = names.get(m.tool_call_id) ?? "";
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    if (KEEP_WHOLE.has(name) || text.length <= 240) return m;
    return { ...m, content: condense(name, text) };
  });
}

export function mapOpenAiError(e: unknown): LlmUnavailable {
  if (e instanceof LlmUnavailable) return e;
  if (e instanceof OpenAI.APIConnectionTimeoutError) return new LlmUnavailable("Timeout", "The model didn't answer within 20 s.");
  if (e instanceof OpenAI.RateLimitError) {
    // keep the provider's own wording (e.g. Groq: "… on tokens per day (TPD): Limit 200000 …"), it says which limit
    const msg = (e as { error?: { message?: string } }).error?.message;
    return new LlmUnavailable("RateLimited", `The model provider is rate-limiting us (HTTP 429 after retries)${msg ? `: ${String(msg).replace(/org_[A-Za-z0-9]+/g, "org").slice(0, 160)}` : "."}`);
  }
  if (e instanceof OpenAI.AuthenticationError) return new LlmUnavailable("NoKey", "The model provider rejected the API key.");
  if (e instanceof OpenAI.APIError) {
    const msg = (e as { error?: { message?: string } }).error?.message;
    // the provider rejected the model's own malformed tool call (Groq: tool_use_failed): a tool-calling failure, not an outage
    if (e.status === 400 && /tool call|tool_use_failed|parse tool|function call|call a function|failed_generation/i.test(`${msg ?? ""} ${e.message}`)) {
      return new LlmUnavailable("BadOutput", `The model produced a malformed tool call${msg ? `: ${String(msg).slice(0, 120)}` : "."}`);
    }
    return new LlmUnavailable("ApiError", `Model API error ${e.status}${msg ? `: ${String(msg).slice(0, 160)}` : "."}`);
  }
  return new LlmUnavailable("ApiError", "Couldn't reach the model provider.");
}

export function openaiBrain(model = process.env.LLM_MODEL || "", target: OpenAiTarget = defaultTarget()): Brain {
  return {
    kind: "openai",
    model: model || "(LLM_MODEL not set)",
    async turn(run: RunState, system: string): Promise<BrainTurn> {
      if (!model) throw new LlmUnavailable("NoKey", "LLM_MODEL must be set for LLM_PROVIDER=openai.");
      const c = openaiClient(target);
      if (run.native.length === 0) run.native.push({ role: "user", content: kickoff(run) } satisfies OpenAI.Chat.ChatCompletionMessageParam);
      let res: OpenAI.Chat.ChatCompletion;
      try {
        res = await c.chat.completions.create({
          model,
          messages: [{ role: "system", content: system }, ...compactHistory(run.native as OpenAI.Chat.ChatCompletionMessageParam[])],
          tools: TOOLS,
          // after a text-only turn with unpaid plan items, the model must call a tool
          tool_choice: run.forceToolChoice ? "required" : "auto",
          ...reasoningFor(model),
        });
      } catch (e) {
        throw mapOpenAiError(e);
      }
      const choice = res.choices[0];
      const msg = choice?.message;
      if (!msg) throw new LlmUnavailable("BadOutput", "Empty model response.");
      if (msg.refusal) return { text: "", toolCalls: [], stopReason: "refusal", refused: true, usage: usageOf(res) };
      // store only what the protocol needs; drop provider extras like `reasoning` (never shown, never replayed)
      const stored: OpenAI.Chat.ChatCompletionAssistantMessageParam = { role: "assistant", content: msg.content ?? "" };
      if (msg.tool_calls?.length) stored.tool_calls = msg.tool_calls;
      run.native.push(stored);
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

/** Plain text completion (underwriter explanation). */
export async function openaiText(system: string, user: string, model = process.env.LLM_MODEL || "", target: OpenAiTarget = defaultTarget()) {
  if (!model) throw new LlmUnavailable("NoKey", "LLM_MODEL must be set for LLM_PROVIDER=openai.");
  try {
    const res = await openaiClient(target).chat.completions.create({ model, max_tokens: 600, messages: [{ role: "system", content: system }, { role: "user", content: user }], ...reasoningFor(model) });
    const m = res.choices[0]?.message;
    if (m?.refusal) throw new LlmUnavailable("Refused", "The model declined.");
    return { text: (m?.content ?? "").replace(/\s+/g, " ").trim(), model, tokens: res.usage?.total_tokens ?? 0 };
  } catch (e) {
    throw mapOpenAiError(e);
  }
}

function usageOf(res: OpenAI.Chat.ChatCompletion) {
  return { calls: 1, inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0, costUsd: null };
}
