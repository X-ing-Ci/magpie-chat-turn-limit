// Micro-benchmark: node test/bench.mjs [stateDir] [modulesDir]
// Measures the per-request cost of the hook and middleware on realistic history.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(here, "..");
const mw = await import(pathToFileURL(path.join(base, "session-turn-limit.middleware.mjs")));
const hooks = await import(pathToFileURL(path.join(base, "session-turn-limit.hooks.mjs")));
const root = realpathSync(process.argv[2] || os.tmpdir());
const stateDirectory = mkdtempSync(path.join(root, "tl-bench-"));

const big = "x".repeat(20_000);
function history(turns) {
  const input = [{ role: "developer", content: [{ type: "input_text", text: big }] }];
  for (let i = 0; i < turns; i++) {
    input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "question " + i + big }] });
    input.push({ type: "reasoning", summary: [], encrypted_content: big });
    input.push({ type: "function_call", name: "shell", call_id: "c" + i, arguments: "{}" });
    input.push({ type: "function_call_output", call_id: "c" + i, output: big });
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: big }] });
  }
  return input;
}

const input = history(120);
const meta = JSON.stringify({ thread_id: "t-bench", request_kind: "turn" });
const body = { model: "m", input, client_metadata: { "x-codex-window-id": "w-bench", "x-codex-turn-metadata": meta } };
const options = { stateDirectory };

async function time(label, n, fn) {
  for (let i = 0; i < Math.min(20, n); i++) await fn(i);
  const t = process.hrtime.bigint();
  for (let i = 0; i < n; i++) await fn(i);
  const us = Number(process.hrtime.bigint() - t) / 1000 / n;
  console.log(label.padEnd(34), us.toFixed(1).padStart(9), "us/op");
  return us;
}

console.log("modules:", base, "| items:", input.length, "| state:", stateDirectory);
await time("historyUsage", 2000, () => mw.historyUsage(body));
await time("compactionRequest", 20000, () => mw.compactionRequest(body, { path: "/v1/responses" }));
await time("hooks.onRequest (disk)", 200, () => hooks.onRequest(body, { protocol: "responses", options, key: { id: "k" } }));
let marked;
await time("middleware.onRequest", 2000, async () => {
  marked = marked || await hooks.onRequest(body, { protocol: "responses", options, key: { id: "k" } });
  return mw.onRequest(marked, { state: {} });
});
const provider = { id: "chatflowsai" };
const response = { status: "completed", output: [{ type: "message", role: "assistant", content: [] }], usage: { total_tokens: 5 } };
await time("middleware.onEvent completed", 20000, () => {
  const ctx = { state: {}, options: {}, protocol: "responses", provider };
  mw.onRequest(marked, ctx);
  return mw.onEvent({ type: "response.completed", response }, ctx);
});
const resolved = realpathSync(stateDirectory);
if (path.dirname(resolved) !== root || !path.basename(resolved).startsWith("tl-bench-")) {
  throw new Error("Benchmark cleanup target is outside its temporary parent");
}
rmSync(resolved, { recursive: true, force: true });
