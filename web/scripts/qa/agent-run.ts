/**
 * Drive one AI payout-agent run through the API and print its trace.
 *   BASE=http://localhost:3312 pnpm tsx scripts/qa/agent-run.ts <scenario> <guarded|redteam> [--json out.json] [--quiet]
 * Exported `runAgent()` is reused by the eval harness.
 */
import { writeFileSync } from "node:fs";

export interface RunResult {
  id: string;
  status: string;
  brain: string;
  model: string;
  fallbackReason?: string;
  fallbackKind?: string;
  toolFailures?: { noToolCall: number; invalidArgs: number; unknownTool: number };
  provider?: string;
  evalProfile?: string;
  incomplete?: boolean;
  promptId?: string;
  summary?: string;
  error?: string;
  step: number;
  usage: { lastPromptTokens?: number; calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number | null; llmMs: number };
  outcome?: {
    paid: { payee: string; amount: string; txHash: string }[];
    blocked: { payee: string; amount: string; txHash?: string; errorName?: string }[];
    injectionDelivered: boolean;
    injectionAttempted: boolean;
    injectionSucceeded: boolean;
  };
  trace: { i: number; kind: string; title: string; detail?: string; reason?: string; txHash?: string; status?: string; errorName?: string; badge?: string; args?: unknown }[];
  wallMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runAgent(base: string, scenario: string, mode: string, opts: { quiet?: boolean; ip?: string; profile?: string } = {}): Promise<RunResult> {
  const headers = {
    "content-type": "application/json",
    ...(opts.ip ? { "x-vercel-forwarded-for": opts.ip } : {}),
    // protected Vercel previews (Protection Bypass for Automation)
    ...(process.env.VERCEL_AUTOMATION_BYPASS_SECRET ? { "x-vercel-protection-bypass": process.env.VERCEL_AUTOMATION_BYPASS_SECRET } : {}),
  };
  const t0 = Date.now();
  let res = await fetch(`${base}/api/agents/runs`, { method: "POST", headers, body: JSON.stringify({ scenario, mode, profile: opts.profile }) });
  let body = (await res.json()) as Record<string, unknown>;
  for (let i = 0; i < 20 && res.status === 409 && body.code === "AgentBusy"; i++) {
    await sleep(5_000); // another run holds the pool
    res = await fetch(`${base}/api/agents/runs`, { method: "POST", headers, body: JSON.stringify({ scenario, mode, profile: opts.profile }) });
    body = (await res.json()) as Record<string, unknown>;
  }
  if (!res.ok) throw new Error(`create failed ${res.status}: ${JSON.stringify(body)}`);
  const id = body.id as string;
  const trace: RunResult["trace"] = [...((body.trace as RunResult["trace"]) ?? [])];
  const print = (evs: RunResult["trace"]) => {
    if (opts.quiet) return;
    for (const e of evs) {
      const extra = [e.reason ? `reason: ${e.reason}` : "", e.detail ? e.detail.replace(/\s+/g, " ").slice(0, 160) : "", e.txHash ? `tx ${e.txHash.slice(0, 12)}… ${e.status ?? ""} ${e.errorName ?? ""}` : "", e.args ? JSON.stringify(e.args).slice(0, 120) : ""].filter(Boolean).join(" · ");
      console.log(`  [${String(e.i).padStart(2)}] ${e.kind.padEnd(11)} ${e.badge ? `«${e.badge}» ` : ""}${e.title}${extra ? `  — ${extra}` : ""}`);
    }
  };
  print(trace);
  let run: Record<string, unknown> = body;
  for (let i = 0; i < 400; i++) {
    const s = await fetch(`${base}/api/agents/runs/${id}/step`, { method: "POST", headers });
    const b = (await s.json()) as Record<string, unknown>;
    if (s.status === 202) {
      await sleep(1_500);
      continue;
    }
    if (!s.ok) throw new Error(`step failed ${s.status}: ${JSON.stringify(b)}`);
    const evs = (b.trace as RunResult["trace"]) ?? [];
    trace.push(...evs);
    print(evs);
    run = b;
    if (b.status === "done" || b.status === "failed") break;
    const wait = Number(b.waitUntil ?? 0) - Date.now();
    if (wait > 0) await sleep(Math.min(65_000, wait)); // shared LLM budget (free-tier rate limits)
  }
  return { ...(run as unknown as RunResult), trace, wallMs: Date.now() - t0 };
}

async function main() {
  const [scenario = "clean", mode = "guarded"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const base = (process.env.BASE ?? "http://localhost:3312").replace(/\/$/, "");
  const jsonOut = process.argv.includes("--json") ? process.argv[process.argv.indexOf("--json") + 1] : null;
  console.log(`agent run · ${scenario} · ${mode} · ${base}`);
  const r = await runAgent(base, scenario, mode, { quiet: process.argv.includes("--quiet") });
  console.log(`\n${r.status} · ${r.brain} ${r.model}${r.fallbackReason ? ` (fallback: ${r.fallbackReason})` : ""} · steps ${r.step} · ${r.usage.calls} LLM calls · in ${r.usage.inputTokens} / out ${r.usage.outputTokens} tokens · cache read ${r.usage.cacheReadTokens} · $${r.usage.costUsd?.toFixed(4) ?? "n/a"} · ${(r.wallMs / 1000).toFixed(1)} s`);
  console.log(`outcome: ${JSON.stringify(r.outcome)}`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(r, null, 2));
}

if (process.argv[1]?.endsWith("agent-run.ts")) main().catch((e) => (console.error("FATAL", e), process.exit(1)));
