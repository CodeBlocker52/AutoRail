import { afterEach, describe, expect, it } from "vitest";
import { _resetSecretCache, redact, redactText } from "@/lib/agents/redact";
import { templateExplanation, validateExplanation, type OfferFacts } from "@/lib/agents/explainRules";

describe("redaction", () => {
  const PK = "0x" + "ab".repeat(32);
  afterEach(() => {
    delete process.env.TEST_SELLER_PRIVATE_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    _resetSecretCache();
  });

  it("removes configured secrets (with and without 0x) and key-shaped strings, keeps tx hashes", () => {
    process.env.TEST_SELLER_PRIVATE_KEY = PK;
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-" + "x".repeat(40);
    _resetSecretCache();
    const txHash = "0x" + "cd".repeat(32);
    const out = redactText(`key ${PK} bare ${PK.slice(2)} anth ${process.env.ANTHROPIC_API_KEY} tx ${txHash} SELLER_PRIVATE_KEY=deadbeef Bearer abcdefghijklmnopqrstuvwxyz`);
    expect(out).not.toContain(PK.slice(2));
    expect(out).not.toContain("sk-ant-api03");
    expect(out).not.toContain("deadbeef");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(out).toContain(txHash);
  });

  it("walks nested objects and arrays", () => {
    process.env.TEST_SELLER_PRIVATE_KEY = PK;
    _resetSecretCache();
    const v = redact({ a: [{ b: `x ${PK}` }], c: "sk-proj-" + "y".repeat(30), n: 3 });
    expect(JSON.stringify(v)).not.toContain(PK.slice(2));
    expect(JSON.stringify(v)).not.toContain("yyyyyyyy");
    expect(v.n).toBe(3);
  });
});

describe("underwriter explanation validation", () => {
  const facts: OfferFacts = {
    state: "Confirmed",
    band: "B",
    buyerTier: 2,
    credit: { onTime: 3, late: 0, defaults: 0 },
    erc8004: { feedbackCount: 3, average: 100 },
    invoiceAmount: "1.6",
    advanceAmount: "1.28",
    advancePct: 80,
    feePct: 2,
    feeAmount: "0.0256",
    termDays: 60,
    sellerLimit: "5",
    sellerAgentId: 0,
  };

  it("the template passes its own validator", () => {
    expect(validateExplanation(templateExplanation(facts), facts)).toEqual({ ok: true });
  });
  it("accepts 2–3 sentences that only use numbers from the facts", () => {
    const t = "The seller has 3 on-time repayments and the buyer is tier 2, so the offer is band B. The advance is 1.28 tUSD8, 80% of the 1.6 invoice, at a 2% fee over 60 days.";
    expect(validateExplanation(t, facts)).toEqual({ ok: true });
  });
  it("rejects invented numbers", () => {
    const t = "The advance is 1.28 tUSD8 at a 2% fee. Lenders can expect about 12% a year.";
    expect(validateExplanation(t, facts)).toMatchObject({ ok: false, why: expect.stringContaining("12") });
  });
  it("rejects promises and advice", () => {
    expect(validateExplanation("The advance is 1.28 tUSD8. Repayment is guaranteed.", facts).ok).toBe(false);
    expect(validateExplanation("The advance is 1.28 tUSD8. You should deposit more.", facts).ok).toBe(false);
  });
  it("rejects the wrong length", () => {
    expect(validateExplanation("Band B.", facts).ok).toBe(false);
    expect(validateExplanation("A 2% fee. Band B. Tier 2. 60 days.", facts).ok).toBe(false);
  });
});
