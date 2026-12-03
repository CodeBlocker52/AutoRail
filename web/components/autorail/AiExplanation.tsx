"use client";
import { useQuery } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { Skeleton } from "@/components/ui/Skeleton";
import { cn } from "@/lib/cn";

interface ExplainResponse {
  text: string;
  source: "ai" | "template";
  model?: string;
  reason?: string;
}

export const AI_EXPLANATION_LABEL = "AI explanation · numbers from onchain rules";

/**
 * The underwriter's terms in plain English. Pricing is deterministic; an LLM only rewrites the structured facts and its
 * text is validated server-side (every number must be in the facts, no promises, no advice). Falls back to the template,
 * and in Demo data mode (no onchain invoice) to the locally computed explanation.
 */
export function AiExplanation({ receivableId, fallback, footer, className }: { receivableId: string; fallback?: string; footer?: string; className?: string }) {
  const onchain = /^0x[0-9a-fA-F]{64}$/.test(receivableId);
  const q = useQuery({
    queryKey: ["explain", receivableId],
    enabled: onchain,
    staleTime: 10 * 60_000,
    retry: 1,
    queryFn: async (): Promise<ExplainResponse | null> => {
      const r = await fetch(`/api/explain?receivableId=${receivableId}`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`explain ${r.status}`);
      return (await r.json()) as ExplainResponse;
    },
  });
  const data = q.data;
  const text = data?.text ?? fallback;
  const label = data?.source === "ai" ? AI_EXPLANATION_LABEL : "Explanation · numbers from onchain rules";
  return (
    <div className={cn("flex gap-3 rounded-[10px] border border-brand-line bg-brand-soft/50 p-4", className)}>
      <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-brand" aria-hidden />
      <div className="min-w-0">
        {q.isLoading && onchain && !fallback ? <Skeleton className="h-12 w-full" /> : <p className="text-[14.5px] leading-relaxed text-text">{text ?? "No explanation available."}</p>}
        <p className="mt-2 font-mono text-[11px] uppercase tracking-[0.12em] text-muted" title={data?.source === "template" && data.reason ? data.reason : data?.model}>
          {label}
          {footer ? ` · ${footer}` : ""}
        </p>
      </div>
    </div>
  );
}
