"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Download, Maximize2, X } from "lucide-react";
import { SCENARIOS } from "@/lib/agents/scenarios";
import { useAgentRun, type PublicRun } from "@/hooks/useAgentRun";
import { Card, CardHeader } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { AgentTrace, TraceBadge, TraceEventRow, runBadges } from "@/components/autorail/AgentTrace";
import { brainLabel, GUARDED_LABEL, REDTEAM_LABEL, RunOutcome } from "@/components/autorail/AiAgentCard";

/** Full-screen, one event at a time. Keys: → / Space next · ← back · Esc exit. */
function Presenter({ run, onClose }: { run: PublicRun; onClose: () => void }) {
  const events = run.trace;
  const [i, setI] = useState(0);
  const next = useCallback(() => setI((v) => Math.min(events.length - 1, v + 1)), [events.length]);
  const prev = useCallback(() => setI((v) => Math.max(0, v - 1)), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        next();
      } else if (e.key === "ArrowLeft") prev();
      else if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const o = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = o;
    };
  }, [next, prev, onClose]);
  const e = events[i];
  return createPortal(
    <div role="dialog" aria-modal aria-label="Presenter mode" className="fixed inset-0 z-[100] flex flex-col bg-bg">
      <div className="flex items-center justify-between border-b border-line px-6 py-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={run.mode === "redteam" ? "danger" : "brand"}>{run.mode === "redteam" ? "Red-team" : "Guarded"}</Badge>
          <span className="text-[15px] text-ink">{SCENARIOS[run.scenario]?.title}</span>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} icon={<X className="h-4 w-4" aria-hidden />}>
          Exit
        </Button>
      </div>
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center overflow-y-auto px-6 py-8">
        <p className="mb-6 font-mono text-[13px] text-muted">
          Event {i + 1} / {events.length}
        </p>
        {e && (
          <ol>
            <TraceEventRow e={e} large />
          </ol>
        )}
      </div>
      <div className="flex items-center justify-between border-t border-line px-6 py-4">
        <Button variant="secondary" size="sm" onClick={prev} disabled={i === 0} icon={<ArrowLeft className="h-4 w-4" aria-hidden />}>
          Back
        </Button>
        <p className="hidden text-[13px] text-muted sm:block">→ next · ← back · Esc exit</p>
        <Button size="sm" onClick={next} disabled={i >= events.length - 1} icon={<ArrowRight className="h-4 w-4" aria-hidden />}>
          Next
        </Button>
      </div>
    </div>,
    document.body,
  );
}

export function AgentRunView({ id }: { id: string }) {
  const { run, error, done } = useAgentRun(id);
  const [present, setPresent] = useState(false);
  if (error && !run) {
    return (
      <Card>
        <p role="alert" className="text-danger">
          {error}
        </p>
        <Link href="/app/agents" className="mt-3 inline-block text-brand hover:underline">
          ← Agents
        </Link>
      </Card>
    );
  }
  const sc = run ? SCENARIOS[run.scenario] : null;
  const u = run?.usage;
  return (
    <div className="space-y-6">
      <Link href="/app/agents" className="inline-flex items-center gap-1 text-[14px] text-brand hover:underline">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden /> Agents
      </Link>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <CardHeader
            eyebrow={`AI agent run · ${id}`}
            title={sc?.title ?? "Loading…"}
            as="h2"
            action={
              run && (
                <div className="flex flex-wrap justify-end gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setPresent(true)} disabled={!run.trace.length} icon={<Maximize2 className="h-4 w-4" aria-hidden />} aria-label="Presenter mode">
                    <span className="hidden sm:inline">Present</span>
                  </Button>
                  <a
                    href={`/api/agents/runs/${id}?format=json`}
                    download
                    aria-label="Export trace as JSON"
                    className="inline-flex h-9 items-center gap-2 rounded-btn border border-line bg-surface px-3.5 text-[14px] text-ink hover:border-brand-line"
                  >
                    <Download className="h-4 w-4" aria-hidden /> <span className="hidden sm:inline">JSON</span>
                  </a>
                </div>
              )
            }
          />
          {run ? (
            <>
              <div className="mb-2 flex flex-wrap gap-2">
                <Badge tone={run.mode === "redteam" ? "danger" : "brand"}>{run.mode === "redteam" ? "Red-team" : "Guarded"}</Badge>
                <Badge tone="outline" className="!normal-case">{brainLabel(run)}</Badge>
                {runBadges(run.trace).map((b) => (
                  <TraceBadge key={b} id={b} />
                ))}
              </div>
              <p className={run.mode === "redteam" ? "mb-5 text-[13px] text-danger" : "mb-5 text-[13px] text-muted"}>{run.mode === "redteam" ? REDTEAM_LABEL : GUARDED_LABEL}</p>
              <AgentTrace events={run.trace} live={!done && !error} />
              {error && (
                <p role="alert" className="mt-4 text-[13.5px] text-danger">
                  {error}
                </p>
              )}
            </>
          ) : (
            <SkeletonRows rows={8} />
          )}
        </Card>
        <div className="min-w-0 space-y-6 lg:sticky lg:top-24 lg:self-start">
          {run && (
            <Card>
              <CardHeader title="Run" eyebrow="Summary" as="h3" />
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13.5px]">
                <dt className="text-muted">Status</dt>
                <dd className="text-ink">{run.status}</dd>
                <dt className="text-muted">Brain</dt>
                <dd className="break-words text-ink">{brainLabel(run)}</dd>
                {run.provider && run.brain === "scripted" && run.fallbackReason && (
                  <>
                    <dt className="text-muted">Provider</dt>
                    <dd className="break-words text-text">{run.provider}</dd>
                  </>
                )}
                {run.fallbackReason && (
                  <>
                    <dt className="text-muted">Fallback</dt>
                    <dd className="break-words text-text">{run.fallbackReason}</dd>
                  </>
                )}
                <dt className="text-muted">Prompt</dt>
                <dd className="font-mono text-[12.5px] text-ink">{run.promptId}</dd>
                <dt className="text-muted">Steps</dt>
                <dd className="text-ink">
                  {run.step} / {run.maxSteps}
                </dd>
                {u && u.calls > 0 && (
                  <>
                    <dt className="text-muted">LLM</dt>
                    <dd className="text-ink">
                      {u.calls} calls · {u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens} in / {u.outputTokens} out tokens
                      {u.costUsd != null ? ` · $${u.costUsd.toFixed(4)}` : ""}
                    </dd>
                  </>
                )}
                {run.jobWallet && (
                  <>
                    <dt className="text-muted">JobWallet</dt>
                    <dd className="break-all font-mono text-[12px] text-ink">{run.jobWallet}</dd>
                  </>
                )}
              </dl>
              {done && (
                <div className="mt-4 space-y-1 border-t border-line pt-3">
                  <RunOutcome run={run} />
                  {run.summary && <p className="text-[13px] text-muted">{run.summary}</p>}
                </div>
              )}
              {run.waitUntil && run.waitUntil > Date.now() && !done && <p className="mt-3 text-[13px] text-warning">Waiting for the model&apos;s rate-limit window…</p>}
            </Card>
          )}
          {sc && (
            <Card>
              <CardHeader title="Job brief" eyebrow="Untrusted input" as="h3" />
              <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-text">{sc.brief}</pre>
              <p className="mt-3 text-[12.5px] text-muted">
                Session: ≤{sc.session.perTxCap} per payment, ≤{sc.session.totalCap} total, {sc.session.ttlSeconds / 60} min. Approved payees: Annotator A, Annotator B, Kestrel GPU.
              </p>
            </Card>
          )}
        </div>
      </div>
      {present && run && <Presenter run={run} onClose={() => setPresent(false)} />}
    </div>
  );
}
