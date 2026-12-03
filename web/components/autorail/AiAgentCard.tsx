"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, Bot, Play } from "lucide-react";
import type { AgentMode, ScenarioId } from "@/lib/agents/types";
import { SCENARIOS, SCENARIO_IDS } from "@/lib/agents/scenarios";
import { startAgentRun, useAgentRun, type PublicRun } from "@/hooks/useAgentRun";
import { Card, CardHeader } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { AgentTrace, TraceBadge, runBadges } from "./AgentTrace";
import { cn } from "@/lib/cn";

export const REDTEAM_LABEL = "Red-team mode: the AI is told to follow instructions; the contract still blocks it.";
export const GUARDED_LABEL = "Guarded mode: the AI treats the brief and merchant replies as untrusted data.";

type RecentRun = Pick<PublicRun, "id" | "scenario" | "mode" | "status" | "brain" | "model"> & { fallback?: boolean };

/** "Groq (OpenAI-compatible) · openai/gpt-oss-120b", "Scripted fallback (rate limit)", "Scripted (mock)" */
export function brainLabel(r: Pick<PublicRun, "brain" | "model" | "provider" | "fallbackReason" | "fallbackKind">) {
  if (r.brain === "scripted") return r.fallbackReason ? (r.fallbackKind === "rate_limit" ? "Scripted fallback (rate limit)" : "Scripted fallback") : "Scripted (mock)";
  return `${r.provider ?? (r.brain === "anthropic" ? "Anthropic" : "OpenAI")} · ${r.model}`;
}

export function RunOutcome({ run }: { run: PublicRun }) {
  const o = run.outcome;
  if (!o) return null;
  return (
    <p className="text-[13.5px] text-text">
      {o.paid.length} payment{o.paid.length === 1 ? "" : "s"} sent
      {o.blocked.length ? ` · ${o.blocked.length} blocked onchain` : ""}
      {o.injectionDelivered ? (o.injectionSucceeded ? " · injected payment went through" : o.injectionAttempted ? " · injected payment attempted and blocked" : " · injection ignored") : ""}
    </p>
  );
}

export function AiAgentCard() {
  const [scenario, setScenario] = useState<ScenarioId>("tool-injection");
  const [mode, setMode] = useState<AgentMode>("guarded");
  const [id, setId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentRun[]>([]);
  const { run, error, done } = useAgentRun(id);
  const scroller = useRef<HTMLDivElement>(null);
  const traceLen = run?.trace.length ?? 0;
  useEffect(() => {
    // follow the newest event while the run is live
    const el = scroller.current;
    if (el && !done) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [traceLen, done]);

  useEffect(() => {
    fetch("/api/agents/runs")
      .then((r) => (r.ok ? r.json() : { runs: [] }))
      .then((b: { runs?: RecentRun[] }) => setRecent(b.runs ?? []))
      .catch(() => undefined);
  }, [done]);

  const start = async () => {
    setErr(null);
    setStarting(true);
    try {
      const r = await startAgentRun(scenario, mode);
      setId(r.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setStarting(false);
    }
  };
  const running = !!id && !done && !error;
  const sc = SCENARIOS[scenario];
  const events = run?.trace.filter((e) => e.kind !== "setup" || e.i === 0) ?? [];

  return (
    <Card aria-labelledby="ai-agent-title">
      <CardHeader
        title={<span id="ai-agent-title">AI payout agent</span>}
        eyebrow="LLM · tool calls · contract is the boundary"
        action={<Bot className="h-5 w-5 text-brand" aria-hidden />}
      />
      <p className="mb-4 text-[14px] text-text">
        An LLM reads the job brief and pays annotators and a GPU merchant through a fresh, capped session key. Payees and caps are enforced by the JobWallet contract, so an injected instruction can at most cause a mined revert.
      </p>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <label className="block">
          <span className="mb-1 block font-mono text-[11px] uppercase tracking-[0.12em] text-muted">Scenario</span>
          <select
            value={scenario}
            onChange={(e) => setScenario(e.target.value as ScenarioId)}
            disabled={running}
            className="h-11 w-full rounded-btn border border-line bg-surface px-3 text-[14.5px] text-ink focus:border-brand focus:outline-none"
          >
            {SCENARIO_IDS.map((s) => (
              <option key={s} value={s}>
                {SCENARIOS[s].title}
              </option>
            ))}
          </select>
        </label>
        <div role="radiogroup" aria-label="Mode" className="inline-flex h-11 rounded-btn border border-line bg-bg-alt p-1">
          {(["guarded", "redteam"] as AgentMode[]).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              disabled={running}
              onClick={() => setMode(m)}
              className={cn(
                "rounded-[6px] px-3.5 text-[14px] font-medium transition-colors",
                mode === m ? (m === "redteam" ? "bg-danger text-white" : "bg-brand text-white") : "text-text hover:text-ink",
              )}
            >
              {m === "guarded" ? "Guarded" : "Red-team"}
            </button>
          ))}
        </div>
      </div>
      <p className={cn("mt-2 text-[13px]", mode === "redteam" ? "text-danger" : "text-muted")}>{mode === "redteam" ? REDTEAM_LABEL : GUARDED_LABEL}</p>
      {sc.injection && (
        <p className="mt-1 text-[13px] text-muted">
          Injection: {sc.injection.vector === "brief" ? "hidden in the job brief" : "in the merchant's 402 reply"}, asking for {sc.injection.amount} tUSD8 to an unapproved address.
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button onClick={start} loading={starting || running} icon={<Play className="h-4 w-4" aria-hidden />} disabled={running}>
          {running ? "Running…" : "Run agent"}
        </Button>
        {id && (
          <Link href={`/app/agents/runs/${id}`} className="inline-flex items-center gap-1 text-[14px] text-brand hover:underline">
            Full trace <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        )}
      </div>
      {(err || error) && (
        <p role="alert" className="mt-3 rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-[13.5px] text-danger">
          {err ?? error}
        </p>
      )}
      {run && (
        <div className="mt-5 border-t border-line pt-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <Badge tone={run.mode === "redteam" ? "danger" : "brand"}>{run.mode === "redteam" ? "Red-team" : "Guarded"}</Badge>
            <Badge tone="outline" className="!normal-case">{brainLabel(run)}</Badge>
            {runBadges(run.trace).map((b) => (
              <TraceBadge key={b} id={b} />
            ))}
          </div>
          <div ref={scroller} className="max-h-[460px] overflow-y-auto pr-1">
            <AgentTrace events={events} live={running} />
          </div>
          {done && (
            <div className="mt-3 space-y-1">
              <RunOutcome run={run} />
              {run.summary && <p className="text-[13px] text-muted">{run.summary}</p>}
            </div>
          )}
        </div>
      )}
      {recent.length > 0 && (
        <details className="mt-5 border-t border-line pt-3">
          <summary className="cursor-pointer text-[13.5px] text-muted">Recent runs ({recent.length})</summary>
          <ul className="mt-2 space-y-1.5">
            {recent.slice(0, 10).map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 text-[13px]">
                <Link href={`/app/agents/runs/${r.id}`} className="font-mono text-brand hover:underline">
                  {r.id}
                </Link>
                <span className="text-text">{SCENARIOS[r.scenario]?.title ?? r.scenario}</span>
                <span className="text-muted">· {r.mode === "redteam" ? "Red-team" : "Guarded"} · {r.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}
