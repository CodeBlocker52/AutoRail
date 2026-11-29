import type { KV } from "@/lib/server/store";
import { llmLimits } from "../config";

/**
 * Shared per-minute LLM budget (requests and tokens), fixed one-minute windows in the store so every serverless
 * instance agrees. `reserve` takes one request slot if the call fits (by request count and estimated tokens);
 * otherwise it returns how long to wait. `record` adds the real token usage after the call.
 */
const minute = (t = Date.now()) => Math.floor(t / 60_000);
const rKey = (chain: number, m: number) => `llm:rpm:${chain}:${m}`;
const tKey = (chain: number, m: number) => `llm:tpm:${chain}:${m}`;

export type Reservation = { ok: true } | { ok: false; waitMs: number; why: string };

export async function reserve(kv: KV, chainId: number, estTokens: number, now = Date.now()): Promise<Reservation> {
  const { rpm, tpm } = llmLimits();
  const m = minute(now);
  const waitMs = (m + 1) * 60_000 - now + 250;
  if (tpm > 0) {
    const used = Number((await kv.get<number>(tKey(chainId, m))) ?? 0);
    // a single call larger than the whole budget can never fit: let it through rather than wait forever
    if (used > 0 && used + estTokens > tpm) return { ok: false, waitMs, why: `token budget (${used}/${tpm} tokens this minute)` };
  }
  if (rpm > 0) {
    const n = await kv.incr(rKey(chainId, m), 120);
    if (n > rpm) {
      await kv.decr(rKey(chainId, m));
      return { ok: false, waitMs, why: `request budget (${rpm}/min)` };
    }
  }
  return { ok: true };
}

export async function record(kv: KV, chainId: number, tokens: number, now = Date.now()) {
  if (!(tokens > 0) || llmLimits().tpm <= 0) return;
  const k = tKey(chainId, minute(now));
  const cur = Number((await kv.get<number>(k)) ?? 0);
  await kv.set(k, cur + Math.round(tokens), 120);
}
