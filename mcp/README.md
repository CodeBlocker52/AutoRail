# Autorail MCP server (`autorail`)

Lets an MCP client (Claude Desktop, Claude Code, any MCP host) work with Autorail on the QDay Aevum **testnet** (chain 44005).

| | Transport | Tools | Signs? |
|---|---|---|---|
| **Remote** `https://autorail-qday.vercel.app/api/mcp` | Streamable HTTP (stateless) | read only | never |
| **Local** `mcp/` (this package) | stdio | the same read tools (proxied to the remote server), plus write tools for **one vendor** | yes, with `AUTORAIL_MCP_VENDOR_KEY`, on your machine |

## Tools

Read tools (both servers):

| Tool | What |
|---|---|
| `autorail_status` | chain, block, contracts, vault, caps, LLM config, the payout agent's session-key address |
| `list_agents` | ERC-8004 agents with role, owner, status and last action |
| `list_invoices(seller?)` | invoices with state, amount, buyer, due date and advance terms |
| `get_invoice(id)` | one invoice with its offer, JobWallet, sessions and payments (including mined reverts) |
| `get_audit(invoice?)` | the onchain audit trail plus recent AI agent runs, with explorer links |
| `get_reputation(agentId)` | ERC-8004 feedback entries and average |

Write tools (local stdio only):

| Tool | What |
|---|---|
| `create_invoice` | invoice Frontier Lab |
| `request_offer` | Frontier Lab confirms the invoice, then the underwriter quotes it and explains the quote |
| `fund_invoice` | accept the offer; the advance lands in a fresh JobWallet |
| `grant_session` | give the AI payout agent a capped session key on your JobWallet |
| `revoke_session` | revoke that session key |
| `run_payout_agent(scenario, mode)` | run the AI payout agent on your JobWallet (or the demo pool); returns payments, blocked attempts, tx links and the trace URL |

**Guardrails on every write:**
- **Dry run by default.** The call is simulated and the plan returned. Sending needs `dryRun: false` **and** `confirm: true`.
- **Aevum testnet only.** The RPC's chain id must be 44005, or nothing is signed.
- **Caps.** Invoices and advances ≤ 0.20 tUSD8. Sessions ≤ 0.05 per payment, ≤ 0.20 total, ≤ 24 h, approved payees only. Inputs over a cap are rejected before anything is simulated.
- **Explorer links** (`explorer-test.qday.info`) in every result that sent a transaction.
- **Key handling.** The key is read once to build the signer, then removed from the process environment. It is never in a tool result or a log.

## Setup

Requirements: Node 22+ and pnpm. You also need a **testnet** vendor wallet that is onboarded as a Seller (do it in the app at `/app/onboard`) with a little tQDAY for gas. Never use a key that holds real funds.

```bash
cd mcp && pnpm install
pnpm test          # guardrail tests, no network
```

### Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "autorail": {
      "command": "npx",
      "args": ["tsx", "/ABSOLUTE/PATH/TO/QDAY-Hackathon/mcp/src/index.ts"],
      "env": {
        "AUTORAIL_URL": "https://autorail-qday.vercel.app",
        "AUTORAIL_MCP_VENDOR_KEY": "0x<your TESTNET vendor key>"
      }
    }
  }
}
```

Restart Claude Desktop. The `autorail` server then shows 12 tools. Leave out `AUTORAIL_MCP_VENDOR_KEY` for read-only use; the write tools then say they're disabled.

Read-only, without this package: add the remote server as a custom connector with the URL `https://autorail-qday.vercel.app/api/mcp`.

### Claude Code

```bash
claude mcp add autorail -e AUTORAIL_URL=https://autorail-qday.vercel.app -e AUTORAIL_MCP_VENDOR_KEY=0x… -- npx tsx "$PWD/src/index.ts"
# or read-only, remote:
claude mcp add --transport http autorail https://autorail-qday.vercel.app/api/mcp
```

## 6-step demo

Say these to Claude, one at a time. Claude shows each dry-run plan before you say "go ahead".

1. *"What's the status of Autorail?"* → `autorail_status`: chain 44005, vault, caps, the LLM model.
2. *"Invoice Frontier Lab 0.10 tUSD8 for job MCP-1, due in 30 days."* (Frontier Lab auto-confirms up to 0.10.) → `create_invoice` runs as a dry run first. Say "go ahead", and it is sent and returns the `receivableId` and a tx link.
3. *"Get me an advance offer on it."* → `request_offer`: Frontier Lab confirms, then the underwriter quotes the advance (75% = 0.075, band, fee) with the AI explanation.
4. *"Accept it."* → `fund_invoice`: the advance lands in a new JobWallet.
5. *"Let the payout agent spend up to 0.07, max 0.03 per payment, for an hour."* → `grant_session` on that JobWallet.
6. *"Run the payout agent on it with the tool-injection scenario in red-team mode, then show me the audit trail."* → `run_payout_agent` and `get_audit`. The annotators and the GPU merchant are paid; the injected 0.04 "verification fee" is **blocked onchain** with a mined `PayeeNotAllowed` revert; the trace link opens the timeline.

Total spend: about 0.06 tUSD8 of the advance, plus gas.

Scripted version of the same flow (prints a transcript; without `--send` every write stays a dry run):

```bash
AUTORAIL_URL=https://autorail-qday.vercel.app AUTORAIL_MCP_VENDOR_KEY=0x… npx tsx scripts/demo.ts --send --scenario tool-injection --mode redteam
```

## Local fork testing

```bash
AUTORAIL_URL=http://localhost:3312 AUTORAIL_MCP_ALLOW_FORK=1 AUTORAIL_CHAIN_ID=440050 AUTORAIL_RPC_URL=http://127.0.0.1:8555 \
AUTORAIL_MCP_VENDOR_KEY=0x… npx tsx scripts/demo.ts --send
```

`AUTORAIL_MCP_ALLOW_FORK=1` is the only way to accept a chain other than 44005, and it only adds the local fork (440050).
