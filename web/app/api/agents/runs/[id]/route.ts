import { json, fail } from "@/lib/server/http";
import { getRun, publicRun } from "@/lib/agents/runtime";

export const runtime = "nodejs";

/** GET → the run and its trace (?since=N for new events only; ?format=json to download the trace). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const run = await getRun(id);
    if (!run) return json({ code: "UnknownRun", message: "Unknown or expired run (traces are kept 30 days)." }, 404);
    const url = new URL(req.url);
    if (url.searchParams.get("format") === "json") {
      const res = json(publicRun(run));
      res.headers.set("content-disposition", `attachment; filename="autorail-agent-run-${id}.json"`);
      return res;
    }
    return json(publicRun(run, Math.max(0, Number(url.searchParams.get("since") ?? 0) || 0)));
  } catch (e) {
    return fail(e, "agents.get");
  }
}
