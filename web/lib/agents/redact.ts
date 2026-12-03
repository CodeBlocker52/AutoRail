/**
 * Strip anything key-like from traces, tool results and logs before they're stored or shown to the model.
 * 1. exact values of every secret-looking server env var (private keys, API keys, tokens), with and without 0x;
 * 2. generic patterns: Anthropic / OpenAI keys, bearer tokens, "…_PRIVATE_KEY=…" assignments, PEM blocks.
 * Transaction hashes (also 64 hex) are kept: only values that ARE a configured secret are removed by rule 1.
 */
const SECRET_NAME = /(PRIVATE_KEY|API_KEY|SECRET|TOKEN|PASSWORD|MNEMONIC)$/i;
const PATTERNS: [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_-]{10,}/g, "[REDACTED:anthropic-key]"],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED:api-key]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]"],
  [/\b([A-Z0-9_]*(?:PRIVATE_KEY|API_KEY|SECRET|TOKEN))\s*[=:]\s*["']?[^\s"',}]+/g, "$1=[REDACTED]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:pem]"],
];

let cachedSecrets: string[] | null = null;
function secretValues(): string[] {
  if (cachedSecrets) return cachedSecrets;
  const vals = new Set<string>();
  for (const [k, v] of Object.entries(typeof process !== "undefined" ? process.env : {})) {
    if (!v || !SECRET_NAME.test(k) || k.startsWith("NEXT_PUBLIC_") || v.length < 12) continue;
    const t = v.trim().replace(/^["']|["']$/g, "");
    vals.add(t);
    if (/^0x[0-9a-fA-F]{64}$/.test(t)) vals.add(t.slice(2));
    if (/^[0-9a-fA-F]{64}$/.test(t)) vals.add(`0x${t}`);
  }
  cachedSecrets = [...vals].sort((a, b) => b.length - a.length);
  return cachedSecrets;
}
/** for tests */
export const _resetSecretCache = () => void (cachedSecrets = null);

export function redactText(s: string): string {
  let out = s;
  for (const v of secretValues()) if (out.includes(v)) out = out.split(v).join("[REDACTED]");
  // also case-insensitive hex secrets
  for (const v of secretValues()) {
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(v)) out = out.replace(new RegExp(v.replace(/^0x/, "(0x)?"), "gi"), "[REDACTED]");
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Deep-redact any JSON-like value (bigints become strings). */
export function redact<T>(v: T): T {
  if (typeof v === "string") return redactText(v) as T;
  if (typeof v === "bigint") return v.toString() as T;
  if (Array.isArray(v)) return v.map((x) => redact(x)) as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = SECRET_NAME.test(k) && typeof x === "string" ? "[REDACTED]" : redact(x);
    return o as T;
  }
  return v;
}
