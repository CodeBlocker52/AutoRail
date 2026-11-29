/** LLM + agent configuration (no SDK imports, so /api/health can read it cheaply). Never exposes keys. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";

export function llmConfig() {
  const provider = (process.env.LLM_PROVIDER || "anthropic").toLowerCase();
  const model = process.env.LLM_MODEL || (provider === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : "");
  const configured = provider === "mock" ? true : provider === "openai" ? !!process.env.OPENAI_API_KEY && !!model : !!process.env.ANTHROPIC_API_KEY;
  return { provider, model: provider === "mock" ? "scripted-mock" : model, configured };
}

export const agentMaxSteps = () => Math.max(1, Math.min(30, Number(process.env.AGENT_MAX_STEPS) || 12));
export const agentSubmitBlocked = () => process.env.AGENT_SUBMIT_BLOCKED !== "false";
