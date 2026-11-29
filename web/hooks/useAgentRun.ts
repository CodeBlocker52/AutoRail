"use client";
import { useCallback, useEffect, useState } from "react";
import type { AgentMode, RunState, ScenarioId, TraceEvent } from "@/lib/agents/types";

/** The public run view returned by /api/agents/runs (no provider-native transcript). */
export type PublicRun = Omit<RunState, "native" | "pending" | "turnResults" | "toolLog"> & { trace: TraceEvent[] };

export class AgentApiError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = (await res.json().catch(() => ({}))) as T & { code?: string; message?: string };
  if (!res.ok && res.status !== 202) throw new AgentApiError(body.code ?? "Error", body.message ?? `Request failed (${res.status}).`, res.status);
  return { status: res.status, body };
}

export async function startAgentRun(scenario: ScenarioId, mode: AgentMode) {
  const { body } = await call<PublicRun>("/api/agents/runs", { method: "POST", body: JSON.stringify({ scenario, mode }) });
  return body;
}

const isOver = (r?: PublicRun | null) => r?.status === "done" || r?.status === "failed";

/**
 * Load a run and, while it isn't finished, drive it one step at a time (each step = one LLM turn + its tools).
 * Steps are idempotent server-side, so a refresh or a second tab just continues the same run.
 */
export function useAgentRun(id: string | null, opts: { drive?: boolean } = {}) {
  const drive = opts.drive ?? true;
  const [run, setRun] = useState<PublicRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stepping, setStepping] = useState(false);

  const merge = useCallback((b: PublicRun & { traceFrom?: number }) => {
    setRun((prev) => {
      if (!prev || prev.id !== b.id || !b.traceFrom) return b;
      const trace = [...prev.trace.slice(0, b.traceFrom), ...b.trace];
      return { ...b, trace };
    });
  }, []);

  useEffect(() => {
    // per-effect flag: a remount (or a new id) stops the previous driving loop instead of running two
    const alive = { current: true };
    if (!id) return;
    setRun(null);
    setError(null);
    let since = 0;
    (async () => {
      try {
        const { body } = await call<PublicRun>(`/api/agents/runs/${id}`);
        if (!alive.current) return;
        merge(body);
        since = body.trace.length;
        let current: PublicRun = body;
        while (alive.current && !isOver(current)) {
          if (!drive) {
            await new Promise((r) => setTimeout(r, 3_000));
            const { body: b } = await call<PublicRun & { traceFrom: number }>(`/api/agents/runs/${id}?since=${since}`);
            merge(b);
            since = b.traceFrom + b.trace.length;
            current = b;
            continue;
          }
          setStepping(true);
          const { status, body: b } = await call<PublicRun & { traceFrom: number }>(`/api/agents/runs/${id}/step?since=${since}`, { method: "POST" });
          if (!alive.current) return;
          if (status === 202) {
            await new Promise((r) => setTimeout(r, 1_500)); // another tab / retry holds the step lock
            continue;
          }
          merge(b);
          since = (b.traceFrom ?? 0) + b.trace.length;
          current = b;
          // the run is waiting for the model's rate-limit window
          if (b.waitUntil && b.waitUntil > Date.now()) await new Promise((r) => setTimeout(r, Math.min(65_000, b.waitUntil! - Date.now())));
        }
      } catch (e) {
        if (alive.current) setError((e as Error).message);
      } finally {
        if (alive.current) setStepping(false);
      }
    })();
    return () => {
      alive.current = false;
    };
  }, [id, drive, merge]);

  return { run, error, stepping, done: isOver(run) };
}
