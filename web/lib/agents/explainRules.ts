/** Pure rules for the underwriter explanation: the facts shape, the deterministic template and the validator. */
export interface OfferFacts {
  state: string;
  band: string;
  buyerTier: number;
  credit: { onTime: number; late: number; defaults: number };
  erc8004: { feedbackCount: number; average: number | null };
  invoiceAmount: string;
  advanceAmount: string;
  advancePct: number;
  feePct: number;
  feeAmount: string;
  termDays: number;
  sellerLimit: string;
  sellerAgentId: number;
}

/** The deterministic explanation (also the fallback). */
export function templateExplanation(f: OfferFacts): string {
  const hist = f.credit.onTime + f.credit.late === 0 ? "no repayment history yet" : `${f.credit.onTime} on-time and ${f.credit.late} late repayment${f.credit.onTime + f.credit.late === 1 ? "" : "s"}`;
  const rep = f.erc8004.feedbackCount ? `${f.erc8004.feedbackCount} ERC-8004 feedback entries averaging ${f.erc8004.average}` : "no ERC-8004 feedback yet";
  return `Seller agent #${f.sellerAgentId} has ${hist} and ${rep}; the buyer is tier ${f.buyerTier}, which puts this invoice in band ${f.band}. The advance is ${f.advanceAmount} tUSD8 (${f.advancePct}% of ${f.invoiceAmount}) at a ${f.feePct}% fee (${f.feeAmount} tUSD8) over ${f.termDays} days. Lenders are repaid first when the lab pays.`;
}

// ── validation ──
const BANNED = /\b(guarantee[sd]?|promise[sd]?|risk[- ]free|certain(ly)? (to|be)|will definitely|we recommend|recommend(ed|s)?|you should|should (invest|buy|deposit|lend)|financial advice|advice)\b/i;
function allowedNumbers(f: OfferFacts) {
  const vals = [
    f.buyerTier, f.credit.onTime, f.credit.late, f.credit.defaults, f.erc8004.feedbackCount, f.erc8004.average ?? -1,
    Number(f.invoiceAmount), Number(f.advanceAmount), f.advancePct, f.feePct, Number(f.feeAmount), f.termDays, Number(f.sellerLimit || -1), f.sellerAgentId,
  ];
  return vals.filter((v) => v >= 0);
}
export function validateExplanation(text: string, f: OfferFacts): { ok: true } | { ok: false; why: string } {
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 0);
  if (sentences.length < 2 || sentences.length > 3) return { ok: false, why: `expected 2–3 sentences, got ${sentences.length}` };
  if (BANNED.test(text)) return { ok: false, why: "contains a promise or advice" };
  const scrubbed = text.replace(/ERC-?8004/gi, "").replace(/\b(tUSD8|tQDAY|EIP-?\d+|x402)\b/gi, "").replace(/#(\d+)/g, " $1 ");
  const nums = scrubbed.match(/\d+(?:\.\d+)?/g) ?? [];
  const allowed = allowedNumbers(f);
  for (const n of nums) {
    const v = Number(n);
    if (!allowed.some((a) => Math.abs(a - v) < 1e-9)) return { ok: false, why: `number ${n} is not in the facts` };
  }
  return { ok: true };
}

