import { json } from "@/lib/server/http";
import { account } from "@/lib/server/env";
import { TARGET_CHAIN_ID } from "@/lib/chain/aevum";

export const runtime = "nodejs";

/** GET → the payout agent's session-key ADDRESS (public; vendors grant it a session on their JobWallet). Never the key. */
export async function GET() {
  return json({ chainId: TARGET_CHAIN_ID, payoutSessionKey: account("PAYOUT_SESSION_PRIVATE_KEY")?.address ?? null });
}
