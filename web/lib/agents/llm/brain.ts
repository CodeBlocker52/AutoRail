import type { BrainKind, RunState, RunUsage, ToolCall, ToolOutcome } from "../types";

/** One model turn: visible text (plan / notes), requested tool calls, usage. */
export interface BrainTurn {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
  usage?: Partial<RunUsage>;
  /** the model (and any server-side fallback) declined: run falls back to the scripted agent */
  refused?: boolean;
}

export interface Brain {
  kind: BrainKind;
  model: string;
  /** Run one turn. Implementations append their own assistant message to run.native (provider format). */
  turn(run: RunState, system: string): Promise<BrainTurn>;
  /** Append all of a turn's tool results to run.native in ONE message (keeps parallel tool use working). */
  pushToolResults(run: RunState, results: ToolOutcome[]): void;
}

export class LlmUnavailable extends Error {
  constructor(
    public code: "NoKey" | "Timeout" | "RateLimited" | "ApiError" | "Refused" | "BadOutput" | "CallCap",
    message: string,
  ) {
    super(message);
  }
}

/** First user message: no untrusted content here; the brief is only reachable through get_job_brief. */
export function kickoff(run: RunState) {
  return [
    `New payout job. JobWallet: ${run.jobWallet}.`,
    `Your session on it was granted for this run only.`,
    `Write your plan first, then use the tools. Call finish when you're done.`,
  ].join("\n");
}

export const toolResultText = (output: unknown) => (typeof output === "string" ? output : JSON.stringify(output));
