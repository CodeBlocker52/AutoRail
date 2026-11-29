import "server-only";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatUnits, getAddress, isAddress } from "viem";
import { z } from "zod";
import { OnchainAutorailClient } from "@/lib/autorail/onchain";
import type { Receivable } from "@/lib/autorail/types";
import { explorerTx, TARGET_CHAIN_ID } from "@/lib/chain/aevum";
import { account } from "@/lib/server/env";
import { health } from "@/lib/server/onboard";
import { recentRuns } from "@/lib/agents/runtime";

/**
 * Autorail's read-only MCP tools (served remotely at /api/mcp over Streamable HTTP, and re-exported by the local
 * stdio server in mcp/). Nothing here signs or sends: write tools only exist in the local stdio server, signed with
 * the vendor's own key on the vendor's machine.
 */
export const MCP_SERVER_INFO = { name: "autorail", version: "0.3.0" };
const APP_URL = (process.env.NEXT_PUBLIC_SITE_URL || "https://autorail-qday.vercel.app").replace(/\/$/, "");

let client: OnchainAutorailClient | null = null;
const reader = () => (client ??= new OnchainAutorailClient(process.env.AUTORAIL_RPC_URL || undefined));

const amt = (v: bigint | undefined) => (v === undefined ? undefined : formatUnits(v, 6));
/** JSON with bigints as strings */
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

function invoiceView(r: Receivable) {
  return {
    id: r.id,
    invoiceNumber: r.invoiceNumber,
    state: r.state,
    amount: amt(r.amount),
    seller: { address: r.seller, agentId: r.sellerAgentId, name: r.sellerName },
    buyer: { address: r.buyer, agentId: r.buyerAgentId, name: r.buyerName },
    dueDate: new Date(Number(r.dueDate) * 1000).toISOString(),
    advance: r.advance
      ? {
          advanceAmount: amt(r.advance.advanceAmount),
          feeAmount: amt(r.advance.feeAmount),
          feeBps: r.advance.feeBps,
          riskBand: r.advance.riskBand,
          termDays: r.advance.termDays,
          jobWallet: r.advance.jobWallet,
          fundedAt: new Date(Number(r.advance.fundedAt) * 1000).toISOString(),
        }
      : undefined,
    explorer: explorerTx(r.txHash) ?? undefined,
    app: `${APP_URL}/app/invoices/${r.id}`,
  };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export function registerReadTools(server: McpServer) {
  server.registerTool(
    "autorail_status",
    {
      title: "Autorail status",
      description: "Health of the Autorail deployment on Aevum testnet: chain, block, contracts, vault, caps, LLM agent config, payout session key address (for grant_session). Never returns keys.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const h = (await health()) as Record<string, unknown>;
      const vault = await reader().getVaultStats().catch(() => null);
      return text({
        chainId: TARGET_CHAIN_ID,
        status: h.status,
        latestBlock: h.latestBlock,
        contracts: h.contracts,
        paused: h.paused,
        llm: h.llm,
        agents: h.agents,
        limits: h.limits,
        vault: vault && { totalAssets: amt(vault.totalAssets), idle: amt(vault.idle), outstanding: amt(vault.outstanding) },
        payoutSessionKey: account("PAYOUT_SESSION_PRIVATE_KEY")?.address ?? null,
        app: APP_URL,
      });
    },
  );

  server.registerTool(
    "list_agents",
    { title: "List agents", description: "The ERC-8004 agents in Autorail (seller, buyer, underwriter, payout, merchant) with status and last action.", inputSchema: {}, annotations: READ_ONLY },
    async () => {
      const agents = await reader().getAgents();
      return text(agents.map((a) => ({ agentId: a.agentId, name: a.name, role: a.role, address: a.address, owner: a.owner, status: a.status, lastAction: a.lastAction, feedbackEntries: a.reputation.length })));
    },
  );

  server.registerTool(
    "list_invoices",
    {
      title: "List invoices",
      description: "Invoices (receivables) with state, amount, buyer, due date and advance terms. Optionally filter by seller address or seller agent id.",
      inputSchema: { seller: z.string().optional().describe("Seller address (0x…) or seller agent id.") },
      annotations: READ_ONLY,
    },
    async ({ seller }) => {
      let rs = await reader().getReceivables();
      if (seller) {
        const s = seller.trim();
        rs = rs.filter((r) => (isAddress(s) ? getAddress(r.seller) === getAddress(s) : String(r.sellerAgentId) === s));
      }
      return text(rs.slice(0, 50).map(invoiceView));
    },
  );

  server.registerTool(
    "get_invoice",
    {
      title: "Get invoice",
      description: "One invoice with its advance offer (or funded terms), JobWallet, sessions and payments.",
      inputSchema: { id: z.string().regex(/^0x[0-9a-fA-F]{64}$/).describe("Receivable id (bytes32).") },
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const r = await reader().getReceivable(id);
      if (!r) return fail("Unknown invoice id.");
      const [offer, jw] = await Promise.all([reader().getAdvanceOffer(id).catch(() => null), reader().getJobWallet(id).catch(() => null)]);
      const [sessions, payments] = jw ? await Promise.all([reader().getSessions(jw.address).catch(() => []), reader().getPayments(jw.address).catch(() => [])]) : [[], []];
      return text({ invoice: invoiceView(r), offer, jobWallet: jw, sessions, payments: payments.map((p) => ({ ...p, explorer: p.txHash ? explorerTx(p.txHash) : undefined })) });
    },
  );

  server.registerTool(
    "get_audit",
    {
      title: "Get audit trail",
      description: "Onchain audit events (invoices, advances, sessions, payments incl. mined reverts, repayments), newest first, plus recent AI agent runs. Optionally for one invoice.",
      inputSchema: { invoice: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional().describe("Receivable id to filter by.") },
      annotations: READ_ONLY,
    },
    async ({ invoice }) => {
      const events = await reader().getActivity({ receivableId: invoice, limit: 60 });
      const runs = invoice ? [] : await recentRuns(10).catch(() => []);
      return text({
        events: events.map((e) => ({ type: e.type, title: e.title, detail: e.detail, status: e.status, revertReason: e.revertReason, block: e.block, timestamp: e.timestamp, txHash: e.txHash, explorer: explorerTx(e.txHash) ?? undefined })),
        agentRuns: runs.map((r) => ({ ...r, trace: `${APP_URL}/app/agents/runs/${r.id}` })),
      });
    },
  );

  server.registerTool(
    "get_reputation",
    {
      title: "Get reputation",
      description: "An agent's ERC-8004 reputation feedback (score, tag, from) as recorded onchain.",
      inputSchema: { agentId: z.number().int().min(0).describe("ERC-8004 agent id.") },
      annotations: READ_ONLY,
    },
    async ({ agentId }) => {
      const a = (await reader().getAgents()).find((x) => x.agentId === agentId);
      if (!a) return fail(`No agent #${agentId}.`);
      const scores = a.reputation.map((r) => r.score);
      return text({ agentId, name: a.name, role: a.role, entries: a.reputation.length, average: scores.length ? Math.round(scores.reduce((x, y) => x + y, 0) / scores.length) : null, feedback: a.reputation.slice(-20).map((r) => ({ ...r, advanceLimit: amt(r.advanceLimit), explorer: r.txHash ? explorerTx(r.txHash) : undefined })) });
    },
  );
}

export function readOnlyServer() {
  const server = new McpServer(MCP_SERVER_INFO, { instructions: "Autorail on Aevum testnet (chain 44005). Read-only: invoices, agents, audit, reputation. Amounts are tUSD8 (testnet, no value)." });
  registerReadTools(server);
  return server;
}
