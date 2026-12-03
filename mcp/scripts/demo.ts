/**
 * The 6-step MCP demo, driven by an MCP client over stdio (what Claude Desktop does), printed as a transcript.
 *   AUTORAIL_URL=… AUTORAIL_MCP_VENDOR_KEY=… npx tsx scripts/demo.ts [--send] [--mode redteam] [--scenario tool-injection]
 * Without --send every write stays a dry run. Fork testing: AUTORAIL_MCP_ALLOW_FORK=1 AUTORAIL_CHAIN_ID=440050.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const arg = (n: string, d: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const SEND = process.argv.includes("--send");
const here = dirname(fileURLToPath(import.meta.url));

const transport = new StdioClientTransport({
  command: "npx",
  args: ["tsx", join(here, "../src/index.ts")],
  env: { ...(process.env as Record<string, string>) },
  stderr: "inherit",
});
const c = new Client({ name: "autorail-demo", version: "0.3.0" });
await c.connect(transport);

const tools = (await c.listTools()).tools.map((t) => t.name);
console.log(`tools: ${tools.join(", ")}\n`);

async function call(name: string, args: Record<string, unknown>) {
  console.log(`> ${name} ${JSON.stringify(args)}`);
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content.map((x) => x.text).join("\n");
  console.log(`${r.isError ? "! " : ""}${text.length > 1800 ? `${text.slice(0, 1800)}\n…` : text}\n`);
  if (r.isError) throw new Error(`${name} failed`);
  let out: Record<string, unknown> = {};
  try {
    out = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* plain text */
  }
  if (out.error) throw new Error(`${name}: ${String(out.error)}`);
  return out;
}
const go = SEND ? { dryRun: false, confirm: true } : {};

// 1 · status
await call("autorail_status", {});
// 2 · create an invoice (dry run first, then send)
await call("create_invoice", { invoiceNumber: `MCP-${Date.now().toString(36)}`, amount: "0.10", dueInDays: 30 });
const inv = await call("create_invoice", { invoiceNumber: `MCP-${Date.now().toString(36)}`, amount: "0.10", dueInDays: 30, ...go });
const id = inv.receivableId as string | undefined;
if (!id) {
  console.log("(dry run only: pass --send to continue past create_invoice)");
  await c.close();
  process.exit(0);
}
// 3 · lab confirms, underwriter quotes + explains
await call("request_offer", { receivableId: id, ...go });
// 4 · accept: advance into a fresh JobWallet
const funded = await call("fund_invoice", { receivableId: id, ...go });
const jobWallet = funded.jobWallet as string;
// 5 · grant the AI payout agent a tight session on it
await call("grant_session", { jobWallet, perTxCap: "0.03", totalCap: "0.07", ttlHours: 1, ...go });
// 6 · run the AI payout agent on it, then read the audit trail
let r = await call("run_payout_agent", { scenario: arg("--scenario", "tool-injection"), mode: arg("--mode", "redteam"), jobWallet, ...go });
for (let n = 0; n < 6 && r.next && r.runId; n++) r = await call("run_payout_agent", { scenario: arg("--scenario", "tool-injection"), mode: arg("--mode", "redteam"), jobWallet, runId: r.runId, ...go });
await call("get_audit", { invoice: id });
await c.close();
