/**
 * One-time setup of the dedicated "Agent Pool" seller on Aevum (RUN LOCALLY; keys from contracts/.env).
 *   pnpm ops:setup-agent-pool-seller            # dry run
 *   pnpm ops:setup-agent-pool-seller --execute
 * 1. tQDAY for gas from the DEPLOYER (to 0.2) · 2. register its ERC-8004 agent card · 3. Seller role through the
 * app's normal onboarding (/api/onboard on --app, default production: the roles operator assigns it).
 * Then add AGENT_POOL_SELLER_PRIVATE_KEY to Vercel (Sensitive).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, decodeEventLog, formatEther, http, parseEther, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { autorailRolesAbi, identityRegistryAbi } from "../../lib/autorail/generated/abis";
import { DEPLOYMENTS } from "../../lib/autorail/generated/deployments";
import { aevumTestnet } from "../../lib/chain/aevum";

const args = process.argv.slice(2);
const EXECUTE = args.includes("--execute");
const APP = (args.includes("--app") ? args[args.indexOf("--app") + 1] : "https://autorail-qday.vercel.app").replace(/\/$/, "");
const env = readFileSync(join(__dirname, "../../../contracts/.env"), "utf8");
const pk = (n: string) => {
  const v = env.match(new RegExp(`^${n}=["']?(0x)?([0-9a-fA-F]{64})`, "m"))?.[2];
  if (!v) throw new Error(`${n} missing in contracts/.env`);
  return privateKeyToAccount(`0x${v}` as Hex);
};
const seller = pk("AGENT_POOL_SELLER_PRIVATE_KEY");
const deployer = (() => {
  try {
    return pk("DEPLOYER_PRIVATE_KEY");
  } catch {
    return pk("PRIVATE_KEY");
  }
})();
const d = DEPLOYMENTS[44005];
const C = d.contracts as Record<string, Address>;
const pc = createPublicClient({ chain: aevumTestnet, transport: http(process.env.AUTORAIL_RPC_URL || aevumTestnet.rpcUrls.default.http[0]) });
const tx = (h: Hex) => `https://explorer-test.qday.info/tx/${h}`;

async function main() {
  console.log(`Agent Pool seller ${seller.address} on Aevum · onboarding via ${APP} · ${EXECUTE ? "EXECUTING" : "DRY RUN"}`);
  // 1 · gas
  const bal = await pc.getBalance({ address: seller.address });
  console.log(`  tQDAY ${formatEther(bal)}`);
  if (bal < parseEther("0.1")) {
    const amt = parseEther("0.2") - bal;
    console.log(`  deployer → pool seller ${formatEther(amt)} tQDAY`);
    if (EXECUTE) {
      const h = await createWalletClient({ account: deployer, chain: aevumTestnet, transport: http() }).sendTransaction({ to: seller.address, value: amt, type: "legacy" });
      await pc.waitForTransactionReceipt({ hash: h });
      console.log(`    ${tx(h)}`);
    }
  }
  // 2 · ERC-8004 identity + 3 · Seller role
  const [isSeller, sellerId] = (await pc.readContract({ address: C.roles, abi: autorailRolesAbi, functionName: "isAgent", args: [seller.address, 1] })) as [boolean, bigint];
  if (isSeller) return console.log(`  already a Seller: agent #${sellerId}. Done.`);
  const card = `data:application/json;base64,${Buffer.from(JSON.stringify({ type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name: "Autorail Agent Pool", description: "Dedicated seller for the Autorail AI payout-agent pool (testnet demo).", services: [], autorail: { role: "seller", pool: true } })).toString("base64")}`;
  console.log("  register ERC-8004 agent 'Autorail Agent Pool'");
  if (!EXECUTE) return console.log("  onboard as vendor via /api/onboard (Seller role)\nDry run: pass --execute.");
  const w = createWalletClient({ account: seller, chain: aevumTestnet, transport: http() });
  const h = await w.writeContract({ address: C.identity, abi: identityRegistryAbi as unknown as Abi, functionName: "register", args: [card], type: "legacy" } as never);
  const rc = await pc.waitForTransactionReceipt({ hash: h });
  let agentId: bigint | null = null;
  for (const l of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: identityRegistryAbi as unknown as Abi, data: l.data, topics: l.topics }) as { eventName: string; args: { agentId?: bigint } };
      if (ev.eventName === "Registered") agentId = ev.args.agentId ?? null;
    } catch {
      /* other */
    }
  }
  if (agentId === null) throw new Error("no Registered event");
  console.log(`    agent #${agentId} ${tx(h)}`);
  const issuedAt = new Date().toISOString();
  const q = new URLSearchParams({ address: seller.address, agentId: String(agentId), role: "vendor", issuedAt });
  const m = (await (await fetch(`${APP}/api/onboard?${q}`)).json()) as { message?: string };
  if (!m.message) throw new Error(`onboard challenge failed: ${JSON.stringify(m)}`);
  const signature = await seller.signMessage({ message: m.message });
  const res = await fetch(`${APP}/api/onboard`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: seller.address, agentId: String(agentId), role: "vendor", issuedAt, signature }) });
  const body = (await res.json()) as { txHashes?: Hex[]; message?: string };
  if (!res.ok) throw new Error(`onboard failed ${res.status}: ${body.message}`);
  console.log(`  Seller role assigned: ${(body.txHashes ?? []).map(tx).join(" ")}`);
}

main().catch((e) => {
  console.error("FATAL", String((e as Error).message ?? e).slice(0, 300));
  process.exit(1);
});
