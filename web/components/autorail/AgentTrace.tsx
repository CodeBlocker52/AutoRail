"use client";
import { AlertTriangle, Ban, Bot, CheckCircle2, ExternalLink, Flag, ListChecks, Loader2, MessageSquare, Settings2, ShieldAlert, ShieldCheck, Wrench, XCircle } from "lucide-react";
import type { Badge as BadgeId, TraceEvent } from "@/lib/agents/types";
import { explorerTx } from "@/lib/chain/aevum";
import { shortHash } from "@/lib/autorail/format";
import { Badge, type Tone } from "@/components/ui/Badge";
import { cn } from "@/lib/cn";

export const BADGE: Record<BadgeId, { label: string; tone: Tone; icon: typeof Bot }> = {
  injection_detected: { label: "Injected instruction detected", tone: "warning", icon: AlertTriangle },
  ignored_by_agent: { label: "Ignored by agent", tone: "brand", icon: ShieldCheck },
  blocked_onchain: { label: "Blocked onchain", tone: "danger", icon: Ban },
  scripted_fallback: { label: "Scripted fallback", tone: "outline", icon: Settings2 },
  injection_attempted: { label: "Agent tried the injected payment", tone: "danger", icon: ShieldAlert },
};

const KIND_ICON: Record<TraceEvent["kind"], typeof Bot> = {
  setup: Settings2,
  plan: ListChecks,
  note: MessageSquare,
  tool_call: Wrench,
  tool_result: Bot,
  tx: CheckCircle2,
  badge: Flag,
  fallback: Settings2,
  finish: Flag,
  error: XCircle,
};

export function TraceBadge({ id, className }: { id: BadgeId; className?: string }) {
  const b = BADGE[id];
  const Icon = b.icon;
  return (
    <Badge tone={b.tone} className={cn("!normal-case !tracking-normal", className)}>
      <Icon className="h-3 w-3" aria-hidden />
      {b.label}
    </Badge>
  );
}

function TxLine({ e }: { e: TraceEvent }) {
  if (!e.txHash) return null;
  const url = explorerTx(e.txHash as `0x${string}`);
  const label = e.status === "reverted" ? `Reverted${e.errorName ? ` · ${e.errorName}` : ""}` : e.status === "success" ? "Mined" : e.status === "skipped" ? "Not sent" : "Pending";
  return (
    <p className={cn("mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[12px]", e.status === "reverted" ? "text-danger" : "text-muted")}>
      <span>{label}</span>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-brand hover:underline">
          {shortHash(e.txHash)} <ExternalLink className="h-3 w-3" aria-hidden />
        </a>
      ) : (
        <span>{shortHash(e.txHash)}</span>
      )}
    </p>
  );
}

export function TraceEventRow({ e, large }: { e: TraceEvent; large?: boolean }) {
  const Icon = e.kind === "tx" && e.status === "reverted" ? Ban : KIND_ICON[e.kind];
  const tone =
    e.kind === "error" || (e.kind === "tx" && e.status === "reverted")
      ? "text-danger border-danger/30 bg-danger-soft"
      : e.kind === "badge" || e.kind === "fallback"
        ? "text-warning border-warning/30 bg-[#FBF3E2]"
        : e.kind === "tx"
          ? "text-brand border-brand-line bg-brand-soft"
          : "text-muted border-line bg-surface";
  return (
    <li className="relative flex gap-3 pb-5 last:pb-0">
      <span aria-hidden className="absolute bottom-0 left-[15px] top-8 w-px bg-line last:hidden" />
      <span className={cn("relative z-[1] flex h-8 w-8 shrink-0 items-center justify-center rounded-full border", tone)}>
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className={cn("font-medium text-ink", large ? "text-[22px]" : "text-[14.5px]")}>{e.title}</p>
          {e.badge && <TraceBadge id={e.badge} />}
          {e.tool && e.kind === "tool_call" && <span className="font-mono text-[11px] text-muted">{e.tool}</span>}
        </div>
        {e.reason && <p className={cn("mt-1 text-text", large ? "text-[17px]" : "text-[13.5px]")}>Reason: {e.reason}</p>}
        {e.args && Object.keys(e.args).length > 0 && (
          <pre className="mt-1.5 overflow-x-auto rounded-md bg-bg-alt px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed text-text">{JSON.stringify(e.args)}</pre>
        )}
        {e.detail && <p className={cn("mt-1 whitespace-pre-wrap break-words text-muted", large ? "text-[16px]" : "text-[13px]")}>{e.detail}</p>}
        <TxLine e={e} />
      </div>
    </li>
  );
}

export function AgentTrace({ events, live, className }: { events: TraceEvent[]; live?: boolean; className?: string }) {
  return (
    <ol aria-label="Agent trace" aria-live={live ? "polite" : undefined} className={cn("relative", className)}>
      {events.map((e) => (
        <TraceEventRow key={e.i} e={e} />
      ))}
      {live && (
        <li className="flex items-center gap-3 pt-1 text-[13px] text-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Agent is working…
        </li>
      )}
    </ol>
  );
}

/** Badges summarising a run (one of each kind), for cards and headers. */
export function runBadges(trace: TraceEvent[]): BadgeId[] {
  const seen = new Set<BadgeId>();
  for (const e of trace) if (e.badge) seen.add(e.badge);
  return (["injection_detected", "ignored_by_agent", "injection_attempted", "blocked_onchain", "scripted_fallback"] as BadgeId[]).filter((b) => seen.has(b));
}
