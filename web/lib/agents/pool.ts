import "server-only";
import { formatUnits, getAddress, keccak256, parseAbi, parseUnits, toHex, zeroAddress, type Address, type Hash, type Hex } from "viem";
import { creditFacilityAbi, jobWalletAbi, receivableRegistryAbi } from "@/lib/autorail/generated/abis";
import { CONFIRMATION_TYPES } from "@/lib/autorail/tokenDomain";
import { stateName } from "@/lib/autorail/mapping";
import { TARGET_CHAIN_ID } from "@/lib/chain/aevum";
import { requireAccount } from "@/lib/server/env";
import { deployment, publicClient, send, simulate } from "@/lib/server/chain";
import { approvedPayees, OpError, underwrite } from "@/lib/server/ops";
import { store } from "@/lib/server/store";
import type { Scenario } from "./types";

/**
 * The agent pool: ONE long-lived JobWallet funded by an invoice from our demo seller (#0) to our Frontier Lab buyer
 * (#1), used only by AI payout-agent runs. When it runs low it is topped up with a plain tUSD8 transfer (JobWallet
 * balance is just its token balance), never with another advance, so pool usage doesn't pile up outstanding credit on
 * seller #0 or drain the vault. `pnpm ops:topup` refills it from the demo receivers (annotators, merchant), which is
 * where agent payouts land: a closed loop. A new pool invoice is only opened once the old one is repaid/closed. Every run gets its OWN fresh session on it (grantSession bumps the session
 * version and resets `spent`), with tight caps and a 1 h expiry, so a run can't touch any other job's money.
 * Setup happens one transaction per call, so each API step stays far inside Vercel's time limit.
 */
const KEY = () => `agent:pool:${TARGET_CHAIN_ID}`;
const c = () => deployment().contracts as Record<string, Address>;
export const poolInvoice = () => parseUnits(process.env.AGENT_POOL_INVOICE ?? "0.40", 6);
const poolMin = () => parseUnits(process.env.AGENT_POOL_MIN ?? "0.07", 6);
/** top-up per refill (plain tUSD8 transfer from the demo seller wallet; no new advance) */
const poolRefill = () => parseUnits(process.env.AGENT_POOL_REFILL ?? "0.20", 6);
const ERC20 = parseAbi(["function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

interface Pool {
  receivableId: Hex;
  invoiceHash: Hex;
  jobWallet?: Address;
  createdAt: number;
}
export type PoolStep = { ready: true; jobWallet: Address; receivableId: Hex } | { ready: false; title: string; txHash?: Hash };

const getPool = () => store.get<Pool>(KEY());

/** For /api/health and ops:topup: where the pool is and how much it holds. */
export async function poolStatus() {
  const pool = await getPool();
  if (!pool?.jobWallet) return { configured: false as const };
  const client = publicClient();
  const [balance, closed, r] = await Promise.all([
    client.readContract({ address: pool.jobWallet, abi: jobWalletAbi, functionName: "balance" }) as Promise<bigint>,
    client.readContract({ address: pool.jobWallet, abi: jobWalletAbi, functionName: "closed" }) as Promise<boolean>,
    client.readContract({ address: c().registry, abi: receivableRegistryAbi, functionName: "get", args: [pool.receivableId] }) as Promise<{ dueDate: bigint; state: number }>,
  ]);
  const daysToDue = Math.floor((Number(r.dueDate) - Date.now() / 1000) / 86_400);
  return { configured: true as const, jobWallet: pool.jobWallet, receivableId: pool.receivableId, balance: formatUnits(balance, 6), min: formatUnits(poolMin(), 6), closed, state: stateName(r.state), daysToDue, low: balance < poolMin() };
}

/** Advance the pool by at most one transaction. */
export async function poolStep(): Promise<PoolStep> {
  const client = publicClient();
  const seller = requireAccount("SELLER_PRIVATE_KEY");
  let pool = await getPool();
  if (pool?.jobWallet) {
    const [balance, closed] = await Promise.all([
      client.readContract({ address: pool.jobWallet, abi: jobWalletAbi, functionName: "balance" }) as Promise<bigint>,
      client.readContract({ address: pool.jobWallet, abi: jobWalletAbi, functionName: "closed" }) as Promise<boolean>,
    ]);
    if (!closed && balance >= poolMin()) return { ready: true, jobWallet: pool.jobWallet, receivableId: pool.receivableId };
    if (!closed) {
      // low: top up by transfer from the demo seller wallet
      const have = (await client.readContract({ address: deployment().tUSD8, abi: ERC20, functionName: "balanceOf", args: [seller.address] })) as bigint;
      const amount = poolRefill();
      if (have < amount) {
        throw new OpError("PoolLow", `The AI agent pool is low (${formatUnits(balance, 6)} tUSD8) and the demo seller can't top it up. An operator needs to run pnpm ops:topup.`, 503);
      }
      const call = { address: deployment().tUSD8, abi: ERC20, functionName: "transfer", args: [pool.jobWallet, amount] } as const;
      await simulate(seller, call);
      const sent = await send(seller, call);
      if (sent.status !== "success") throw new OpError("PoolRefillFailed", "Topping up the agent pool reverted.", 500, sent.hash);
      return { ready: false, title: `Agent pool topped up: ${formatUnits(amount, 6)} tUSD8 transferred from the demo seller (no new advance)`, txHash: sent.hash };
    }
    pool = null; // repaid / closed: open a new pool invoice
  }
  if (!pool) {
    const invoiceHash = keccak256(toHex(`AUTORAIL-AGENT-POOL:${TARGET_CHAIN_ID}:${Date.now()}`));
    const call = {
      address: c().registry,
      abi: receivableRegistryAbi,
      functionName: "create",
      args: [invoiceHash, BigInt(deployment().agents["frontier-lab"]), poolInvoice(), BigInt(Math.floor(Date.now() / 1000) + 60 * 86_400)],
    } as const;
    await simulate(seller, call);
    const sent = await send(seller, call);
    if (sent.status !== "success") throw new OpError(sent.errorName ?? "Reverted", "Creating the agent-pool invoice reverted.", 500, sent.hash);
    const receivableId = (await client.readContract({ address: c().registry, abi: receivableRegistryAbi, functionName: "computeId", args: [seller.address, invoiceHash] })) as Hex;
    await store.set(KEY(), { receivableId, invoiceHash, createdAt: Date.now() } satisfies Pool);
    return { ready: false, title: `Agent pool: invoice ${formatUnits(poolInvoice(), 6)} tUSD8 created (demo seller → Frontier Lab)`, txHash: sent.hash };
  }
  const r = (await client.readContract({ address: c().registry, abi: receivableRegistryAbi, functionName: "get", args: [pool.receivableId] })) as {
    invoiceHash: Hex;
    seller: Address;
    amount: bigint;
    dueDate: bigint;
    state: number;
  };
  const st = stateName(r.state);
  if (st === "Created") {
    // our Frontier Lab buyer agent confirms (EIP-712); the seller submits
    const buyer = requireAccount("BUYER_PRIVATE_KEY");
    const nonce = (await client.readContract({ address: c().registry, abi: receivableRegistryAbi, functionName: "nonces", args: [buyer.address] })) as bigint;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const sig = await buyer.signTypedData({
      domain: { name: "Autorail ReceivableRegistry", version: "1", chainId: TARGET_CHAIN_ID, verifyingContract: c().registry },
      types: CONFIRMATION_TYPES,
      primaryType: "Confirmation",
      message: { id: pool.receivableId, invoiceHash: r.invoiceHash, seller: r.seller, buyer: buyer.address, amount: r.amount, dueDate: r.dueDate, payee: c().router, nonce, deadline },
    });
    const call = { address: c().registry, abi: receivableRegistryAbi, functionName: "confirm", args: [pool.receivableId, buyer.address, c().router, deadline, sig] } as const;
    await simulate(seller, call);
    const sent = await send(seller, call);
    return { ready: false, title: "Agent pool: Frontier Lab confirmed the invoice (EIP-712)", txHash: sent.hash };
  }
  if (st === "Confirmed") {
    const q = await underwrite(pool.receivableId, 7_500);
    const call = { address: c().facility, abi: creditFacilityAbi, functionName: "fund", args: [q.offer, q.signature] } as const;
    await simulate(seller, call);
    const sent = await send(seller, call);
    const adv = (await client.readContract({ address: c().facility, abi: creditFacilityAbi, functionName: "advanceOf", args: [pool.receivableId] })) as { jobWallet: Address };
    if (adv.jobWallet === zeroAddress) throw new OpError("NotFunded", "The agent-pool advance didn't fund a JobWallet.", 500, sent.hash);
    await store.set(KEY(), { ...pool, jobWallet: getAddress(adv.jobWallet) } satisfies Pool);
    return { ready: false, title: `Agent pool: advance ${formatUnits(q.offer.advanceAmount, 6)} tUSD8 funded into JobWallet ${adv.jobWallet.slice(0, 10)}…`, txHash: sent.hash };
  }
  // repaid / overdue / defaulted pool: start over
  await store.del(KEY());
  return { ready: false, title: `Agent pool invoice is ${st}; starting a new pool` };
}

/** Grant the payout agent a fresh, tight session for this run only. */
export async function grantRunSession(jobWallet: Address, sc: Scenario) {
  const seller = requireAccount("SELLER_PRIVATE_KEY");
  const payout = requireAccount("PAYOUT_SESSION_PRIVATE_KEY").address;
  const expiry = BigInt(Math.floor(Date.now() / 1000) + sc.session.ttlSeconds);
  const call = {
    address: jobWallet,
    abi: jobWalletAbi,
    functionName: "grantSession",
    args: [payout, expiry, parseUnits(sc.session.perTxCap, 6), parseUnits(sc.session.totalCap, 6), approvedPayees()],
  } as const;
  await simulate(seller, call);
  const sent = await send(seller, call);
  if (sent.status !== "success") throw new OpError(sent.errorName ?? "Reverted", "Granting the run's session reverted.", 500, sent.hash);
  return sent;
}

/** For runs on a caller's own JobWallet (MCP): the session must exist, be live and be tight. */
export async function checkExternalSession(jobWallet: Address) {
  const payout = requireAccount("PAYOUT_SESSION_PRIVATE_KEY").address;
  const s = (await publicClient().readContract({ address: jobWallet, abi: jobWalletAbi, functionName: "sessionOf", args: [payout] })) as {
    expiry: bigint;
    exists: boolean;
    revoked: boolean;
    perTxCap: bigint;
    totalCap: bigint;
  };
  const now = Math.floor(Date.now() / 1000);
  if (!s.exists || s.revoked || Number(s.expiry) <= now) throw new OpError("NoSession", "Grant the payout agent a session on this JobWallet first (grant_session).", 409);
  if (s.perTxCap > parseUnits("0.05", 6) || s.totalCap > parseUnits("0.20", 6) || Number(s.expiry) - now > 86_400) {
    throw new OpError("SessionTooWide", "For AI runs the session must be tight: ≤ 0.05 per payment, ≤ 0.20 total, ≤ 24 h.", 409);
  }
}
