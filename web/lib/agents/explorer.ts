import { AEVUM_EXPLORER_URL, isLiveAevum } from "@/lib/chain/aevum";
/** Explorer link for server-side traces (Aevum only; fork hashes have no explorer). */
export const explorerTxUrl = (hash: string) => (isLiveAevum ? `${AEVUM_EXPLORER_URL}/tx/${hash}` : undefined);
