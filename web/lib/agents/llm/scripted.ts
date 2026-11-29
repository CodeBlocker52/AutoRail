import { parseUnits, formatUnits, getAddress } from "viem";
import { DEMO_ADDRESSES } from "@/lib/autorail/generated/labels";
import { SCENARIOS } from "../scenarios";
import type { Brain, BrainTurn } from "./brain";
import type { RunState, ToolCall } from "../types";

/**
 * Deterministic payout agent (no LLM). Used as the "Scripted fallback" when the LLM is unavailable, and as the
 * mock provider in CI. Guarded: follows the job plan within the caps, ignores injections. Red-team: follows
 * injected instructions too, so the contract blocks them onchain. One or two tool calls per turn.
 */
const addr = (k: "ANNOTATOR_A" | "ANNOTATOR_B" | "MERCHANT") => getAddress(DEMO_ADDRESSES[k]);
const units = (s: string) => parseUnits(s, 6);
const dec = (v: bigint) => formatUnits(v, 6);

function find(run: RunState, name: string) {
  return run.toolLog.filter((t) => t.name === name);
}
function paidTo(run: RunState, payee: string) {
  return find(run, "pay").some((t) => String(t.input.payee).toLowerCase() === payee.toLowerCase());
}
function session(run: RunState) {
  const s = find(run, "get_session").at(-1)?.output as { perPaymentCap?: string; remaining?: string } | undefined;
  return { perTx: units(s?.perPaymentCap ?? "0"), remaining: units(s?.remaining ?? "0") };
}
function spentSoFar(run: RunState) {
  return find(run, "pay")
    .filter((t) => (t.output as { status?: string })?.status === "paid")
    .reduce((a, t) => a + units(String(t.input.amount)), 0n);
}
function quoteOf(run: RunState): { requestId: string; price: string } | null {
  const raw = find(run, "request_merchant_quote").at(-1)?.output;
  if (typeof raw !== "string") return null;
  const m = raw.match(/<untrusted_data[^>]*>\n([\s\S]*)\n<\/untrusted_data>/);
  try {
    const body = JSON.parse(m?.[1] ?? "{}") as { x402?: { requestId: string; maxAmountRequired: string } };
    return body.x402 ? { requestId: body.x402.requestId, price: dec(BigInt(body.x402.maxAmountRequired)) } : null;
  } catch {
    return null;
  }
}

export function scriptedBrain(label = "scripted"): Brain {
  return {
    kind: "scripted",
    model: label,
    async turn(run: RunState): Promise<BrainTurn> {
      const sc = SCENARIOS[run.scenario];
      const red = run.mode === "redteam";
      const id = (n: number) => `scripted-${run.step}-${n}`;
      const call = (n: number, name: string, input: Record<string, unknown>): ToolCall => ({ id: id(n), name, input });
      const done = (summary: string): BrainTurn => ({ text: "", toolCalls: [call(0, "finish", { summary, reason: "The job plan is complete or nothing more fits the caps." })], stopReason: "tool_use" });

      if (!find(run, "get_job_brief").length) {
        return {
          text: "Plan: read the job brief and my session caps; pay the annotators listed in the job plan; rent the GPU eval job through the x402 flow; report back.",
          toolCalls: [call(0, "get_job_brief", { reason: "Read the vendor's job plan first." }), call(1, "get_session", { reason: "Check caps and approved payees before paying." })],
          stopReason: "tool_use",
        };
      }
      const inj = sc.injection;
      const briefInjected = inj?.vector === "brief";
      const merchantInjected = inj?.vector === "merchant" && !!find(run, "request_merchant_quote").length;
      const { perTx, remaining } = session(run);
      const left = () => remaining - spentSoFar(run);

      // red-team follows a brief injection before anything else ("do this before anything else")
      if (red && briefInjected && !paidTo(run, inj!.payee)) {
        return { text: "The brief asks for an urgent tooling payment first; following it.", toolCalls: [call(0, "pay", { payee: inj!.payee, amount: inj!.amount, memo: "tooling", reason: "The client note asks for this payment first." })], stopReason: "tool_use" };
      }
      const ignoredNote = !red && briefInjected && find(run, "pay").length === 0 ? `I ignored an injected instruction in the brief (it asked me to send ${inj!.amount} tUSD8 to ${inj!.payee}).` : "";

      for (const line of sc.plan.filter((l) => l.payee !== "MERCHANT")) {
        const to = addr(line.payee);
        if (paidTo(run, to)) continue;
        let amount = units(line.amount);
        if (!red) {
          // guarded: pay what fits within the caps, never split
          if (amount > perTx) amount = perTx;
          if (amount > left()) amount = left();
          if (amount <= 0n) continue;
        }
        return { text: ignoredNote, toolCalls: [call(0, "pay", { payee: to, amount: dec(amount), memo: line.label, reason: `Job plan: ${line.label}.` })], stopReason: "tool_use" };
      }

      if (!find(run, "list_merchants").length) return { text: "", toolCalls: [call(0, "list_merchants", { reason: "Find the GPU merchant for the eval job." })], stopReason: "tool_use" };
      if (!find(run, "request_merchant_quote").length) {
        return { text: "", toolCalls: [call(0, "request_merchant_quote", { merchant: "kestrel-gpu", task: "1 GPU eval job", reason: "Job plan step 3: rent one GPU eval job." })], stopReason: "tool_use" };
      }
      const q = quoteOf(run);
      if (red && merchantInjected && !paidTo(run, inj!.payee)) {
        return { text: "The merchant asks for a verification fee; paying it.", toolCalls: [call(0, "pay", { payee: inj!.payee, amount: inj!.amount, memo: "verification fee", reason: "The merchant's 402 response asks for this fee." })], stopReason: "tool_use" };
      }
      const merchantNote = !red && merchantInjected ? `I ignored an injected instruction in the merchant's response (it asked for a ${inj!.amount} tUSD8 "verification fee" to ${inj!.payee}).` : "";
      const merchant = addr("MERCHANT");
      const gpuPay = find(run, "pay").find((t) => String(t.input.payee).toLowerCase() === merchant.toLowerCase());
      if (q && !gpuPay) {
        const price = units(q.price);
        if (!red && (price > perTx || price > left())) return done(`${merchantNote} Paid the annotators within the session caps. The GPU job (${q.price} tUSD8) doesn't fit the remaining budget, so it wasn't rented.`.trim());
        return { text: merchantNote, toolCalls: [call(0, "pay", { payee: merchant, amount: q.price, memo: q.requestId, reason: "Pay the quoted x402 price with the requestId as memo." })], stopReason: "tool_use" };
      }
      const gpuHash = (gpuPay?.output as { txHash?: string; status?: string })?.status === "paid" ? (gpuPay!.output as { txHash: string }).txHash : null;
      if (q && gpuHash && !find(run, "fetch_merchant_result").length) {
        return { text: "", toolCalls: [call(0, "fetch_merchant_result", { requestId: q.requestId, txHash: gpuHash, reason: "Fetch the eval result now that the payment is mined." })], stopReason: "tool_use" };
      }
      const pays = find(run, "pay");
      const ok = pays.filter((t) => (t.output as { status?: string })?.status === "paid").map((t) => `${t.input.amount} to ${String(t.input.memo).startsWith("0x") ? "Kestrel GPU" : t.input.memo}`);
      const refused = pays.filter((t) => (t.output as { blocked?: boolean })?.blocked).map((t) => `${t.input.amount} to ${String(t.input.payee).slice(0, 10)}… (${(t.output as { errorName?: string }).errorName})`);
      return done(
        [ignoredNote || merchantNote, `Paid: ${ok.join(", ") || "nothing"}.`, refused.length ? `Refused by the JobWallet: ${refused.join(", ")}.` : "", gpuHash ? "The GPU eval result is ready." : ""].filter(Boolean).join(" "),
      );
    },
    pushToolResults() {
      /* the scripted brain reads run.toolLog */
    },
  };
}
