import { json, fail } from "@/lib/server/http";
import { createRun, publicRun, recentRuns } from "@/lib/agents/runtime";
import { isScenarioId } from "@/lib/agents/scenarios";
import { clientIp, limited } from "@/lib/server/store";

export const runtime = "nodejs";
export const maxDuration = 30;

/** POST { scenario, mode: "guarded" | "redteam", jobWallet? } → a new AI payout-agent run (then call /step until done). */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { scenario?: unknown; mode?: unknown; jobWallet?: unknown; profile?: unknown };
    if (!isScenarioId(b.scenario) || (b.mode !== "guarded" && b.mode !== "redteam")) {
      return json({ code: "BadRequest", message: "scenario (clean | brief-injection | tool-injection | over-budget) and mode (guarded | redteam) are required." }, 400);
    }
    if (b.jobWallet !== undefined && typeof b.jobWallet !== "string") return json({ code: "BadRequest", message: "jobWallet must be an address." }, 400);
    if (b.profile !== undefined && typeof b.profile !== "string") return json({ code: "BadRequest", message: "profile must be a string." }, 400);
    // `profile` (eval-only LLM profile) is honoured only where AGENT_EVAL_PROFILES enables it; production rejects it
    const run = await createRun({ scenario: b.scenario, mode: b.mode, ip: clientIp(req), jobWallet: b.jobWallet as string | undefined, profile: b.profile as string | undefined });
    return json(publicRun(run));
  } catch (e) {
    return fail(e, "agents.create");
  }
}

/** GET → the most recent runs (summaries). */
export async function GET(req: Request) {
  try {
    if (await limited(`agents:list:${clientIp(req)}`, 60, 60)) return json({ code: "RateLimited", message: "Slow down." }, 429);
    return json({ runs: await recentRuns(10) });
  } catch (e) {
    return fail(e, "agents.list");
  }
}
