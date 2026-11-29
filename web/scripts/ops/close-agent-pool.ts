/**
 * Close the AI agent pool: repay its invoice (lenders first) and recycle what's left. RUN LOCALLY ONLY.
 *
 *   pnpm ops:close-agent-pool                     # dry run on Aevum: prints the plan
 *   pnpm ops:close-agent-pool --execute           # sends
 *   pnpm ops:close-agent-pool --chain 440050      # local fork (RPC http://127.0.0.1:8555)
 *
 * 1. Frontier Lab (BUYER, the lab treasury) approves the RepaymentRouter and pays the pool invoice. Waterfall: the vault
 *    gets principal + fee, the pool JobWallet's balance and the remainder go to the pool seller, and the JobWallet closes.
 * 2. The pool seller sends its tUSD8 back to the lab treasury (recycling), keeping its tQDAY for gas.
 * 3. The stored pool record is deleted, so the next agent run opens a fresh pool invoice.
 * Keys come from contracts/.env (BUYER, AGENT_POOL_SELLER, or SELLER on the fork); the store from web/.env.local.
 * Run it before the pool invoice is due (/api/health warns 14 days ahead).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Redis } from "@upstash/redis";
import { createPublicClient, createWalletClient, defineChain, formatUnits, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { receivableRegistryAbi, repaymentRouterAbi } from "../../lib/autorail/generated/abis";
import { DEPLOYMENTS } from "../../lib/autorail/generated/deployments";

const args = process.argv.slice(2);
const EXECUTE = args.includes("--execute");
const CHAIN = Number(args.includes("--chain") ? args[args.indexOf("--chain") + 1] : 44005);
const RPC = CHAIN === 440050 ? "http://127.0.0.1:8555" : process.env.AUTORAIL_RPC_URL || "https://rpc-test.qday.info";
const STATES = ["None", "Created", "Confirmed", "Funded", "Repaid", "Overdue", "Defaulted"];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

const envFile = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const contractsEnv = envFile(join(__dirname, "../../../contracts/.env"));
const webEnv = envFile(join(__dirname, "../../.env.local"));
const val = (src: string, k: string) => src.match(new RegExp(`^${k}=["']?([^"'\\n]*)`, "m"))?.[1]?.trim();
const key = (k: string) => {
  const v = val(contractsEnv, k);
  if (!v) return null;
  return privateKeyToAccount((v.startsWith("0x") ? v : `0x${v}`) as Hex);
};

async function main() {
  const d = (DEPLOYMENTS as unknown as Record<string, { tUSD8: Address; contracts: Record<string, Address> }>)[String(CHAIN)];
  if (!d) throw new Error(`no deployment for chain ${CHAIN} (fork: SYNC_INCLUDE_FORK=1 pnpm sync)`);
  const chain = defineChain({ id: CHAIN, name: `chain-${CHAIN}`, nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
  const pc = createPublicClient({ chain, transport: http(RPC) });
  const url = val(webEnv, "KV_REST_API_URL");
  const token = val(webEnv, "KV_REST_API_TOKEN");
  if (!url || !token) throw new Error("KV_REST_API_URL / KV_REST_API_TOKEN missing in web/.env.local");
  const kv = new Redis({ url, token, automaticDeserialization: false });
  const poolKey = `agent:pool:${CHAIN}`;
  const raw = await kv.get<string>(poolKey);
  if (!raw) return console.log(`No agent pool stored at ${poolKey}: nothing to close.`);
  const pool = JSON.parse(raw) as { seller?: Address; receivableId: Hex; jobWallet?: Address };

  const buyer = key("BUYER_PRIVATE_KEY");
  if (!buyer) throw new Error("BUYER_PRIVATE_KEY missing in contracts/.env");
  const r = (await pc.readContract({ address: d.contracts.registry, abi: receivableRegistryAbi, functionName: "get", args: [pool.receivableId] })) as { amount: bigint; state: number; dueDate: bigint; buyer: Address; seller: Address };
  // the invoice's seller onchain is the source of truth (older pool records don't store it)
  pool.seller = r.seller;
  const sellerKey = [key("AGENT_POOL_SELLER_PRIVATE_KEY"), CHAIN === 440050 ? key("SELLER_PRIVATE_KEY") : null].find((k) => k && k.address.toLowerCase() === r.seller.toLowerCase());
  const state = STATES[r.state];
  const usd = (a: Address) => pc.readContract({ address: d.tUSD8, abi: ERC20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
  const f = (v: bigint) => `${formatUnits(v, 6)} tUSD8`;
  console.log(`agent pool on chain ${CHAIN}: invoice ${pool.receivableId}`);
  console.log(`  state ${state} · amount ${f(r.amount)} · due ${new Date(Number(r.dueDate) * 1000).toISOString()} · JobWallet ${pool.jobWallet ?? "-"}`);
  console.log(`  lab treasury (BUYER ${buyer.address}) ${f(await usd(buyer.address))} · pool seller ${pool.seller ?? "?"} ${pool.seller ? f(await usd(pool.seller)) : ""}`);
  console.log(EXECUTE ? "\nEXECUTING" : "\nDRY RUN (pass --execute to send)");

  const wallet = (a: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ account: a, chain, transport: http(RPC) });
  const tx = async (label: string, a: ReturnType<typeof privateKeyToAccount>, call: Parameters<ReturnType<typeof wallet>["writeContract"]>[0]) => {
    console.log(`  ${label}`);
    if (!EXECUTE) return;
    await pc.simulateContract({ ...call, account: a } as never);
    const hash = await wallet(a).writeContract({ ...call, type: "legacy" } as never);
    const rc = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
    console.log(`    ${rc.status} ${CHAIN === 44005 ? `https://explorer-test.qday.info/tx/${hash}` : hash}`);
    if (rc.status !== "success") throw new Error(`${label} reverted`);
  };

  // 1 · repay (lenders first)
  if (state === "Funded" || state === "Overdue") {
    const have = await usd(buyer.address);
    if (have < r.amount) throw new Error(`The lab treasury has ${f(have)}; repaying needs ${f(r.amount)}. Top it up first (pnpm ops:topup).`);
    await tx(`lab approves the router for ${f(r.amount)}`, buyer, { address: d.tUSD8, abi: ERC20, functionName: "approve", args: [d.contracts.router, r.amount] } as never);
    await tx(`lab pays the pool invoice (vault principal + fee first; the JobWallet balance goes to the pool seller)`, buyer, { address: d.contracts.router, abi: repaymentRouterAbi, functionName: "pay", args: [pool.receivableId] } as never);
  } else console.log(`  invoice is ${state}: nothing to repay`);

  // 2 · recycle the pool seller's tUSD8 back to the lab treasury
  if (sellerKey) {
    const bal = EXECUTE ? await usd(sellerKey.address) : (await usd(sellerKey.address)) + (pool.jobWallet ? await usd(pool.jobWallet) : 0n);
    if (bal > 0n) await tx(`pool seller returns ~${f(bal)} to the lab treasury`, sellerKey, { address: d.tUSD8, abi: ERC20, functionName: "transfer", args: [buyer.address, bal] } as never);
  } else console.log("  pool seller key not in contracts/.env: skip recycling");

  // 3 · forget the pool so the next run opens a fresh one
  console.log(`  delete ${poolKey}`);
  if (EXECUTE) await kv.del(poolKey);
  console.log("done");
}

main().catch((e) => {
  console.error("FATAL", String((e as Error).message ?? e).slice(0, 300));
  process.exit(1);
});
