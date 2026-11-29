/**
 * Provider wire tests against a local mock server (no network, no real LLM):
 *  - OpenAI-compatible path with LLM_BASE_URL (what Groq uses): request shape, tool-call parsing, transcript, 429 → RateLimited
 *  - Anthropic path (ANTHROPIC_BASE_URL): request shape, tool_use parsing, tool_result transcript
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}
const seen: Seen[] = [];
let reply: (s: Seen) => { status: number; body: unknown; headers?: Record<string, string> } = () => ({ status: 500, body: {} });
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : {} };
      seen.push(s);
      const r = reply(s);
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.OPENAI_API_KEY = "test-openai-key-000000000000";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key-0000000000";
  process.env.ANTHROPIC_BASE_URL = base;
});
afterAll(() => {
  server.close();
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.LLM_BASE_URL;
});
beforeEach(() => {
  seen.length = 0;
});

const run = () =>
  ({ id: "r1", scenario: "clean", mode: "guarded", jobWallet: "0x00000000000000000000000000000000000a11ce", native: [] as unknown[], step: 0 }) as never;

describe("OpenAI-compatible provider (LLM_BASE_URL, e.g. Groq)", () => {
  it("sends a tool-calling chat request to the base URL and parses tool calls", async () => {
    process.env.LLM_BASE_URL = `${base}/openai/v1`;
    const { openaiBrain } = await import("@/lib/agents/llm/openai");
    reply = () => ({
      status: 200,
      body: {
        id: "c1",
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-oss-120b",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Plan: read the brief, check the session, pay the plan.",
              reasoning: "hidden chain of thought that must not be stored",
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "get_job_brief", arguments: '{"reason":"Read the plan."}' } },
                { id: "call_2", type: "function", function: { name: "get_session", arguments: '{"reason":"Check caps."}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290 },
      },
    });
    const r = run() as { native: unknown[] };
    const brain = openaiBrain("openai/gpt-oss-120b");
    const turn = await brain.turn(r as never, "SYSTEM PROMPT");

    expect(seen).toHaveLength(1);
    const req = seen[0];
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/openai/v1/chat/completions");
    expect(req.headers.authorization).toBe("Bearer test-openai-key-000000000000");
    expect(req.body.model).toBe("openai/gpt-oss-120b");
    expect(req.body.tool_choice).toBe("auto");
    expect(req.body.reasoning_effort).toBe("low");
    const msgs = req.body.messages as { role: string; content: string }[];
    expect(msgs[0]).toEqual({ role: "system", content: "SYSTEM PROMPT" });
    expect(msgs[1].role).toBe("user");
    const tools = req.body.tools as { type: string; function: { name: string; strict: boolean; parameters: { required: string[] } } }[];
    expect(tools.map((t) => t.function.name)).toEqual(["get_job_brief", "get_session", "list_merchants", "request_merchant_quote", "pay", "fetch_merchant_result", "finish"]);
    expect(tools.every((t) => t.type === "function" && t.function.strict && t.function.parameters.required.includes("reason"))).toBe(true);

    expect(turn.text).toMatch(/^Plan:/);
    expect(turn.toolCalls).toEqual([
      { id: "call_1", name: "get_job_brief", input: { reason: "Read the plan." } },
      { id: "call_2", name: "get_session", input: { reason: "Check caps." } },
    ]);
    expect(turn.usage).toMatchObject({ inputTokens: 1234, outputTokens: 56 });
    // the provider's hidden reasoning is never stored or replayed
    expect(JSON.stringify(r.native)).not.toContain("hidden chain of thought");

    // tool results go back as role:"tool" messages bound to the call ids
    brain.pushToolResults(r as never, [
      { id: "call_1", name: "get_job_brief", output: "<untrusted_data>brief</untrusted_data>" },
      { id: "call_2", name: "get_session", output: { perPaymentCap: "0.03" } },
    ]);
    reply = () => ({ status: 200, body: { id: "c2", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }] } });
    await brain.turn(r as never, "SYSTEM PROMPT");
    const second = seen[1].body.messages as { role: string; tool_call_id?: string; content: string; tool_calls?: unknown[] }[];
    expect(second.slice(-3).map((m) => m.role)).toEqual(["assistant", "tool", "tool"]);
    expect(second.at(-2)).toMatchObject({ tool_call_id: "call_1", content: "<untrusted_data>brief</untrusted_data>" });
    expect(second.at(-3)?.tool_calls).toHaveLength(2);
  });

  it("retries 429 with backoff, then reports RateLimited (→ Scripted fallback (rate limit))", async () => {
    process.env.LLM_BASE_URL = `${base}/openai/v1`;
    const { openaiBrain } = await import("@/lib/agents/llm/openai");
    reply = () => ({ status: 429, headers: { "retry-after-ms": "10" }, body: { error: { message: "Rate limit reached for model", type: "tokens" } } });
    await expect(openaiBrain("openai/gpt-oss-120b").turn(run(), "S")).rejects.toMatchObject({ code: "RateLimited" });
    expect(seen).toHaveLength(3); // first try + 2 retries
  });

  it("a malformed tool call rejected by the provider (Groq tool_use_failed) is a BadOutput tool-calling failure, not an outage", async () => {
    process.env.LLM_BASE_URL = `${base}/openai/v1`;
    const { openaiBrain } = await import("@/lib/agents/llm/openai");
    reply = () => ({ status: 400, body: { error: { message: "Failed to parse tool call arguments as JSON", type: "invalid_request_error", code: "tool_use_failed" } } });
    await expect(openaiBrain("openai/gpt-oss-120b").turn(run(), "S")).rejects.toMatchObject({ code: "BadOutput" });
    expect(seen).toHaveLength(1); // 400s aren't retried by the SDK; the runtime retries the turn
  });

  it("text completion for the underwriter explanation uses the same base URL", async () => {
    process.env.LLM_BASE_URL = `${base}/openai/v1`;
    const { openaiText } = await import("@/lib/agents/llm/openai");
    reply = () => ({ status: 200, body: { id: "c3", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: " Band B.  Fee 2%. " } }], usage: { total_tokens: 99 } } });
    const r = await openaiText("SYS", "facts", "openai/gpt-oss-120b");
    expect(r).toEqual({ text: "Band B. Fee 2%.", model: "openai/gpt-oss-120b", tokens: 99 });
    expect(seen[0].url).toBe("/openai/v1/chat/completions");
    expect(seen[0].body.tools).toBeUndefined();
  });
});

describe("Anthropic provider (ANTHROPIC_BASE_URL)", () => {
  it("sends a strict tool-use request and parses tool_use blocks", async () => {
    const { anthropicBrain } = await import("@/lib/agents/llm/anthropic");
    reply = () => ({
      status: 200,
      body: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Plan: pay the job plan within the caps." },
          { type: "tool_use", id: "toolu_1", name: "get_job_brief", input: { reason: "Read the plan." } },
        ],
        usage: { input_tokens: 2000, output_tokens: 80, cache_read_input_tokens: 1500, cache_creation_input_tokens: 0 },
      },
    });
    const r = run() as { native: unknown[] };
    const brain = anthropicBrain("claude-sonnet-5-5");
    const turn = await brain.turn(r as never, "SYSTEM PROMPT");

    const req = seen[0];
    expect(req.url.startsWith("/v1/messages")).toBe(true);
    // the SDK authenticates with x-api-key (or a bearer token when ANTHROPIC_AUTH_TOKEN is set in the environment)
    expect(req.headers["x-api-key"] ?? req.headers.authorization).toBeTruthy();
    expect(String(req.headers["anthropic-beta"])).toContain("server-side-fallback-2026-07-01");
    expect(req.body.model).toBe("claude-sonnet-5-5");
    expect(req.body.system).toEqual([{ type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral" } }]);
    const tools = req.body.tools as { name: string; strict: boolean; input_schema: { required: string[] } }[];
    expect(tools).toHaveLength(7);
    expect(tools.every((t) => t.strict && t.input_schema.required.includes("reason"))).toBe(true);

    expect(turn.text).toBe("Plan: pay the job plan within the caps.");
    expect(turn.toolCalls).toEqual([{ id: "toolu_1", name: "get_job_brief", input: { reason: "Read the plan." } }]);
    expect(turn.usage).toMatchObject({ inputTokens: 2000, outputTokens: 80, cacheReadTokens: 1500 });
    expect(turn.usage?.costUsd).toBeGreaterThan(0);

    brain.pushToolResults(r as never, [{ id: "toolu_1", name: "get_job_brief", output: "brief" }]);
    const last = r.native.at(-1) as { role: string; content: { type: string; tool_use_id: string; content: string }[] };
    expect(last.role).toBe("user");
    expect(last.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1", content: "brief" });
  });

  it("maps an API error (e.g. no credit) to LlmUnavailable with the API's message", async () => {
    const { anthropicBrain } = await import("@/lib/agents/llm/anthropic");
    reply = () => ({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } } });
    await expect(anthropicBrain("claude-sonnet-5-5").turn(run(), "S")).rejects.toMatchObject({ code: "ApiError", message: expect.stringContaining("credit balance") });
  });
});
