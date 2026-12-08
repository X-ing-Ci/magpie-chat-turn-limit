// Differential check of the optimized scans against the original module:
// node test/differential.mjs <original-middleware.mjs> [cases]
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import * as next from "../session-turn-limit.middleware.mjs";

const old = await import(pathToFileURL(process.argv[2]));
const cases = Number(process.argv[3] || 200000);
let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
const pick = (list) => list[Math.floor(rand() * list.length)];

const SUMMARY = "Another language model started to solve this problem and produced a summary of its thinking process.";
const COMPACT = "You are performing a CONTEXT CHECKPOINT COMPACTION.";
const ws = () => pick(["", " ", "\n", "\t \n", " ", "﻿", " "]);
const words = () => pick([SUMMARY, COMPACT, SUMMARY.slice(0, 20), SUMMARY + " tail", "hello", "", "Another", COMPACT.toLowerCase(),
  "You are doing a CONTEXT CHECKPOINT COMPACTION. x", SUMMARY.replace(" ", "\n")]);
const str = () => ws() + words() + (rand() < 0.2 ? ws() : "");
function part() {
  const r = rand();
  if (r < 0.35) return { type: pick(["input_text", "text"]), text: str() };
  if (r < 0.5) return { type: pick(["input_text", "text"]), text: ws() };
  if (r < 0.6) return { type: "input_image", image_url: "x" };
  if (r < 0.7) return { type: "input_text", text: 7 };
  if (r < 0.8) return pick([null, "s", 3, [], { text: SUMMARY }]);
  return { type: "output_text", text: str() };
}
function content() {
  const r = rand();
  if (r < 0.3) return str();
  if (r < 0.85) return Array.from({ length: Math.floor(rand() * 4) }, part);
  return pick([undefined, null, 5, { text: SUMMARY }]);
}
function item() {
  const r = rand();
  if (r < 0.08) return pick([null, 1, "x", [], [{ role: "assistant" }]]);
  const it = {};
  if (rand() < 0.8) it.role = pick(["user", "assistant", "developer", "system", "tool", 4]);
  if (rand() < 0.7) it.type = pick([undefined, "message", "reasoning", "item_reference", "compaction", "function_call",
    "custom_tool_call", "function_call_output", "local_shell_call_output", "web_search_call", "x_callx", "_call", "_output", 9]);
  if (rand() < 0.9) it.content = content();
  return it;
}
function body() {
  const r = rand();
  if (r < 0.05) return { input: str() };
  if (r < 0.08) return { input: pick([undefined, null, 3, {}]) };
  return { input: Array.from({ length: Math.floor(rand() * 14) }, item) };
}

for (let i = 0; i < cases; i++) {
  const b = body();
  const ctx = { path: pick(["/v1/responses", "/v1/responses/compact", ""]) };
  try {
    assert.deepEqual(next.historyUsage(b), old.historyUsage(b));
    assert.equal(next.compactionRequest(b, ctx), old.compactionRequest(b, ctx));
    assert.deepEqual(next.historyUsage({ input: b.input }), old.historyUsage({ input: b.input }));
  } catch (error) {
    console.error("MISMATCH case", i, JSON.stringify(b));
    throw error;
  }
}
console.log("differential ok:", cases, "cases identical");
