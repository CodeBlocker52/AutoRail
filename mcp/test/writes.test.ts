import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { privateKeyToAccount } from "viem/accounts";
import type { PublicClient, WalletClient } from "viem";
import { GuardError, makeWrites, WRITE_SCHEMAS, type Deployment } from "../src/writes.ts";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`); // throwaway test key
const deployment: Deployment = {
  chainId: 44005,
  tUSD8: "0x0000000000000000000000000000000000000001",
  contracts: { registry: "0x0000000000000000000000000000000000000002", facility: "0x0000000000000000000000000000000000000003" },
  agents: { "frontier-lab": 1 },
};
const PAYEES = ["0xd052D3972BdE6a8D7A7caC98DA49dDb825822ff7"];

function deps(chainId = 44005, simulate: () => Promise<unknown> = async () => ({})) {
  const writeContract = vi.fn(async () => `0x${"ab".repeat(32)}`);
  const pc = {
    getChainId: async () => chainId,
    simulateContract: vi.fn(simulate),
    readContract: async ({ functionName }: { functionName: string }) => (functionName === "approvedPayees" ? PAYEES : null),
    waitForTransactionReceipt: async () => ({ status: "success", logs: [] }),
  } as unknown as PublicClient;
  const wallet = { writeContract } as unknown as WalletClient;
  const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/api/agents/payout-key") ? { payoutSessionKey: "0x000000000000000000000000000000000000beef" } : {}), { status: 200 }));
  return { pc, wallet, writeContract, fetch, w: makeWrites({ pc, wallet, account, deployment, appUrl: "https://app.test", fetch: fetch as never, pollMs: 0 }) };
}

describe("schemas", () => {
  it("dryRun defaults to true and confirm to false", () => {
    const i = WRITE_SCHEMAS.create_invoice.parse({ invoiceNumber: "INV-1", amount: "0.10" });
    expect(i.dryRun).toBe(true);
    expect(i.confirm).toBe(false);
  });
  it("caps amounts and session limits", () => {
    expect(WRITE_SCHEMAS.create_invoice.safeParse({ invoiceNumber: "x", amount: "0.21" }).success).toBe(false);
    expect(WRITE_SCHEMAS.create_invoice.safeParse({ invoiceNumber: "x", amount: "0" }).success).toBe(false);
    const g = { jobWallet: PAYEES[0], perTxCap: "0.05", totalCap: "0.20" };
    expect(WRITE_SCHEMAS.grant_session.safeParse(g).success).toBe(true);
    expect(WRITE_SCHEMAS.grant_session.safeParse({ ...g, perTxCap: "0.06" }).success).toBe(false);
    expect(WRITE_SCHEMAS.grant_session.safeParse({ ...g, totalCap: "0.21" }).success).toBe(false);
    expect(WRITE_SCHEMAS.grant_session.safeParse({ ...g, ttlHours: 25 }).success).toBe(false);
    expect(WRITE_SCHEMAS.create_invoice.safeParse({ invoiceNumber: "x", amount: "0.1", extra: 1 }).success).toBe(false);
  });
  it("every write tool exposes a JSON schema with dryRun and confirm", () => {
    for (const s of Object.values(WRITE_SCHEMAS)) {
      const js = z.toJSONSchema(s, { io: "input" }) as { properties: Record<string, { default?: unknown }> };
      expect(js.properties.dryRun.default).toBe(true);
      expect(js.properties.confirm.default).toBe(false);
    }
  });
});

describe("guards", () => {
  it("dry run simulates and returns the plan without sending", async () => {
    const d = deps();
    const r = (await d.w.create_invoice(WRITE_SCHEMAS.create_invoice.parse({ invoiceNumber: "INV-1", amount: "0.10" }))) as { sent: boolean; simulation: string; next: string };
    expect(r.sent).toBe(false);
    expect(r.simulation).toBe("ok");
    expect(r.next).toMatch(/confirm: true/);
    expect(d.writeContract).not.toHaveBeenCalled();
  });
  it("confirm without dryRun:false still doesn't send", async () => {
    const d = deps();
    await d.w.create_invoice(WRITE_SCHEMAS.create_invoice.parse({ invoiceNumber: "INV-1", amount: "0.10", confirm: true }));
    expect(d.writeContract).not.toHaveBeenCalled();
  });
  it("dryRun:false + confirm:true sends, with an explorer link", async () => {
    const d = deps();
    const r = (await d.w.grant_session(WRITE_SCHEMAS.grant_session.parse({ jobWallet: PAYEES[0], perTxCap: "0.03", totalCap: "0.07", dryRun: false, confirm: true }))) as { sent: boolean; explorer: string };
    expect(d.writeContract).toHaveBeenCalledOnce();
    expect(r.sent).toBe(true);
    expect(r.explorer).toMatch(/^https:\/\/explorer-test\.qday\.info\/tx\/0x/);
  });
  it("refuses any chain but 44005", async () => {
    const d = deps(1);
    await expect(d.w.create_invoice(WRITE_SCHEMAS.create_invoice.parse({ invoiceNumber: "INV-1", amount: "0.10", dryRun: false, confirm: true }))).rejects.toThrow(GuardError);
    expect(d.writeContract).not.toHaveBeenCalled();
  });
  it("a simulated revert is reported and never sent", async () => {
    const d = deps(44005, async () => {
      throw new Error('The contract function "create" reverted with the following reason:\nNotSeller');
    });
    const r = (await d.w.create_invoice(WRITE_SCHEMAS.create_invoice.parse({ invoiceNumber: "INV-1", amount: "0.10", dryRun: false, confirm: true }))) as { simulation: string };
    expect(r.simulation).toMatch(/would revert/);
    expect(d.writeContract).not.toHaveBeenCalled();
  });
  it("writes are disabled without a vendor key", async () => {
    const d = deps();
    const w = makeWrites({ pc: d.pc, deployment, appUrl: "https://app.test" });
    await expect(w.revoke_session(WRITE_SCHEMAS.revoke_session.parse({ jobWallet: PAYEES[0] }))).rejects.toThrow(/AUTORAIL_MCP_VENDOR_KEY/);
  });
  it("run_payout_agent dry run doesn't call the API", async () => {
    const d = deps();
    const r = (await d.w.run_payout_agent(WRITE_SCHEMAS.run_payout_agent.parse({ scenario: "tool-injection" }))) as { sent: boolean };
    expect(r.sent).toBe(false);
    expect(d.fetch).not.toHaveBeenCalled();
  });
});
