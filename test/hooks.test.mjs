import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { onRequest } from "../session-turn-limit.hooks.mjs";

const marker = "__magpie_turn_limit";
const request = (overrides = {}) => ({
  model: "group/example", input: "fixture", stream: true,
  client_metadata: { thread_id: "thread-a", session_id: "shared-parent", "x-codex-window-id": "thread-a:0" },
  ...overrides,
});

async function fixture(t) {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, "magpie-turn-counter-test-"));
  t.after(async () => {
    const resolved = await realpath(directory);
    assert.equal(path.dirname(resolved).toLowerCase(), parent.toLowerCase());
    assert.ok(path.basename(resolved).startsWith("magpie-turn-counter-test-"));
    await rm(resolved, { recursive: true, force: true });
  });
  const ctx = { protocol: "responses", path: "/v1/responses", session: "shared-parent",
    options: { stateDirectory: directory }, signal: new AbortController().signal };
  return { directory, ctx };
}

test("persists the exact sequential inference-attempt count through the 100th request and beyond", async (t) => {
  const { directory, ctx } = await fixture(t);
  const body = request();
  let stateFile;
  for (let n = 1; n <= 101; n++) {
    const out = await onRequest(body, ctx);
    assert.deepEqual(out[marker], { version: 1, attempts: n, modelItems: 0 });
    const { [marker]: removed, ...preserved } = out;
    assert.deepEqual(preserved, body);
    stateFile ??= (await readdir(directory)).find((file) => file.endsWith(".json"));
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, stateFile), "utf8")), { version: 1, attempts: n });
  }
  assert.equal(Object.hasOwn(body, marker), false);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.json$/);
  assert.deepEqual(JSON.parse(await readFile(path.join(directory, files[0]), "utf8")), { version: 1, attempts: 101 });
});

test("new module instances and concurrent requests share durable counters", async (t) => {
  const { ctx } = await fixture(t);
  await onRequest(request(), ctx);
  const reloaded = await import("../session-turn-limit.hooks.mjs?fresh-counter-test");
  assert.equal((await reloaded.onRequest(request(), ctx))[marker].attempts, 2);
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    (i % 2 ? onRequest : reloaded.onRequest)(request(), ctx)));
  assert.deepEqual(results.map((row) => row[marker].attempts).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("windows, subagent threads and gateway keys have independent counts", async (t) => {
  const { ctx } = await fixture(t);
  assert.equal((await onRequest(request(), ctx))[marker].attempts, 1);
  const anotherWindow = request({ client_metadata: { thread_id: "thread-a", "x-codex-window-id": "thread-a:1" } });
  const anotherThread = request({ client_metadata: { thread_id: "thread-b", session_id: "shared-parent", "x-codex-window-id": "thread-a:0" } });
  assert.equal((await onRequest(anotherWindow, ctx))[marker].attempts, 1);
  assert.equal((await onRequest(anotherThread, ctx))[marker].attempts, 1);
  assert.equal((await onRequest(request(), { ...ctx, key: { id: "other-key" } }))[marker].attempts, 1);
  assert.equal((await onRequest(request(), ctx))[marker].attempts, 2);
});

test("excludes compaction, prewarm, memory, disabled and unidentified requests", async (t) => {
  const { directory, ctx } = await fixture(t);
  for (const request_kind of ["compaction", "prewarm", "memory"]) {
    const body = request();
    body.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ request_kind });
    assert.equal(await onRequest(body, ctx), undefined);
  }
  assert.equal(await onRequest(request({ input: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize." }), ctx), undefined);
  assert.equal(await onRequest(request(), { ...ctx, path: "/v1/responses/compact" }), undefined);
  assert.equal(await onRequest(request(), { ...ctx, protocol: "chat" }), undefined);
  assert.equal(await onRequest(request(), { ...ctx, options: { ...ctx.options, off: true } }), undefined);
  assert.equal(await onRequest(request({ client_metadata: {} }), ctx), undefined);
  assert.equal(await onRequest(request({ client_metadata: { thread_id: "x".repeat(1025), "x-codex-window-id": "x".repeat(1025) } }), ctx), undefined);
  assert.deepEqual(await readdir(directory), []);
});

test("extracts canonical JSON turn metadata and groups consecutive assistant messages", async (t) => {
  const { ctx } = await fixture(t);
  const body = request({ input: Array.from({ length: 250 }, () => ({ role: "assistant", content: "OK" })),
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "canonical-thread", window_id: "canonical:0", request_kind: "turn" }) } });
  assert.equal((await onRequest(body, ctx))[marker].attempts, 2);
  assert.equal((await onRequest(body, ctx))[marker].attempts, 3);
});

const history = (replies) => Array.from({ length: replies }, (_, n) => [
  { role: "user", content: `Continue ${n}` },
  { type: "message", role: "assistant", content: "Progress" },
  { type: "message", role: "assistant", content: "Done" },
]).flat();

test("takes over 99 historical replies at 100 and never adds the same history twice", async (t) => {
  const { ctx } = await fixture(t);
  const body = request({ input: [...history(99), { role: "user", content: "Continue" }] });
  const original = structuredClone(body);
  assert.equal((await onRequest(body, ctx))[marker].attempts, 100);
  assert.equal((await onRequest(body, ctx))[marker].attempts, 101);
  assert.deepEqual(body, original);
});

test("history catches up existing state after missing requests without decreasing a larger count", async (t) => {
  const { ctx } = await fixture(t);
  assert.equal((await onRequest(request(), ctx))[marker].attempts, 1);
  assert.equal((await onRequest(request({ input: history(45) }), ctx))[marker].attempts, 46);
  assert.equal((await onRequest(request({ input: history(45) }), ctx))[marker].attempts, 47);
  assert.equal((await onRequest(request({ input: history(2) }), ctx))[marker].attempts, 48);
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => onRequest(request({ input: history(99) }), ctx)));
  assert.deepEqual(concurrent.map((row) => row[marker].attempts).sort((a, b) => a - b), [100, 101, 102, 103, 104]);
});

test("a summarized new window starts at one and upgrading does not reset existing state", async (t) => {
  const { ctx } = await fixture(t);
  const old = request({ input: history(99) });
  assert.equal((await onRequest(old, ctx))[marker].attempts, 100);
  const input = [...history(12), { role: "user", content:
    "Another language model started to solve this problem and produced a summary of its thinking process. Summary." },
    { role: "user", content: "Continue" }];
  const next = request({ input, client_metadata: { thread_id: "thread-a", "x-codex-window-id": "thread-a:1" } });
  assert.equal((await onRequest(next, ctx))[marker].attempts, 1);
  assert.equal((await onRequest(next, ctx))[marker].attempts, 2);
  assert.equal((await onRequest(old, ctx))[marker].attempts, 101);
});

test("history recovery can be disabled while the durable counter still advances", async (t) => {
  const { ctx } = await fixture(t);
  const options = { ...ctx.options, historyRecovery: false };
  const body = request({ input: history(99) });
  assert.equal((await onRequest(body, { ...ctx, options }))[marker].attempts, 1);
  assert.equal((await onRequest(body, { ...ctx, options }))[marker].attempts, 2);
});

test("JSON-encoded outer metadata identifies normal and compaction requests consistently", async (t) => {
  const { directory, ctx } = await fixture(t);
  const make = (request_kind) => request({ client_metadata: JSON.stringify({
    "x-codex-turn-metadata": JSON.stringify({ thread_id: "encoded", window_id: "encoded:0", request_kind }),
  }) });
  assert.equal(await onRequest(make("compaction"), ctx), undefined);
  assert.equal(await onRequest(make("memory"), ctx), undefined);
  assert.deepEqual(await readdir(directory), []);
  assert.equal((await onRequest(make("turn"), ctx))[marker].attempts, 1);
});

test("corrupt state causes an early trigger instead of resetting progress", async (t) => {
  const { directory, ctx } = await fixture(t);
  await onRequest(request(), ctx);
  const [file] = await readdir(directory);
  for (const corrupt of ["{broken", "null", "[]", "7"]) {
    await writeFile(path.join(directory, file), corrupt);
    assert.equal((await onRequest(request(), ctx))[marker].attempts, 101);
  }
});

test("invalid turn limits fall back to 100 when recovering corrupt state", async (t) => {
  const { directory, ctx } = await fixture(t);
  await onRequest(request(), ctx);
  const [file] = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  for (const turnLimit of ["3", 0, -1, 1.5]) {
    await writeFile(path.join(directory, file), "{broken");
    const options = { ...ctx.options, turnLimit };
    assert.equal((await onRequest(request(), { ...ctx, options }))[marker].attempts, 101,
      `invalid turnLimit ${JSON.stringify(turnLimit)} must use the default limit`);
  }
});

test("an explicit turn limit is used when recovering corrupt state", async (t) => {
  const { directory, ctx } = await fixture(t);
  await onRequest(request(), ctx);
  const [file] = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  await writeFile(path.join(directory, file), "{broken");
  const options = { ...ctx.options, turnLimit: 3 };
  assert.equal((await onRequest(request(), { ...ctx, options }))[marker].attempts, 4);
});

test("a cancelled request does not reserve another attempt", async (t) => {
  const { directory, ctx } = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(onRequest(request(), { ...ctx, signal: controller.signal }), /cancelled/);
  assert.deepEqual(await readdir(directory), []);
});

test("marker carries the hook's model item count so the middleware need not rescan", async (t) => {
  const { ctx } = await fixture(t);
  const input = [{ role: "user", content: "a" }, { type: "message", role: "assistant", content: [] },
    { type: "function_call", name: "x", arguments: "{}", call_id: "c" }];
  const out = await onRequest(request({ input }), ctx);
  const { historyUsage } = await import("../session-turn-limit.middleware.mjs");
  assert.equal(out[marker].modelItems, historyUsage({ input }).modelItems);
});

test("expired counter and scratch files are swept in the background, live ones are kept", async (t) => {
  const { directory, ctx } = await fixture(t);
  const { utimes } = await import("node:fs/promises");
  const old = path.join(directory, "a".repeat(64) + ".json");
  const scratch = path.join(directory, "b".repeat(64) + ".1.ff.tmp");
  const foreign = path.join(directory, "notes.json");
  for (const file of [old, scratch, foreign]) {
    await writeFile(file, "{}");
    const past = new Date(Date.now() - 30 * 86_400_000);
    await utimes(file, past, past);
  }
  await onRequest(request(), ctx);
  for (let i = 0; i < 50 && (await readdir(directory)).includes(path.basename(old)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const files = await readdir(directory);
  assert.equal(files.includes(path.basename(old)), false);
  assert.equal(files.includes(path.basename(scratch)), false);
  assert.ok(files.includes("notes.json"));
  assert.equal(files.filter((f) => /^[a-f0-9]{64}\.json$/.test(f)).length, 1);
});

test("stateTtlDays 0 disables sweeping", async (t) => {
  const { directory, ctx } = await fixture(t);
  const { utimes } = await import("node:fs/promises");
  const old = path.join(directory, "c".repeat(64) + ".json");
  await writeFile(old, "{}");
  const past = new Date(Date.now() - 30 * 86_400_000);
  await utimes(old, past, past);
  await onRequest(request(), { ...ctx, options: { ...ctx.options, stateTtlDays: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok((await readdir(directory)).includes(path.basename(old)));
});

test("durableWrites keeps the same counting behaviour", async (t) => {
  const { ctx } = await fixture(t);
  const options = { ...ctx.options, durableWrites: true };
  for (let n = 1; n <= 3; n++) assert.equal((await onRequest(request(), { ...ctx, options }))[marker].attempts, n);
});

test("a removed state directory is recreated without losing the request", async (t) => {
  const { directory, ctx } = await fixture(t);
  await onRequest(request(), ctx);
  await rm(directory, { recursive: true, force: true });
  assert.equal((await onRequest(request(), ctx))[marker].attempts, 1);
});

test("an empty (torn) state file triggers early instead of resetting", async (t) => {
  const { directory, ctx } = await fixture(t);
  await onRequest(request(), ctx);
  const [file] = (await readdir(directory)).filter((f) => f.endsWith(".json"));
  await writeFile(path.join(directory, file), "");
  assert.equal((await onRequest(request(), ctx))[marker].attempts, 101);
});
