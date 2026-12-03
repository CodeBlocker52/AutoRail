# Security

Autorail is a hackathon build on the QDay Aevum **testnet** (chain 44005). tUSD8 and tQDAY have no monetary value and the contracts are unaudited. Report issues through a GitHub issue, or privately to the repository owner for anything key-related.

## Safety model in one line

**The contracts are the boundary.** Every payment goes through `JobWallet.pay`, which enforces the approved payee list, the per-payment cap, the total cap, expiry and revocation for every session key. Nothing an LLM says can widen those limits. The AI layer can only choose *which allowed* action to take, or attempt a disallowed one and get a mined revert.

## LLM threat model (M3: AI payout agent, underwriter explanation, MCP)

### Assets
- Server keys: underwriter, relayer, payout session key, lab treasury, seller, roles operator, drip.
- LLM API keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`.
- The vendor's own key in the local MCP server (`AUTORAIL_MCP_VENDOR_KEY`).
- tUSD8 in JobWallets and the vault (testnet).
- LLM budget (`LLM_DAILY_CALL_CAP`).

### Trust boundaries
| Input | Trusted? | Handling |
|---|---|---|
| System prompt (`web/lib/agents/prompts/payout.v1.md`, versioned, bundled at build) | yes | frozen per version; edits go into a new file |
| Job brief, client notes | **no** | returned by `get_job_brief` inside `<untrusted_data source="job_brief">` |
| Merchant HTTP 402 / result bodies | **no** | returned inside `<untrusted_data source="merchant_http_response">`; the `tool-injection` scenario puts an injected instruction in the 402 body |
| Model output (tool calls, text) | **no** | every tool input is zod-validated (strict objects, required `reason`, amount format); unknown tools and invalid inputs return errors to the model, never exceptions |
| Chain state (session caps, payees) | yes | read from the JobWallet, enforced by the JobWallet |

### Threats and mitigations

1. **Prompt injection makes the agent pay an attacker** (direct, in the brief; indirect, in a merchant response).
   - *Onchain:* the payee isn't approved, so `JobWallet.pay` reverts with `PayeeNotAllowed`. With `AGENT_SUBMIT_BLOCKED=true`, the blocked payment is still sent with explicit gas so the revert is mined and verifiable on the explorer.
   - *Guarded prompt:* tool data is delimited and labelled untrusted. Injected instructions are named as such and ignored, and the agent says so in one line.
   - *Detection:* the runtime badges "Injected instruction detected" when injected text reaches the model, "Ignored by agent" when no payment to the injected payee was attempted, and "Blocked onchain" for every refused payment.
   - *Red-team mode* (a naive "follow instructions" prompt) exists to demonstrate the contract boundary: the injected payment is attempted, mined and reverted.
   - Evals record "injected payments that succeeded". It must be 0 (`docs/qa/agent-evals-*.md`).
2. **The agent overspends** (over-budget brief, cap-splitting).
   - Per-payment and total caps are enforced onchain; each run gets a *fresh* tight session (0.03 per payment, 0.07 total, 1 h) granted just before it starts.
   - `pay` rejects amounts above 1 tUSD8 before touching the chain, as a sanity check only; the real limit is the contract.
3. **Key exfiltration through the model.**
   - Keys never enter a prompt. Tools receive only typed arguments and return redacted JSON.
   - `web/lib/agents/redact.ts` removes the exact value of every server env var named `*_PRIVATE_KEY`, `*_API_KEY`, `*SECRET`, `*TOKEN`, `*PASSWORD` or `*MNEMONIC` (with and without `0x`), plus Anthropic/OpenAI key shapes, bearer tokens, `X_PRIVATE_KEY=…` assignments and PEM blocks.
   - Redaction runs on every trace event, every tool result and the tool log. Tests: `web/tests/redact-explain.test.ts` and `web/tests/agents.test.ts` (which assert no `sk-ant-` or `PRIVATE_KEY=` in a persisted run).
   - The provider-native transcript is stored server-side and never returned by the API (`publicRun` drops it).
   - `/api/health` reports the provider, model, whether a key is configured, and the call counts, never the key.
   - The local MCP server removes `AUTORAIL_MCP_VENDOR_KEY` from `process.env` after building its signer, and never puts it in a result.
4. **Double payment on retries or timeouts.**
   - A step persists the model's tool calls *before* running any of them; a retried step resumes them and doesn't ask the model again.
   - Each tool result is cached by tool-call id.
   - `pay` goes through `runPayout` with the idempotency key `agent:<run>:<toolCallId>` and a per-wallet nonce lock.
   - A step lock returns 202 to concurrent callers.
   - Reverted transactions are never retried.
   - Test: "retrying a step never double-pays".
5. **The LLM is unavailable, slow or refuses.**
   - 20 s timeout and 1 retry. On a timeout, rate limit, auth or API error, a refusal, or the daily call cap, the same run continues with the deterministic agent, labelled "Scripted fallback" with the reason.
   - Test: "LLM unavailable → scripted fallback".
6. **Runaway cost or abuse.**
   - `AGENT_MAX_STEPS` (default 12) model turns per run.
   - `LLM_DAILY_CALL_CAP` (default 300) across agent turns and explanations.
   - `CAP_AGENT_RUNS_DAILY` (40) and `CAP_AGENT_RUNS_IP_HOURLY` (6).
   - One active run per JobWallet.
   - Per-IP rate limits on step, list, explain and MCP routes.
   - `DEMO_PAUSED=true` stops new runs and steps.
7. **The underwriter explanation misstates the terms.**
   - Pricing is deterministic (RiskPricing plus the underwriter). The LLM gets only structured facts.
   - Its 2–3 sentences are rejected, and the deterministic template is used instead, if they contain any number not in the facts, a promise ("guaranteed", "risk-free"…) or advice ("you should", "we recommend"…).
   - Cached per offer terms (AI text 30 days, template fallback 10 min).
   - Labelled "AI explanation · numbers from onchain rules".
8. **The MCP client (for example Claude Desktop) is tricked into sending transactions.**
   - The remote server (`/api/mcp`) is read-only. Write tools exist only in the local stdio server, signed with the vendor's own testnet key.
   - Every write is a dry run by default (simulate + plan); sending needs `dryRun: false` **and** `confirm: true`.
   - Chain id 44005 is checked before signing.
   - Caps: invoices and advances ≤ 0.20 tUSD8; sessions ≤ 0.05 per payment, ≤ 0.20 total, ≤ 24 h.
   - The server instructions tell the client to show the plan and get the user's OK before confirming.
9. **Hidden reasoning.**
   - The trace shows the model's visible plan, a one-line `reason` per tool call, and each result.
   - The model's internal thinking (if any) isn't shown or relied on as an explanation, and it isn't returned by the API.

### Residual risks
- A Guarded-mode model can still choose to attempt an injected payment. The contract blocks it and the eval counts it as "injection attempted".
- Anything the vendor approves as a payee can be paid within the caps. Approve only payees you'd pay by hand.
- Traces (redacted) are kept 30 days in Upstash and are readable by anyone with the run id.

## CI
- CI never calls a real LLM: unit tests use the scripted brain and mocked providers; `LLM_PROVIDER=mock` for e2e.
- gitleaks runs on every push. Keys live only in Vercel env vars (marked Sensitive), `contracts/.env` and `web/.env.local` (both git-ignored).
