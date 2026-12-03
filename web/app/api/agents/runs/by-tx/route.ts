import { json, fail } from "@/lib/server/http";
import { runsForTx } from "@/lib/agents/runtime";

export const runtime = "nodejs";

/** GET ?hashes=0x…,0x… → { [txHash]: runId } for payments made by AI agent runs (Audit links). */
export async function GET(req: Request) {
  try {
    const hashes = (new URL(req.url).searchParams.get("hashes") ?? "").split(",").filter((h) => /^0x[0-9a-fA-F]{64}$/.test(h));
    return json({ runs: await runsForTx(hashes) });
  } catch (e) {
    return fail(e, "agents.bytx");
  }
}
