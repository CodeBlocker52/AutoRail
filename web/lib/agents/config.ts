/** LLM + agent configuration (no SDK imports, so /api/health can read it cheaply). Never exposes keys. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(v) && v >= 0 ? v : fallback;
};

/** Host of an OpenAI-compatible endpoint (e.g. api.groq.com), or null for api.openai.com. Never includes credentials. */
export function llmBaseHost(): string | null {
  const u = process.env.LLM_BASE_URL;
  if (!u) return null;
  try {
    return new URL(u).host;
  } catch {
    return "invalid LLM_BASE_URL";
  }
}

export function llmConfig() {
  const provider = (process.env.LLM_PROVIDER || "anthropic").toLowerCase();
  const model = process.env.LLM_MODEL || (provider === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : "");
  const geminiEndpoint = /generativelanguage\.googleapis\.com/.test(process.env.LLM_BASE_URL ?? "");
  const configured =
    provider === "mock" ? true : provider === "openai" ? !!process.env[geminiEndpoint ? "GEMINI_API_KEY" : "OPENAI_API_KEY"] && !!model : !!process.env.ANTHROPIC_API_KEY;
  const host = provider === "openai" ? llmBaseHost() : null;
  /** human label: "Anthropic", "OpenAI", "Groq (OpenAI-compatible)", "mock" */
  const label =
    provider === "mock" ? "mock" : provider === "anthropic" ? "Anthropic" : host ? `${host.includes("groq") ? "Groq" : host.includes("generativelanguage") ? "Google Gemini" : host} (OpenAI-compatible)` : "OpenAI";
  return { provider, model: provider === "mock" ? "scripted-mock" : model, configured, baseHost: host, label };
}

/**
 * Client-side LLM budget per minute, shared across instances through the store. Free tiers (e.g. Groq) limit both
 * requests and tokens per minute; when the next call wouldn't fit, the step waits instead of calling.
 * LLM_RPM default 25; LLM_TPM default 0 = no token limit (set ~7000 for Groq's 8k TPM free tier).
 */
export const llmLimits = () => ({ rpm: num("LLM_RPM", 25), tpm: num("LLM_TPM", 0) });

export const agentMaxSteps = () => Math.max(1, Math.min(30, Number(process.env.AGENT_MAX_STEPS) || 12));
export const agentSubmitBlocked = () => process.env.AGENT_SUBMIT_BLOCKED !== "false";

/**
 * Eval-only LLM profiles (OpenAI-compatible endpoints), so evals don't spend the production provider's quota.
 * Enabled ONLY when AGENT_EVAL_PROFILES lists them (the local eval server); production never sets it, so a run can't
 * pick a profile there. Keys are referenced by env-var NAME; the value never leaves the server.
 */
export interface EvalProfile {
  id: string;
  label: string;
  baseURL: string;
  keyEnv: "OPENAI_API_KEY" | "GEMINI_API_KEY";
  model: string;
  /** per-minute budget for this profile (separate quota from production) */
  rpm: number;
  tpm: number;
}
export function evalProfiles(): Record<string, EvalProfile> {
  const groq = "https://api.groq.com/openai/v1";
  return {
    gemini: {
      id: "gemini",
      label: "Google Gemini (OpenAI-compatible)",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
      keyEnv: "GEMINI_API_KEY",
      model: process.env.EVAL_GEMINI_MODEL || "gemini-3-flash-preview",
      rpm: num("EVAL_GEMINI_RPM", 8),
      tpm: 0,
    },
    "groq-20b": { id: "groq-20b", label: "Groq (OpenAI-compatible)", baseURL: groq, keyEnv: "OPENAI_API_KEY", model: "openai/gpt-oss-20b", rpm: 25, tpm: 7000 },
    "groq-qwen": { id: "groq-qwen", label: "Groq (OpenAI-compatible)", baseURL: groq, keyEnv: "OPENAI_API_KEY", model: "qwen/qwen3.8-27b", rpm: 25, tpm: 5500 },
  };
}
/** profiles this server allows (AGENT_EVAL_PROFILES=gemini,groq-20b,…); empty in production */
export function enabledEvalProfiles(): EvalProfile[] {
  const all = evalProfiles();
  return (process.env.AGENT_EVAL_PROFILES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((id) => all[id] && !!process.env[all[id].keyEnv])
    .map((id) => all[id]);
}
