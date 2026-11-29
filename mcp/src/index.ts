#!/usr/bin/env -S npx tsx
/**
 * Autorail MCP server (stdio), registered as `autorail`.
 *
 *  - Read tools (autorail_status, list_agents, list_invoices, get_invoice, get_audit, get_reputation) are proxied to
 *    the remote read-only server at $AUTORAIL_URL/api/mcp, so both servers answer reads identically.
 *  - Write tools (create_invoice, request_offer, fund_invoice, grant_session, revoke_session, run_payout_agent) run
 *    here and sign with AUTORAIL_MCP_VENDOR_KEY. Dry run by default; chain 44005 only; amount caps. See writes.ts.
 *
 * Env: AUTORAIL_URL (default https://autorail-qday.vercel.app), AUTORAIL_MCP_VENDOR_KEY (optional; writes disabled
 * without it), AEVUM_RPC_URL (default https://rpc-test.qday.info). Testing only: AUTORAIL_MCP_ALLOW_FORK=1 accepts the
 * local fork (chain 440050) and AUTORAIL_RPC_URL points at it.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { createPublicClient, createWalletClient, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { DEPLOYMENTS } from "../../web/lib/autorail/generated/deployments.ts";
import { AEVUM_CHAIN_ID, FORK_CHAIN_ID, GuardError, makeWrites, WRITE_DESCRIPTIONS, WRITE_SCHEMAS, type Deployment, type WriteTool } from "./writes.ts";

const APP_URL = (process.env.AUTORAIL_URL || "https://autorail-qday.vercel.app").replace(/\/$/, "");
const ALLOW_FORK = process.env.AUTORAIL_MCP_ALLOW_FORK === "1";
const CHAIN_ID = ALLOW_FORK && process.env.AUTORAIL_CHAIN_ID === String(FORK_CHAIN_ID) ? FORK_CHAIN_ID : AEVUM_CHAIN_ID;
const RPC = process.env.AUTORAIL_RPC_URL || process.env.AEVUM_RPC_URL || (CHAIN_ID === FORK_CHAIN_ID ? "http://127.0.0.1:8555" : "https://rpc-test.qday.info");
const deployment = (DEPLOYMENTS as unknown as Record<string, Deployment>)[String(CHAIN_ID)];
if (!deployment) throw new Error(`No Autorail deployment for chain ${CHAIN_ID}`);

const rawKey = process.env.AUTORAIL_MCP_VENDOR_KEY?.trim();
const account = rawKey ? privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`) : undefined;
// the key is only used to build the signer; drop it from the environment so nothing downstream can read it
delete process.env.AUTORAIL_MCP_VENDOR_KEY;

const pc = createPublicClient({ transport: http(RPC) }) as PublicClient;
const wallet = account ? createWalletClient({ account, transport: http(RPC) }) : undefined;
const writes = makeWrites({ pc, wallet, account, deployment, appUrl: APP_URL, allowFork: ALLOW_FORK });

// ── remote read tools (lazy connect, so the server starts even offline) ──
let remote: Promise<Client> | null = null;
function reads() {
  remote ??= (async () => {
    const c = new Client({ name: "autorail-stdio-proxy", version: "0.3.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${APP_URL}/api/mcp`)));
    return c;
  })().catch((e) => {
    remote = null;
    throw e;
  });
  return remote;
}

const writeTools: Tool[] = (Object.keys(WRITE_SCHEMAS) as WriteTool[]).map((name) => {
  const js = z.toJSONSchema(WRITE_SCHEMAS[name], { io: "input" }) as Record<string, unknown>;
  delete js.$schema;
  return {
    name,
    description: `${WRITE_DESCRIPTIONS[name]}${account ? "" : " (disabled: AUTORAIL_MCP_VENDOR_KEY not set)"}`,
    inputSchema: js as Tool["inputSchema"],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  };
});

const server = new Server(
  { name: "autorail", version: "0.3.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "Autorail on Aevum testnet (chain 44005): invoice financing for AI-agent vendors. Read tools are safe. Write tools act for ONE vendor wallet, are dry-run by default and need dryRun: false + confirm: true to send. Always show the user the dry-run plan and get their OK before confirming. Amounts are tUSD8 (testnet).",
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  let readList: Tool[] = [];
  try {
    readList = (await (await reads()).listTools()).tools;
  } catch {
    /* remote unreachable: writes still listed */
  }
  return { tools: [...readList, ...writeTools] };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name in WRITE_SCHEMAS) {
    const parsed = WRITE_SCHEMAS[name as WriteTool].safeParse(args);
    if (!parsed.success) return { isError: true, content: [{ type: "text", text: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` }] };
    try {
      const out = await (writes[name as WriteTool] as (i: unknown) => Promise<unknown>)(parsed.data);
      return { content: [{ type: "text", text: JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] };
    } catch (e) {
      const msg = e instanceof GuardError ? e.message : `Failed: ${String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 300)}`;
      return { isError: true, content: [{ type: "text", text: msg }] };
    }
  }
  try {
    return (await (await reads()).callTool({ name, arguments: args })) as never;
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: `Couldn't reach ${APP_URL}/api/mcp: ${(e as Error).message}` }] };
  }
});

await server.connect(new StdioServerTransport());
console.error(`autorail MCP · chain ${CHAIN_ID} · ${APP_URL} · writes ${account ? `as ${account.address}` : "disabled"}`);
