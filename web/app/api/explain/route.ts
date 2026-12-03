import { json, fail, isHex32 } from "@/lib/server/http";
import { explainOffer } from "@/lib/agents/explain";
import { clientIp, limited } from "@/lib/server/store";

export const runtime = "nodejs";
export const maxDuration = 30;

/** GET ?receivableId= → { text, source: "ai" | "template", facts }: the underwriter's offer explained in plain English. */
export async function GET(req: Request) {
  try {
    const id = new URL(req.url).searchParams.get("receivableId");
    if (!isHex32(id)) return json({ code: "BadRequest", message: "receivableId must be a bytes32 hex string." }, 400);
    if (await limited(`explain:${clientIp(req)}`, 30, 60)) return json({ code: "RateLimited", message: "Slow down." }, 429);
    const r = await explainOffer(id);
    return r ? json(r) : json({ code: "NotFound", message: "No offer or advance for this invoice yet." }, 404);
  } catch (e) {
    return fail(e, "explain");
  }
}
