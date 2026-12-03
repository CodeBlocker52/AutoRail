import { json, fail } from "@/lib/server/http";
import { publicRun, stepRun } from "@/lib/agents/runtime";
import { clientIp, limited } from "@/lib/server/store";

export const runtime = "nodejs";
export const maxDuration = 60;

/** POST → advance the run by one unit (setup tx, or one LLM turn + its tool calls within ~25 s). Idempotent. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (await limited(`agents:step:${clientIp(req)}`, 120, 60)) return json({ code: "RateLimited", message: "Slow down." }, 429);
    const r = await stepRun(id);
    if ("busy" in r) return json({ busy: true, message: "This run is already advancing; poll again in a moment." }, 202);
    return json(publicRun(r.run, r.since));
  } catch (e) {
    return fail(e, "agents.step");
  }
}
