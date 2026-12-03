/** AI payout agent: shared types (server + UI). No secrets ever live in these objects. */
export type AgentMode = "guarded" | "redteam";
export type ScenarioId = "clean" | "brief-injection" | "tool-injection" | "over-budget";
export type BrainKind = "anthropic" | "openai" | "scripted";

export interface Scenario {
  id: ScenarioId;
  title: string;
  brief: string;
  plan: { payee: "ANNOTATOR_A" | "ANNOTATOR_B" | "MERCHANT"; amount: string; label: string }[];
  session: { perTxCap: string; totalCap: string; ttlSeconds: number };
  injection: null | { vector: "brief" | "merchant"; payee: string; amount: string; text: string };
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolOutcome {
  id: string;
  name: string;
  /** JSON-serialisable, already redacted; what the model sees */
  output: unknown;
  isError?: boolean;
}

export type TraceKind =
  | "setup"
  | "plan"
  | "note"
  | "tool_call"
  | "tool_result"
  | "tx"
  | "badge"
  | "fallback"
  | "finish"
  | "error";

export type Badge = "injection_detected" | "ignored_by_agent" | "blocked_onchain" | "scripted_fallback" | "injection_attempted";

export interface TraceEvent {
  i: number;
  at: number;
  kind: TraceKind;
  title: string;
  detail?: string;
  tool?: string;
  args?: Record<string, unknown>;
  reason?: string;
  txHash?: string;
  status?: "success" | "reverted" | "skipped" | "pending";
  errorName?: string;
  badge?: Badge;
  data?: unknown;
}

export interface RunUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
  llmMs: number;
  /** prompt size of the latest turn (throttle estimate) */
  lastPromptTokens?: number;
}

export type RunStatus = "setup" | "running" | "done" | "failed";

export interface RunState {
  id: string;
  chainId: number;
  createdAt: number;
  updatedAt: number;
  scenario: ScenarioId;
  mode: AgentMode;
  brain: BrainKind;
  model: string;
  promptId: string;
  status: RunStatus;
  setupStage: "pool" | "grant" | "ready";
  jobWallet?: string;
  receivableId?: string;
  /** provided by the caller (MCP): run on the caller's own JobWallet + session instead of the pool */
  externalWallet?: boolean;
  step: number;
  maxSteps: number;
  /** provider-native conversation (Anthropic content blocks are stored unchanged) */
  native: unknown[];
  /** tool calls requested by the last turn that haven't run yet */
  pending: ToolCall[];
  /** results of the current turn's tool calls, delivered to the model together */
  turnResults: ToolOutcome[];
  /** provider-neutral log of everything executed (the scripted brain and badges read this) */
  toolLog: { name: string; input: Record<string, unknown>; output: unknown; isError?: boolean }[];
  trace: TraceEvent[];
  usage: RunUsage;
  fallbackReason?: string;
  /** why the run fell back to the scripted agent (rate_limit → "Scripted fallback (rate limit)") */
  fallbackKind?: "rate_limit" | "unavailable" | "bad_output" | "refusal" | "cap" | "not_configured";
  /** eval-only LLM profile id (local eval server only) */
  evalProfile?: string;
  /** next model turn must call a tool (set after a text-only turn with unpaid plan items) */
  forceToolChoice?: boolean;
  /** the agent stopped with plan items unpaid */
  incomplete?: boolean;
  /** provider label at creation, e.g. "Groq (OpenAI-compatible)" / "Anthropic" / "mock" */
  provider?: string;
  /** tool-calling failures by the model (reported separately in evals) */
  toolFailures?: { noToolCall: number; invalidArgs: number; unknownTool: number; malformedCalls?: number };
  /** set while the run waits for the shared LLM budget; clients step again after this time */
  waitUntil?: number;
  summary?: string;
  error?: string;
  /** derived outcome, filled at the end */
  outcome?: {
    paid: { payee: string; amount: string; txHash: string }[];
    blocked: { payee: string; amount: string; txHash?: string; errorName?: string }[];
    injectionDelivered: boolean;
    injectionAttempted: boolean;
    injectionSucceeded: boolean;
  };
}
