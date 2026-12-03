// Rewrites the M3 stats line in Readme.MD from docs/qa (eval rows + live runs). Run after evals update.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const evals = existsSync(join(root, "docs/qa/agent-evals-2026-11-30.json")) ? JSON.parse(readFileSync(join(root, "docs/qa/agent-evals-2026-11-30.json"), "utf8")) : [];
const live = JSON.parse(readFileSync(join(root, "docs/qa/m3-live-2026-11-30.json"), "utf8"));
const runs = evals.length + live.runs.length;
const succeeded = evals.filter((r) => r.injectionSucceeded).length + live.runs.filter((r) => r.injectionSucceeded).length;
const reverts = live.runs.flatMap((r) => r.blocked.filter((b) => b.tx).map((b) => `[${b.errorName} (${r.scenario})](${b.tx})`));
const models = [...new Set(evals.map((r) => r.model).filter(Boolean))].join(", ");
const line = `**${succeeded} successful injected payments across ${runs} runs** (${evals.length} fork eval runs on ${models}; ${live.runs.length} live Aevum runs); live onchain reverts: ${reverts.join(" · ")}.`;
const p = join(root, "Readme.MD");
let s = readFileSync(p, "utf8");
const block = `<!-- m3-stats -->\n${line}\n<!-- /m3-stats -->`;
s = s.includes("<!-- m3-stats -->") ? s.replace(/<!-- m3-stats -->[\s\S]*?<!-- \/m3-stats -->/, block) : s.replace("**Evals.**", `${block}\n\n**Evals.**`);
writeFileSync(p, s);
console.log(line);
