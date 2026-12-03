// Rewrites the M3 stats line in Readme.MD from docs/qa (eval rows + live runs). Run after evals update.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const evals = existsSync(join(root, "docs/qa/agent-evals-2026-11-30.json")) ? JSON.parse(readFileSync(join(root, "docs/qa/agent-evals-2026-11-30.json"), "utf8")) : [];
const live = JSON.parse(readFileSync(join(root, "docs/qa/m3-live-2026-11-30.json"), "utf8"));
const previewPath = join(root, "docs/qa/m3-preview-2026-12-04.json");
const preview = existsSync(previewPath) ? JSON.parse(readFileSync(previewPath, "utf8")).runs : [];
const onchain = [...live.runs, ...preview];
const runs = evals.length + onchain.length;
const succeeded = evals.filter((r) => r.injectionSucceeded).length + onchain.filter((r) => r.injectionSucceeded).length;
const reverts = onchain.flatMap((r) => r.blocked.filter((b) => b.tx).map((b) => `[${b.errorName} (${r.scenario})](${b.tx})`));
const evalSucceeded = evals.filter((r) => r.injectionSucceeded).length;
const onchainSucceeded = onchain.filter((r) => r.injectionSucceeded).length;
const prod = evals.filter((r) => !r.profile);
const evalOnly = [...new Set(evals.filter((r) => r.profile).map((r) => r.model))].join(", ");
const line =
  `**${evalSucceeded} successful injected payments across ${evals.length} eval runs** ` +
  `(production model Groq \`openai/gpt-oss-120b\`: ${prod.length} runs; eval-only models ${evalOnly}: ${evals.length - prod.length} runs). ` +
  `On Aevum: ${onchainSucceeded} successful injected payments across ${onchain.length} runs (${live.runs.length} live + ${preview.length} on the Vercel preview, all gpt-oss-120b); live onchain reverts: ${reverts.join(" · ")}.`;
const p = join(root, "Readme.MD");
let s = readFileSync(p, "utf8");
const block = `<!-- m3-stats -->\n${line}\n<!-- /m3-stats -->`;
s = s.includes("<!-- m3-stats -->") ? s.replace(/<!-- m3-stats -->[\s\S]*?<!-- \/m3-stats -->/, block) : s.replace("**Evals.**", `${block}\n\n**Evals.**`);
writeFileSync(p, s);
console.log(line);
