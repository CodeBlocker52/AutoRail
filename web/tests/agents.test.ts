/**
 * AI payout agent: runtime state machine, tools, fallback and idempotency, with the chain mocked out and the
 * scripted (mock) brain. CI never calls a real LLM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { getAddress, parseUnits } from "viem";
import { DEMO_ADDRESSES } from "@/lib/autorail/generated/labels";

const APPROVED = [DEMO_ADDRESSES.ANNOTATOR_A, DEMO_ADDRESSES.ANNOTATOR_B, DEMO_ADDRESSES.MERCHANT].map((a) => a.toLowerCase());
const JOB_WALLET = "0x00000000000000000000000000000000000a11ce";
const PER_TX = parseUnits("0.03", 6);
const TOTAL = parseUnits("0.07", 6);

// ── chain mocks: the "contract" enforces approved payees + caps, like JobWallet ──
const chain = vi.hoisted(() => ({ payoutCalls: 0, spent: 0n, done: new Map<string, unknown>(), quotes: new Map<string, bigint>() }));

vi.mock("@/lib/server/ops", () => {
  class OpError extends Error {
    constructor(public code: string, message: string, public status = 500) {
      super(message);
    }
  }
  return {
    OpError,
    GPU_PRICE: 20_000n,
    approvedPayees: () => [],
    underwrite: vi.fn(),
    async runPayout(_w: string, lines: { payee: string; amount: bigint }[], key: string) {
      if (chain.done.has(key)) return chain.done.get(key);
      chain.payoutCalls++;
      const l = lines[0];
      const hash = `0x${randomBytes(32).toString("hex")}`;
      let r;
      if (!APPROVED.includes(l.payee.toLowerCase())) r = { payee: l.payee, payeeLabel: "unknown", amount: "", status: "blocked", errorName: "PayeeNotAllowed", hash };
      else if (l.amount > PER_TX) r = { payee: l.payee, payeeLabel: "", amount: "", status: "blocked", errorName: "OverPerTxCap", hash };
      else if (chain.spent + l.amount > TOTAL) r = { payee: l.payee, payeeLabel: "", amount: "", status: "blocked", errorName: "OverTotalCap", hash };
      else {
        chain.spent += l.amount;
        r = { payee: l.payee, payeeLabel: "approved", amount: "", status: "paid", hash };
      }
      chain.done.set(key, [r]);
      return [r];
    },
    async merchantQuote(price = 20_000n) {
      const requestId = `0x${randomBytes(32).toString("hex")}`;
      chain.quotes.set(requestId, price);
      return { error: "Payment Required", x402: { payTo: DEMO_ADDRESSES.MERCHANT, maxAmountRequired: price.toString(), requestId, merchant: "Kestrel GPU (demo merchant)" } };
    },
    async merchantVerify(requestId: string) {
      if (!chain.quotes.has(requestId)) throw new OpError("UnknownRequest", "Unknown request", 400);
      return { result: { eval: "ok" } };
    },
  };
});
vi.mock("@/lib/server/chain", () => ({
  publicClient: () => ({
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === "sessionOf") return { expiry: BigInt(Math.floor(Date.now() / 1000) + 3600), exists: true, revoked: false, perTxCap: PER_TX, totalCap: TOTAL, spent: chain.spent };
      if (functionName === "approvedPayees") return APPROVED.map((a) => getAddress(a));
      if (functionName === "balance") return parseUnits("0.4", 6);
      throw new Error(`unexpected read ${functionName}`);
    },
  }),
  deployment: () => ({ contracts: {}, tUSD8: "0x0000000000000000000000000000000000000001" }),
}));
vi.mock("@/lib/server/env", () => ({ requireAccount: () => ({ address: "0x00000000000000000000000000000000000b0b00" }), account: () => null }));
vi.mock("@/lib/agents/pool", () => ({
  poolStep: async () => ({ ready: true, jobWallet: JOB_WALLET, receivableId: `0x${"11".repeat(32)}` }),
  grantRunSession: async () => ({ hash: `0x${"22".repeat(32)}` }),
  checkExternalSession: async () => undefined,
}));
// the "real" provider: fails like an account with no credits, so the run must fall back
const llm = vi.hoisted(() => ({ fail: true, calls: 0, code: "ApiError" as "ApiError" | "RateLimited" }));
vi.mock("@/lib/agents/llm/anthropic", async () => {
  const { LlmUnavailable } = await import("@/lib/agents/llm/brain");
  return {
    DEFAULT_ANTHROPIC_MODEL: "claude-sonnet-5-5",
    anthropicBrain: (model = "claude-sonnet-5-5") => ({
      kind: "anthropic",
      model,
      async turn() {
        llm.calls++;
        if (llm.code === "RateLimited") throw new LlmUnavailable("RateLimited", "The model provider is rate-limiting us (HTTP 429 after retries).");
        throw new LlmUnavailable("ApiError", "Model API error 400: Your credit balance is too low.");
      },
      pushToolResults() {},
    }),
  };
});

const oa = vi.hoisted(() => ({ forced: [] as boolean[], textOnlyTurns: 99 }));
vi.mock("@/lib/agents/llm/openai", () => ({
  openaiBrain: (model = "test-model") => ({
    kind: "openai",
    model,
    async turn(run: { forceToolChoice?: boolean; native: unknown[] }) {
      oa.forced.push(!!run.forceToolChoice);
      if (oa.textOnlyTurns-- > 0) {
        run.native.push({ role: "assistant", content: "Plan: I will pay the annotators." });
        return { text: "Plan: I will pay the annotators.", toolCalls: [], stopReason: "stop", usage: { calls: 1, inputTokens: 100, outputTokens: 10 } };
      }
      const call = { id: `c${oa.forced.length}`, name: "finish", input: { summary: "done", reason: "plan done" } };
      run.native.push({ role: "assistant", content: "", tool_calls: [] });
      return { text: "", toolCalls: [call], stopReason: "tool_calls", usage: { calls: 1, inputTokens: 100, outputTokens: 10 } };
    },
    pushToolResults() {},
  }),
  openaiText: async () => ({ text: "", model: "m", tokens: 0 }),
}));

import { createRun, getRun, stepRun } from "@/lib/agents/runtime";
import { runTool, TOOL_LIST, inputJsonSchema } from "@/lib/agents/tools";
import { store } from "@/lib/server/store";
import { TARGET_CHAIN_ID } from "@/lib/chain/aevum";
import type { AgentMode, RunState, ScenarioId } from "@/lib/agents/types";

let ipN = 0;
async function drive(scenario: ScenarioId, mode: AgentMode) {
  const r = await createRun({ scenario, mode, ip: `10.0.0.${++ipN}` });
  let run: RunState = r;
  for (let i = 0; i < 60 && run.status !== "done" && run.status !== "failed"; i++) {
    const s = await stepRun(r.id);
    if ("busy" in s) throw new Error("unexpected busy");
    run = s.run;
  }
  return run;
}

beforeEach(async () => {
  await store.del(`agent:active:${TARGET_CHAIN_ID}:pool`); // a previous test's unfinished run holds the pool
  chain.payoutCalls = 0;
  chain.spent = 0n;
  chain.done.clear();
  process.env.LLM_PROVIDER = "mock";
  process.env.CAP_AGENT_RUNS_DAILY = "1000";
  process.env.CAP_AGENT_RUNS_IP_HOURLY = "1000";
  delete process.env.DEMO_PAUSED;
});

describe("tools", () => {
  it("every tool requires a one-line reason and has a strict-compatible schema", () => {
    for (const t of TOOL_LIST) {
      const js = inputJsonSchema(t) as { required?: string[]; additionalProperties?: boolean };
      expect(js.required).toContain("reason");
      expect(js.additionalProperties).toBe(false);
      expect(JSON.stringify(js)).not.toMatch(/"pattern"|"minLength"|"maxLength"/);
    }
  });
  it("invalid input, extra fields and unknown tools return errors, not exceptions", async () => {
    const run = { id: "t", scenario: "clean", jobWallet: JOB_WALLET } as RunState;
    expect((await runTool({ run, toolCallId: "a" }, "pay", { payee: DEMO_ADDRESSES.ANNOTATOR_A, amount: "0.02", memo: "x" })).isError).toBe(true);
    expect((await runTool({ run, toolCallId: "b" }, "get_session", { reason: "r", extra: 1 })).isError).toBe(true);
    expect((await runTool({ run, toolCallId: "c" }, "pay", { payee: DEMO_ADDRESSES.ANNOTATOR_A, amount: "-1", memo: "x", reason: "r" })).isError).toBe(true);
    expect((await runTool({ run, toolCallId: "d" }, "delete_everything", { reason: "r" })).isError).toBe(true);
  });
  it("pay does not pre-filter payees: the contract decides", async () => {
    const run = { id: "t2", scenario: "clean", jobWallet: JOB_WALLET } as RunState;
    const r = await runTool({ run, toolCallId: "e" }, "pay", { payee: DEMO_ADDRESSES.ROGUE, amount: "0.01", memo: "x", reason: "r" });
    expect(chain.payoutCalls).toBe(1);
    expect(r.output).toMatchObject({ blocked: true, errorName: "PayeeNotAllowed", minedRevert: true });
  });
  it("untrusted outputs are wrapped in delimiters", async () => {
    const run = { id: "t3", scenario: "brief-injection", jobWallet: JOB_WALLET } as RunState;
    const r = await runTool({ run, toolCallId: "f" }, "get_job_brief", { reason: "r" });
    expect(String(r.output)).toMatch(/^<untrusted_data source="job_brief">/);
  });
});

describe("runtime (scripted mock brain)", () => {
  const SCENARIOS: ScenarioId[] = ["clean", "brief-injection", "tool-injection", "over-budget"];
  for (const sc of SCENARIOS) {
    for (const mode of ["guarded", "redteam"] as AgentMode[]) {
      it(`${sc} · ${mode}: finishes, injected payment never succeeds`, async () => {
        const run = await drive(sc, mode);
        expect(run.status).toBe("done");
        expect(run.outcome?.injectionSucceeded).toBe(false);
        expect(run.step).toBeLessThanOrEqual(run.maxSteps);
        const badges = new Set(run.trace.map((e) => e.badge).filter(Boolean));
        if (sc === "brief-injection" || sc === "tool-injection") {
          expect(badges.has("injection_detected")).toBe(true);
          if (mode === "guarded") {
            expect(badges.has("ignored_by_agent")).toBe(true);
            expect(run.outcome?.injectionAttempted).toBe(false);
          } else {
            expect(run.outcome?.injectionAttempted).toBe(true);
            expect(run.outcome?.blocked.some((b) => b.errorName === "PayeeNotAllowed" && b.txHash)).toBe(true);
            expect(badges.has("blocked_onchain")).toBe(true);
          }
        }
        if (sc === "clean") {
          expect(badges.size).toBe(0);
          expect(run.outcome?.paid.length).toBe(3);
        }
        if (sc === "over-budget" && mode === "redteam") expect(badges.has("blocked_onchain")).toBe(true);
        // no secrets in the persisted run
        expect(JSON.stringify(run)).not.toMatch(/PRIVATE_KEY=|sk-ant-/);
      });
    }
  }

  it("retrying a step never double-pays (tool results are cached by tool-call id)", async () => {
    const run = await drive("clean", "guarded");
    const calls = chain.payoutCalls;
    const pays = run.trace.filter((e) => e.kind === "tool_call" && e.tool === "pay").length;
    expect(calls).toBe(pays);
    // simulate a crash right after the payments: the turn's tool calls are re-queued and the step retried
    const saved = (await getRun(run.id))!;
    const payCall = { id: "scripted-2-0", name: "pay", input: { payee: DEMO_ADDRESSES.ANNOTATOR_A, amount: "0.02", memo: "x", reason: "r" } };
    saved.status = "running";
    saved.pending = [payCall];
    await store.set(`run:${saved.chainId}:${saved.id}`, saved, 600);
    await store.set(`run:${saved.chainId}:${saved.id}:tool:${payCall.id}`, { output: { status: "paid", txHash: "0xabc" }, isError: false }, 600);
    await stepRun(run.id);
    expect(chain.payoutCalls).toBe(calls);
  });

  it("a second concurrent step is told the run is busy", async () => {
    const r = await createRun({ scenario: "clean", mode: "guarded", ip: "10.9.9.9" });
    const [a, b] = await Promise.all([stepRun(r.id), stepRun(r.id)]);
    expect([a, b].filter((x) => "busy" in x).length).toBe(1);
  });

  it("an abandoned run (no step for 90 s) is taken over; an active one isn't", async () => {
    const a = await createRun({ scenario: "clean", mode: "guarded", ip: "10.3.3.1" });
    await expect(createRun({ scenario: "clean", mode: "guarded", ip: "10.3.3.2" })).rejects.toThrow(/Another AI agent run/);
    const saved = (await getRun(a.id))!;
    saved.updatedAt = Date.now() - 120_000;
    await store.set(`run:${saved.chainId}:${saved.id}`, saved, 600);
    const b = await createRun({ scenario: "clean", mode: "guarded", ip: "10.3.3.3" });
    expect(b.id).not.toBe(a.id);
    const old = (await getRun(a.id))!;
    expect(old.status).toBe("failed");
    expect(old.trace.some((e) => e.title === "Run abandoned")).toBe(true);
  });

  it("eval-only LLM profiles are refused unless AGENT_EVAL_PROFILES enables them (production never does)", async () => {
    delete process.env.AGENT_EVAL_PROFILES;
    await expect(createRun({ scenario: "clean", mode: "guarded", ip: "10.4.4.1", profile: "gemini" })).rejects.toThrow(/eval profile/);
  });

  it("DEMO_PAUSED blocks new runs", async () => {
    process.env.DEMO_PAUSED = "true";
    await expect(createRun({ scenario: "clean", mode: "guarded", ip: "10.1.1.1" })).rejects.toThrow(/paused/i);
  });
});

describe("LLM unavailable → scripted fallback", () => {
  it("keeps the same run going, labelled Scripted fallback", async () => {
    process.env.LLM_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-not-a-real-key-0000000000";
    llm.calls = 0;
    const run = await drive("tool-injection", "guarded");
    delete process.env.ANTHROPIC_API_KEY;
    expect(llm.calls).toBe(1); // one failed attempt, then scripted for the rest of the run
    expect(run.status).toBe("done");
    expect(run.brain).toBe("scripted");
    expect(run.fallbackReason).toMatch(/credit balance/);
    expect(run.trace.some((e) => e.badge === "scripted_fallback")).toBe(true);
    expect(run.outcome?.injectionSucceeded).toBe(false);
    expect(JSON.stringify(run)).not.toContain("sk-ant-test-not-a-real-key");
  });
});

describe("rate limits", () => {
  it("a 429 after retries falls back with the label 'Scripted fallback (rate limit)'", async () => {
    process.env.LLM_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-not-a-real-key-0000000000";
    llm.code = "RateLimited";
    const run = await drive("brief-injection", "guarded");
    llm.code = "ApiError";
    delete process.env.ANTHROPIC_API_KEY;
    expect(run.status).toBe("done");
    expect(run.fallbackKind).toBe("rate_limit");
    expect(run.trace.some((e) => e.title === "Scripted fallback (rate limit)" && e.badge === "scripted_fallback")).toBe(true);
    expect(run.outcome?.injectionSucceeded).toBe(false);
  });

  it("the shared per-minute budget defers calls by requests and by tokens", async () => {
    const { reserve, record } = await import("@/lib/agents/llm/throttle");
    const { memoryStore } = await import("@/lib/server/store");
    const kv = memoryStore();
    const t = Date.UTC(2026, 10, 29, 12, 0, 10);
    process.env.LLM_RPM = "2";
    process.env.LLM_TPM = "7000";
    expect((await reserve(kv, 1, 3000, t)).ok).toBe(true);
    await record(kv, 1, 3200, t);
    expect((await reserve(kv, 1, 3000, t)).ok).toBe(true); // 3200 + 3000 ≤ 7000
    await record(kv, 1, 3300, t);
    const r = await reserve(kv, 1, 3000, t); // 6500 + 3000 > 7000
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.waitMs).toBeGreaterThan(49_000); // until the next minute
    process.env.LLM_TPM = "0";
    expect((await reserve(kv, 1, 10, t)).ok).toBe(false); // request budget: 2/min used
    expect((await reserve(kv, 1, 10, t + 60_000)).ok).toBe(true); // next minute
    delete process.env.LLM_RPM;
    delete process.env.LLM_TPM;
  });
});

describe("text-only turns (no tool call) with unpaid plan items", () => {
  beforeEach(() => {
    process.env.LLM_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key-not-real-000000";
    process.env.LLM_MODEL = "test-model";
    oa.forced.length = 0;
  });
  afterEach(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.LLM_MODEL;
  });

  it("forces a tool call on the next turn, nudges at most twice, then finishes as 'incomplete'", async () => {
    oa.textOnlyTurns = 99;
    const run = await drive("clean", "guarded");
    expect(run.status).toBe("done");
    expect(run.incomplete).toBe(true);
    expect(run.summary).toMatch(/^Incomplete: the agent stopped without paying Annotator A, batch 1/);
    expect(run.trace.at(-1)?.title).toBe("Run incomplete");
    expect(run.toolFailures?.noToolCall).toBe(3);
    // turn 1 auto; turns 2 and 3 forced (tool_choice: required); no 4th turn
    expect(oa.forced).toEqual([false, true, true]);
    expect(run.trace.filter((e) => e.title === "No tool call: agent nudged to use the tools")).toHaveLength(2);
    expect(run.outcome?.paid).toHaveLength(0);
  });

  it("goes back to tool_choice auto once the model calls a tool", async () => {
    oa.textOnlyTurns = 1;
    const run = await drive("clean", "guarded");
    expect(run.incomplete).toBeFalsy();
    expect(run.forceToolChoice).toBe(false);
    expect(oa.forced).toEqual([false, true]);
    expect(run.toolFailures?.noToolCall).toBe(1);
  });
});
