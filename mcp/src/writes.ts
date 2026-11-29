/**
 * Autorail MCP write tools (stdio only). Signed locally with AUTORAIL_MCP_VENDOR_KEY — the key never leaves this
 * process and is never put in a tool result.
 *
 * Guardrails on every write:
 *  - chain 44005 (Aevum testnet) only; the RPC's chain id is checked before anything is signed
 *  - amount caps: invoices and advances ≤ 0.20 tUSD8; sessions ≤ 0.05 per payment, ≤ 0.20 total, ≤ 24 h
 *  - dryRun defaults to true: the call is simulated and the plan returned; sending needs `dryRun: false, confirm: true`
 *  - results carry explorer links
 */
import { decodeEventLog, formatUnits, getAddress, isAddress, keccak256, parseUnits, toHex, type Abi, type Address, type Hash, type Hex, type PublicClient, type WalletClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { z } from "zod";
import { creditFacilityAbi, jobWalletAbi, receivableRegistryAbi } from "../../web/lib/autorail/generated/abis.ts";

export const AEVUM_CHAIN_ID = 44005;
export const FORK_CHAIN_ID = 440050;
export const MAX_INVOICE = "0.20";
export const MAX_SESSION_PER_TX = "0.05";
export const MAX_SESSION_TOTAL = "0.20";
export const MAX_SESSION_HOURS = 24;
const EXPLORER = "https://explorer-test.qday.info";
const units = (s: string) => parseUnits(s, 6);
const dec = (v: bigint) => formatUnits(v, 6);

export interface Deployment {
  chainId: number;
  tUSD8: Address;
  contracts: { registry: Address; facility: Address };
  agents: Record<string, number>;
}

export interface WriteDeps {
  pc: PublicClient;
  wallet?: WalletClient;
  account?: PrivateKeyAccount;
  deployment: Deployment;
  /** the Autorail web app (for /api/lab/confirm, /api/underwrite, /api/explain, /api/agents/runs) */
  appUrl: string;
  fetch?: typeof fetch;
  /** fork testing only (AUTORAIL_MCP_ALLOW_FORK=1): also accept chain 440050 */
  allowFork?: boolean;
  /** poll interval for run_payout_agent (tests use 0) */
  pollMs?: number;
  /** how long one run_payout_agent call drives the run before returning (MCP clients time out around 60 s) */
  callBudgetMs?: number;
}

export class GuardError extends Error {}

const amount = (max: string) =>
  z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/, "a decimal tUSD8 amount, e.g. 0.10")
    .refine((s) => units(s) > 0n, "must be > 0")
    .refine((s) => units(s) <= units(max), `capped at ${max} tUSD8 for this MCP server`)
    .describe(`Amount in tUSD8 (≤ ${max}).`);
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "a bytes32 hex string");
const address = z.string().refine((s) => isAddress(s), "a 0x address");
const send = {
  dryRun: z.boolean().default(true).describe("Default true: simulate and return the plan without sending."),
  confirm: z.boolean().default(false).describe("Must be true (with dryRun: false) to sign and send."),
};

export const WRITE_SCHEMAS = {
  create_invoice: z.strictObject({
    invoiceNumber: z.string().min(1).max(40).describe("Your invoice number, e.g. INV-042."),
    amount: amount(MAX_INVOICE),
    dueInDays: z.number().int().min(1).max(90).default(30).describe("Days until the lab pays (1–90)."),
    buyerAgentId: z.number().int().min(0).optional().describe("Buyer agent id (default: Frontier Lab)."),
    ...send,
  }),
  request_offer: z.strictObject({
    receivableId: bytes32.describe("The invoice's receivable id."),
    ...send,
  }),
  fund_invoice: z.strictObject({
    receivableId: bytes32.describe("A lab-confirmed invoice."),
    ...send,
  }),
  grant_session: z.strictObject({
    jobWallet: address.describe("Your JobWallet (from fund_invoice)."),
    key: address.optional().describe("Session key to authorise (default: Autorail's payout agent key from autorail_status)."),
    perTxCap: amount(MAX_SESSION_PER_TX).describe(`Per-payment cap (≤ ${MAX_SESSION_PER_TX}).`),
    totalCap: amount(MAX_SESSION_TOTAL).describe(`Total cap (≤ ${MAX_SESSION_TOTAL}).`),
    ttlHours: z.number().min(0.1).max(MAX_SESSION_HOURS).default(1).describe(`Session lifetime in hours (≤ ${MAX_SESSION_HOURS}).`),
    ...send,
  }),
  revoke_session: z.strictObject({
    jobWallet: address.describe("Your JobWallet."),
    key: address.optional().describe("Session key to revoke (default: Autorail's payout agent key)."),
    ...send,
  }),
  run_payout_agent: z.strictObject({
    scenario: z.enum(["clean", "brief-injection", "tool-injection", "over-budget"]).describe("Which job brief the agent gets."),
    mode: z.enum(["guarded", "redteam"]).default("guarded").describe("guarded (default) or redteam (naive prompt; the contract still blocks it)."),
    jobWallet: address.optional().describe("Run on your own JobWallet + the session you granted (else Autorail's demo pool)."),
    runId: z.string().regex(/^[a-z0-9]{8,40}$/).optional().describe("Continue a run this tool started earlier (a run takes ~1 min; each call drives it for up to ~45 s)."),
    ...send,
  }),
} as const;
export type WriteTool = keyof typeof WRITE_SCHEMAS;

export const WRITE_DESCRIPTIONS: Record<WriteTool, string> = {
  create_invoice: "Create an invoice (receivable) to Frontier Lab from your vendor wallet. Capped at 0.20 tUSD8. Dry run by default.",
  request_offer: "Get the underwriter's advance offer for an invoice, with the plain-English explanation. If the invoice is still Created, asks Frontier Lab to confirm it first (a server transaction: needs dryRun: false, confirm: true).",
  fund_invoice: "Accept the underwriter's offer: submit the signed offer from your vendor wallet; the advance lands in a fresh JobWallet. Advance capped at 0.20 tUSD8. Dry run by default.",
  grant_session: "Grant a capped session key on your JobWallet (≤0.05 per payment, ≤0.20 total, ≤24 h, approved payees only). Default key: Autorail's payout agent. Dry run by default.",
  revoke_session: "Revoke a session key on your JobWallet. Dry run by default.",
  run_payout_agent: "Run the AI payout agent (scenario × mode) on your JobWallet (after grant_session) or the demo pool; returns what it paid, what the contract blocked, tx links and the trace URL. Dry run by default.",
};

const tx = (hash: Hash, chainId: number) => ({ txHash: hash, explorer: chainId === AEVUM_CHAIN_ID ? `${EXPLORER}/tx/${hash}` : null });
const errName = (e: unknown) => {
  const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  const named = m.match(/reverted with the following reason:\s*\n?\s*([A-Za-z0-9_]+)/) ?? m.match(/Error: ([A-Z][A-Za-z0-9_]+)\(/) ?? m.match(/custom error ['"]?([A-Z][A-Za-z0-9_]+)/);
  return named?.[1] ?? m.split("\n")[0].slice(0, 200);
};
const nextStep = "Nothing was sent. Call again with dryRun: false and confirm: true to sign and send.";

export function makeWrites(d: WriteDeps) {
  const f = d.fetch ?? fetch;
  const api = async <T>(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: T }> => {
    const r = await f(`${d.appUrl}${path}`, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
    return { ok: r.ok, status: r.status, body: (await r.json().catch(() => ({}))) as T };
  };

  async function guard() {
    if (!d.account || !d.wallet) throw new GuardError("Write tools are disabled: set AUTORAIL_MCP_VENDOR_KEY (a testnet vendor key) in this MCP server's env.");
    const id = await d.pc.getChainId();
    const ok = id === AEVUM_CHAIN_ID || (d.allowFork && id === FORK_CHAIN_ID);
    if (!ok) throw new GuardError(`Refusing to sign: the RPC is on chain ${id}; this server only acts on Aevum testnet (${AEVUM_CHAIN_ID}).`);
    if (d.deployment.chainId !== id) throw new GuardError(`Deployment is for chain ${d.deployment.chainId}, RPC is ${id}.`);
    return { chainId: id, account: d.account, wallet: d.wallet };
  }

  /** simulate, then (only if confirmed) send and wait */
  async function write(
    call: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] },
    opts: { dryRun: boolean; confirm: boolean },
    plan: Record<string, unknown>,
  ) {
    const g = await guard();
    try {
      await d.pc.simulateContract({ ...call, account: g.account } as never);
    } catch (e) {
      return { sent: false, simulation: `would revert: ${errName(e)}`, plan };
    }
    if (opts.dryRun || !opts.confirm) return { sent: false, dryRun: true, simulation: "ok", plan, next: nextStep };
    const hash = await g.wallet.writeContract({ ...call, account: g.account, chain: null, type: "legacy" } as never);
    const receipt = await d.pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
    return { sent: true, status: receipt.status, ...tx(hash, g.chainId), plan, receipt };
  }

  const events = (receipt: { logs: { address: string; data: Hex; topics: Hex[] }[] }, abi: Abi, at: Address) => {
    const out: { eventName: string; args: Record<string, unknown> }[] = [];
    for (const l of receipt.logs) {
      if (l.address.toLowerCase() !== at.toLowerCase()) continue;
      try {
        out.push(decodeEventLog({ abi, data: l.data, topics: l.topics as [Hex] }) as never);
      } catch {
        /* other event */
      }
    }
    return out;
  };
  const strip = (r: object) => {
    const { receipt: _r, ...rest } = r as { receipt?: unknown } & Record<string, unknown>;
    void _r;
    return rest;
  };

  async function payoutKey(given?: string) {
    if (given) return getAddress(given);
    const r = await api<{ payoutSessionKey?: string }>("/api/agents/payout-key");
    if (r.ok && r.body.payoutSessionKey) return getAddress(r.body.payoutSessionKey);
    throw new GuardError("Couldn't get Autorail's payout agent key; pass `key` explicitly (autorail_status shows it).");
  }

  const tools: { [K in WriteTool]: (input: z.infer<(typeof WRITE_SCHEMAS)[K]>) => Promise<unknown> } = {
    async create_invoice(i) {
      const g = await guard();
      const buyerAgentId = BigInt(i.buyerAgentId ?? d.deployment.agents["frontier-lab"]);
      const amt = units(i.amount);
      const due = BigInt(Math.floor(Date.now() / 1000) + i.dueInDays * 86_400);
      const invoiceHash = keccak256(toHex(JSON.stringify({ invoiceNumber: i.invoiceNumber, amount: i.amount, seller: g.account.address, buyerAgentId: Number(buyerAgentId), due: Number(due) })));
      const plan = { action: "ReceivableRegistry.create", from: g.account.address, invoiceNumber: i.invoiceNumber, amount: i.amount, buyerAgentId: Number(buyerAgentId), dueDate: new Date(Number(due) * 1000).toISOString(), invoiceHash };
      const r = await write({ address: d.deployment.contracts.registry, abi: receivableRegistryAbi as unknown as Abi, functionName: "create", args: [invoiceHash, buyerAgentId, amt, due] }, i, plan);
      if (!("receipt" in r) || !r.receipt) return r;
      const ev = events(r.receipt as never, receivableRegistryAbi as unknown as Abi, d.deployment.contracts.registry).find((e) => e.eventName === "ReceivableCreated");
      return { ...strip(r), receivableId: ev?.args.id, app: `${d.appUrl}/app/invoices/${String(ev?.args.id)}` };
    },

    async request_offer(i) {
      const g = await guard();
      const rec = (await d.pc.readContract({ address: d.deployment.contracts.registry, abi: receivableRegistryAbi, functionName: "get", args: [i.receivableId as Hex] })) as { state: number; seller: Address; amount: bigint };
      if (rec.state === 0) throw new GuardError("Unknown invoice.");
      if (getAddress(rec.seller) !== g.account.address) throw new GuardError("This invoice belongs to another seller.");
      let confirmed: unknown = null;
      if (rec.state === 1) {
        if (i.dryRun || !i.confirm) return { sent: false, dryRun: true, plan: { action: "Ask Frontier Lab (server) to confirm the invoice, then quote" }, next: nextStep };
        const c = await api<{ confirmed?: boolean; txHash?: Hash; message?: string }>("/api/lab/confirm", { method: "POST", body: JSON.stringify({ receivableId: i.receivableId }) });
        if (!c.ok) return { sent: false, error: c.body.message ?? `lab confirm failed (${c.status})` };
        confirmed = c.body.txHash ? tx(c.body.txHash, g.chainId) : c.body;
      }
      const u = await api<{ offer?: { advanceAmount: string; feeBps: number; offerExpiry: string }; band?: string; message?: string }>("/api/underwrite", { method: "POST", body: JSON.stringify({ receivableId: i.receivableId }) });
      if (!u.ok || !u.body.offer) return { error: u.body.message ?? `underwrite failed (${u.status})`, confirmed };
      const ex = await api<{ text?: string; source?: string }>(`/api/explain?receivableId=${i.receivableId}`);
      return {
        confirmed,
        offer: { advanceAmount: dec(BigInt(u.body.offer.advanceAmount)), feePct: u.body.offer.feeBps / 100, band: u.body.band, expires: new Date(Number(u.body.offer.offerExpiry) * 1000).toISOString() },
        explanation: ex.ok ? { text: ex.body.text, label: ex.body.source === "ai" ? "AI explanation · numbers from onchain rules" : "Explanation · numbers from onchain rules" } : null,
        next: "fund_invoice with this receivableId to accept.",
      };
    },

    async fund_invoice(i) {
      await guard();
      const u = await api<{ offer?: { receivableId: Hex; advanceAmount: string; feeBps: number; payees: Address[]; offerExpiry: string; nonce: string }; signature?: Hex; message?: string }>("/api/underwrite", {
        method: "POST",
        body: JSON.stringify({ receivableId: i.receivableId }),
      });
      if (!u.ok || !u.body.offer || !u.body.signature) return { sent: false, error: u.body.message ?? `underwrite failed (${u.status})` };
      const o = u.body.offer;
      const adv = BigInt(o.advanceAmount);
      if (adv > units(MAX_INVOICE)) throw new GuardError(`Advance ${dec(adv)} tUSD8 is over this MCP server's ${MAX_INVOICE} cap.`);
      const offer = { receivableId: o.receivableId, advanceAmount: adv, feeBps: o.feeBps, payees: o.payees, offerExpiry: BigInt(o.offerExpiry), nonce: BigInt(o.nonce) };
      const plan = { action: "CreditFacility.fund", advance: dec(adv), feePct: o.feeBps / 100, payees: o.payees };
      const r = await write({ address: d.deployment.contracts.facility, abi: creditFacilityAbi as unknown as Abi, functionName: "fund", args: [offer, u.body.signature] }, i, plan);
      if (!("receipt" in r) || !r.receipt) return r;
      const ev = events(r.receipt as never, creditFacilityAbi as unknown as Abi, d.deployment.contracts.facility).find((e) => e.eventName === "Funded");
      return { ...strip(r), jobWallet: ev?.args.jobWallet, next: "grant_session on this JobWallet, then run_payout_agent with jobWallet." };
    },

    async grant_session(i) {
      await guard();
      const w = getAddress(i.jobWallet);
      if (units(i.perTxCap) > units(i.totalCap)) throw new GuardError("perTxCap can't exceed totalCap.");
      const key = await payoutKey(i.key);
      const payees = (await d.pc.readContract({ address: w, abi: jobWalletAbi, functionName: "approvedPayees" })) as Address[];
      const expiry = BigInt(Math.floor(Date.now() / 1000 + i.ttlHours * 3600));
      const plan = { action: "JobWallet.grantSession", jobWallet: w, payoutAgentAddress: key, perTxCap: i.perTxCap, totalCap: i.totalCap, expires: new Date(Number(expiry) * 1000).toISOString(), payees };
      return strip(await write({ address: w, abi: jobWalletAbi as unknown as Abi, functionName: "grantSession", args: [key, expiry, units(i.perTxCap), units(i.totalCap), payees] }, i, plan));
    },

    async revoke_session(i) {
      await guard();
      const w = getAddress(i.jobWallet);
      const key = await payoutKey(i.key);
      return strip(await write({ address: w, abi: jobWalletAbi as unknown as Abi, functionName: "revokeSession", args: [key] }, i, { action: "JobWallet.revokeSession", jobWallet: w, payoutAgentAddress: key }));
    },

    async run_payout_agent(i) {
      await guard();
      const plan = { action: "POST /api/agents/runs, then step until done", scenario: i.scenario, mode: i.mode, jobWallet: i.jobWallet ?? "Autorail demo pool" };
      if (i.dryRun || !i.confirm) return { sent: false, dryRun: true, plan, next: nextStep };
      let id = i.runId;
      if (!id) {
        const c = await api<{ id?: string; message?: string; code?: string }>("/api/agents/runs", { method: "POST", body: JSON.stringify({ scenario: i.scenario, mode: i.mode, jobWallet: i.jobWallet }) });
        if (!c.ok || !c.body.id) return { sent: false, error: c.body.message ?? `create failed (${c.status})`, code: c.body.code };
        id = c.body.id;
      }
      type Run = { status: string; brain: string; model: string; provider?: string; fallbackKind?: string; fallbackReason?: string; summary?: string; outcome?: unknown; trace: { kind: string; title: string; txHash?: string; status?: string; errorName?: string; badge?: string }[] };
      const started = Date.now();
      const budget = d.callBudgetMs ?? 45_000;
      let run: Run | null = null;
      while (Date.now() - started < budget) {
        const s = await api<Run & { traceFrom?: number }>(`/api/agents/runs/${id}/step`, { method: "POST" });
        if (s.status === 202) {
          await new Promise((r) => setTimeout(r, d.pollMs ?? 1500));
          continue;
        }
        if (!s.ok) return { error: (s.body as { message?: string }).message ?? `step failed (${s.status})`, runId: id };
        run = s.body;
        if (run.status === "done" || run.status === "failed") break;
        const wait = Number((s.body as { waitUntil?: number }).waitUntil ?? 0) - Date.now();
        if (wait > 0) {
          if (Date.now() + wait - started > budget) break; // tell the caller to continue later
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      // the full trace (the step responses only carry new events)
      const full = await api<Run>(`/api/agents/runs/${id}`);
      if (full.ok) run = full.body;
      const trace: Run["trace"] = run?.trace ?? [];
      const finished = run?.status === "done" || run?.status === "failed";
      const chainId = await d.pc.getChainId();
      return {
        runId: id,
        status: run?.status,
        ...(finished ? {} : { next: `Still running: call run_payout_agent again with runId "${id}" (and dryRun: false, confirm: true) to continue.` }),
        brain: run?.brain === "scripted" && run?.fallbackReason ? `${run.fallbackKind === "rate_limit" ? "Scripted fallback (rate limit)" : "Scripted fallback"}: ${run.fallbackReason}` : `${run?.provider ?? run?.brain} · ${run?.model}`,
        summary: run?.summary,
        outcome: run?.outcome,
        badges: [...new Set(trace.filter((e) => e.badge).map((e) => e.badge))],
        transactions: trace.filter((e) => e.txHash).map((e) => ({ what: e.title, status: e.status, errorName: e.errorName, ...tx(e.txHash as Hash, chainId) })),
        trace: `${d.appUrl}/app/agents/runs/${id}`,
      };
    },
  };
  return tools;
}
