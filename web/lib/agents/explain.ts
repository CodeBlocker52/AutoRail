import "server-only";
import { formatUnits, type Address, type Hex } from "viem";
import { autorailRolesAbi, creditFacilityAbi, receivableRegistryAbi, reputationRegistryAbi } from "@/lib/autorail/generated/abis";
import { stateName } from "@/lib/autorail/mapping";
import { buildQuote } from "@/lib/autorail/underwriting";
import { TARGET_CHAIN_ID } from "@/lib/chain/aevum";
import { deployment, publicClient } from "@/lib/server/chain";
import { approvedPayees } from "@/lib/server/ops";
import { store } from "@/lib/server/store";
import { CapError, takeDaily } from "@/lib/server/caps";
import { log } from "@/lib/server/log";
import { llmConfig } from "./config";
import { anthropicText } from "./llm/anthropic";
import { openaiText } from "./llm/openai";
import { LlmUnavailable } from "./llm/brain";
import { record, reserve } from "./llm/throttle";
import { templateExplanation, validateExplanation, type OfferFacts } from "./explainRules";
export type { OfferFacts };

/**
 * LLM underwriter explanation. Pricing stays deterministic (RiskPricing + the underwriter compute band, advance, fee,
 * limit). The model only gets these structured facts and writes 2–3 plain-English sentences for the vendor and the
 * lender. The output is validated: every number must come from the facts, no promises, no advice; otherwise the
 * deterministic template is used. Cached per offer terms in the shared store.
 */
export interface Explanation {
  text: string;
  source: "ai" | "template";
  model?: string;
  reason?: string;
}

const fmt = (v: bigint) => formatUnits(v, 6);
const c = () => deployment().contracts as Record<string, Address>;
const bandOfFee = (bps: number) => (bps <= 150 ? "A" : bps <= 200 ? "B" : bps <= 300 ? "C" : "D");

export async function offerFacts(receivableId: Hex): Promise<OfferFacts | null> {
  const client = publicClient();
  const r = (await client.readContract({ address: c().registry, abi: receivableRegistryAbi, functionName: "get", args: [receivableId] }).catch(() => null)) as
    | { sellerAgentId: bigint; buyerAgentId: bigint; amount: bigint; dueDate: bigint; createdAt: bigint; state: number }
    | null;
  if (!r || r.state === 0) return null;
  const state = stateName(r.state);
  if (state === "Confirmed") {
    const q = await buildQuote(client, { registry: c().registry, facility: c().facility, roles: c().roles, reputation: c().reputation, router: c().router }, receivableId, approvedPayees());
    const credit = (await client.readContract({ address: c().facility, abi: creditFacilityAbi, functionName: "creditOf", args: [r.sellerAgentId] })) as { onTime: number; late: number; defaults: number };
    const fee = (q.offer.advanceAmount * BigInt(q.offer.feeBps) + 9_999n) / 10_000n;
    return {
      state,
      band: q.band,
      buyerTier: q.buyerTier,
      credit: { onTime: Number(credit.onTime), late: Number(credit.late), defaults: Number(credit.defaults) },
      erc8004: { feedbackCount: q.feedbackCount, average: q.feedbackCount ? q.vendorScore : null },
      invoiceAmount: fmt(r.amount),
      advanceAmount: fmt(q.offer.advanceAmount),
      advancePct: Number((q.offer.advanceAmount * 10_000n) / r.amount) / 100,
      feePct: q.offer.feeBps / 100,
      feeAmount: fmt(fee),
      termDays: q.termDays,
      sellerLimit: fmt(q.sellerLimit),
      sellerAgentId: q.sellerAgentId,
    };
  }
  if (state === "Funded" || state === "Repaid" || state === "Overdue") {
    const [adv, credit, tier, summary] = await Promise.all([
      client.readContract({ address: c().facility, abi: creditFacilityAbi, functionName: "advanceOf", args: [receivableId] }) as Promise<{ principal: bigint; fee: bigint; fundedAt: bigint }>,
      client.readContract({ address: c().facility, abi: creditFacilityAbi, functionName: "creditOf", args: [r.sellerAgentId] }) as Promise<{ onTime: number; late: number; defaults: number }>,
      client.readContract({ address: c().roles, abi: autorailRolesAbi, functionName: "buyerTier", args: [r.buyerAgentId] }) as Promise<number>,
      client.readContract({ address: c().reputation, abi: reputationRegistryAbi, functionName: "getSummary", args: [r.sellerAgentId, [c().router, c().facility], "credit", ""] }) as Promise<[bigint, bigint, number]>,
    ]);
    const feeBps = adv.principal > 0n ? Number((adv.fee * 10_000n + adv.principal - 1n) / adv.principal) : 0;
    return {
      state,
      band: bandOfFee(feeBps),
      buyerTier: Number(tier),
      credit: { onTime: Number(credit.onTime), late: Number(credit.late), defaults: Number(credit.defaults) },
      erc8004: { feedbackCount: Number(summary[0]), average: summary[0] > 0n ? Number(summary[1]) : null },
      invoiceAmount: fmt(r.amount),
      advanceAmount: fmt(adv.principal),
      advancePct: Number((adv.principal * 10_000n) / r.amount) / 100,
      feePct: feeBps / 100,
      feeAmount: fmt(adv.fee),
      termDays: Math.max(1, Math.round((Number(r.dueDate) - Number(adv.fundedAt)) / 86_400)),
      sellerLimit: "",
      sellerAgentId: Number(r.sellerAgentId),
    };
  }
  return null;
}

const SYSTEM = `You explain an invoice-advance offer on Autorail (a testnet credit app) to the vendor and the lender.
You get structured facts computed by deterministic onchain pricing rules. Write 2 or 3 plain-English sentences.
Use only numbers that appear in the facts, written the same way (amounts in tUSD8). Don't invent numbers, don't round, don't do arithmetic.
Explain why the offer has this band, advance and fee. No promises, no predictions about repayment, no advice.
Reply with the sentences only.`;

export async function explainOffer(receivableId: Hex): Promise<(Explanation & { facts: OfferFacts }) | null> {
  const facts = await offerFacts(receivableId);
  if (!facts) return null;
  const key = `explain:${TARGET_CHAIN_ID}:${receivableId}:${facts.band}:${facts.advanceAmount}:${facts.feePct}:${facts.state === "Confirmed" ? "offer" : "funded"}`;
  const cached = await store.get<Explanation>(key);
  if (cached) return { ...cached, facts };
  const template: Explanation = { text: templateExplanation(facts), source: "template" };
  const cfg = llmConfig();
  if (cfg.provider === "mock" || !cfg.configured) return { ...template, reason: "LLM not configured", facts };
  let out: Explanation = template;
  try {
    const r = await reserve(store, TARGET_CHAIN_ID, 900);
    if (!r.ok) throw new LlmUnavailable("RateLimited", `waiting for the ${r.why}`);
    await takeDaily(store, TARGET_CHAIN_ID, "llmCalls");
    const user = `Facts (JSON):\n${JSON.stringify(facts, null, 2)}`;
    const res = cfg.provider === "openai" ? await openaiText(SYSTEM, user, cfg.model) : await anthropicText(SYSTEM, user, cfg.model);
    await record(store, TARGET_CHAIN_ID, res.tokens);
    const v = validateExplanation(res.text, facts);
    out = v.ok ? { text: res.text, source: "ai", model: `${cfg.label} · ${res.model}` } : { ...template, reason: `AI text rejected: ${v.why}` };
    if (!v.ok) log("warn", "explain.rejected", { receivableId, why: v.why });
  } catch (e) {
    const msg = e instanceof LlmUnavailable || e instanceof CapError ? e.message : String((e as Error)?.message ?? e).slice(0, 80);
    out = { ...template, reason: `LLM unavailable (${msg.slice(0, 120)})` };
  }
  // cache AI results for 30 days; template fallbacks briefly, so a later AI attempt can replace them
  // (throttled: retry within a minute; other failures: 10 min)
  await store.set(key, out, out.source === "ai" ? 30 * 86_400 : /waiting for the/.test(out.reason ?? "") ? 60 : 600);
  return { ...out, facts };
}
