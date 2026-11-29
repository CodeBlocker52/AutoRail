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
  const configured = provider === "mock" ? true : provider === "openai" ? !!process.env.OPENAI_API_KEY && !!model : !!process.env.ANTHROPIC_API_KEY;
  const host = provider === "openai" ? llmBaseHost() : null;
  /** human label: "Anthropic", "OpenAI", "Groq (OpenAI-compatible)", "mock" */
  const label =
    provider === "mock" ? "mock" : provider === "anthropic" ? "Anthropic" : host ? `${host.includes("groq") ? "Groq" : host} (OpenAI-compatible)` : "OpenAI";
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
