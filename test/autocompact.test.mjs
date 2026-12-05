import assert from "node:assert/strict";
import test from "node:test";
import { onRequest, onProvider, onEvent, onResponse } from "../session-turn-limit.middleware.mjs";

const marker = "__magpie_turn_limit";
const provider = { id: "chatflowsai", origin: "https://ai.chatflowsai.com" };
const request = (attempts) => ({ model: "auto/gpt-6-astra", input: [{ role: "user", content: "Continue" }],
  client_metadata: { session_id: "fixture-session", "x-codex-window-id": "fixture-session:0" },
  [marker]: { version: 1, attempts } });
const context = (attempts, extra = {}, body = request(attempts)) => {
  const ctx = { protocol: "responses", path: "/v1/responses", status: 200, provider, state: {}, options: {}, ...extra };
  onRequest(body, ctx);
  onProvider(body, ctx);
  return ctx;
};
const response = () => ({ id: "response-fixture", object: "response", status: "completed", error: null,
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
  usage: { input_tokens: 65000, output_tokens: 2, total_tokens: 65002,
    input_tokens_details: { cached_tokens: 64000 }, output_tokens_details: { reasoning_tokens: 1 } } });

test("round 99 passes unchanged and rounds 100 and 101 signal while preserving content and billed token fields", () => {
  const event = { type: "response.completed", sequence_number: 5, response: response() };
  const original = structuredClone(event);
  assert.equal(onEvent(event, context(99)), undefined);
  for (const n of [100, 101, 110]) {
    const result = onEvent(event, context(n));
    assert.equal(result.response.usage.total_tokens, 1000000000);
    const restored = structuredClone(result);
    restored.response.usage.total_tokens = 65002;
    assert.deepEqual(restored, original);
  }
  assert.deepEqual(event, original);
});

test("non-streaming completed JSON replies receive the same signal", () => {
  assert.equal(onResponse(response(), context(99)), undefined);
  for (const n of [100, 101]) {
    assert.equal(onResponse(response(), context(n)).usage.total_tokens, 1000000000);
  }
  assert.equal(onResponse(response(), context(100, { status: 400 })), undefined);
});

test("missing upstream usage yields a complete Codex-compatible usage shape", () => {
  for (const usage of [undefined, null, {}]) {
    const result = onEvent({ type: "response.completed", response: { ...response(), usage } }, context(100));
    assert.deepEqual(result.response.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 1000000000 });
  }
});

test("private count marker is stripped before routing without changing input or session identity", () => {
  const body = request(100);
  const original = structuredClone(body);
  const cleaned = onRequest(body, { state: {} });
  assert.equal(Object.hasOwn(cleaned, marker), false);
  delete original[marker];
  assert.deepEqual(cleaned, original);
  assert.equal(body[marker].attempts, 100);
});

test("invalid or missing markers never signal and reused runtimes do not retain prior counts", () => {
  for (const value of [null, {}, { version: 2, attempts: 100 }, { version: 1, attempts: "100" },
    { version: 1, attempts: Infinity }, { version: 1, attempts: -1 }]) {
    const body = { ...request(100), [marker]: value };
    assert.equal(onResponse(response(), context(100, {}, body)), undefined);
    assert.equal(Object.hasOwn(onRequest(body, { state: {} }), marker), false);
  }
  const ctx = context(100);
  onRequest({}, ctx);
  assert.equal(onResponse(response(), ctx), undefined);
});

test("compact replies, failed replies, disabled plugin and other providers never signal", () => {
  for (const extra of [{ options: { off: true } }, { provider: { id: "other" } },
    { protocol: "chat" }, { path: "/v1/responses/compact" }]) {
    assert.equal(onResponse(response(), context(100, extra)), undefined);
  }
  const body = request(100);
  body.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ request_kind: "compaction" });
  assert.equal(onResponse(response(), context(100, {}, body)), undefined);
  for (const status of ["failed", "incomplete", "in_progress"]) {
    assert.equal(onResponse({ ...response(), status }, context(100)), undefined);
  }
  assert.equal(onResponse({ ...response(), error: { code: "other" } }, context(100)), undefined);
});

test("threshold options work and a naturally larger total is never lowered", () => {
  const options = { turnLimit: 3, signalTokens: 300000 };
  assert.equal(onResponse(response(), context(2, { options })), undefined);
  assert.equal(onResponse(response(), context(3, { options })).usage.total_tokens, 300000);
  const high = response();
  high.usage.total_tokens = 400000;
  assert.equal(onResponse(high, context(3, { options })).usage.total_tokens, 400000);
});

test("invalid request thresholds fall back to the default 100-request boundary", () => {
  for (const turnLimit of ["invalid", 0, -1, 1.5, NaN, Infinity]) {
    const options = { turnLimit };
    assert.equal(onResponse(response(), context(99, { options })), undefined);
    assert.equal(onResponse(response(), context(100, { options })).usage.total_tokens, 1000000000);
    assert.equal(onEvent({ type: "response.completed", response: response() }, context(101, { options }))
      .response.usage.total_tokens, 1000000000);
  }
});

const inputItems = (count) => Array.from({ length: count }, () => ({ type: "message", role: "assistant", content: "History" }));

test("native history items trigger at 100 items before 100 requests, counting the current response as well", () => {
  const body = { ...request(50), input: inputItems(98) };
  const reply = response();
  assert.equal(onResponse(reply, context(50, {}, body)), undefined);
  reply.output.push({ type: "function_call", call_id: "call-parallel", name: "example", arguments: "{}" });
  const original = structuredClone(reply);
  const result = onResponse(reply, context(50, {}, body));
  assert.equal(result.usage.total_tokens, 1000000000);
  assert.deepEqual(result.output, original.output);
  assert.deepEqual(reply, original);
  assert.equal(onEvent({ type: "response.completed", response: reply }, context(50, {}, body)).response.usage.total_tokens, 1000000000);
});

test("item thresholds can be configured or disabled without disabling the request limit", () => {
  const body = { ...request(5), input: inputItems(9) };
  assert.equal(onResponse(response(), context(5, { options: { modelItemLimit: 10 } }, body)).usage.total_tokens, 1000000000);
  assert.equal(onResponse(response(), context(5, { options: { modelItemLimit: 11 } }, body)), undefined);
  assert.equal(onResponse(response(), context(5, { options: { modelItemLimit: 0 } }, body)), undefined);
  assert.equal(onResponse(response(), context(99, { options: { modelItemLimit: 0 } })), undefined);
  assert.equal(onResponse(response(), context(100, { options: { modelItemLimit: 0 } })).usage.total_tokens, 1000000000);
  assert.equal(onResponse(response(), context(3, { options: { turnLimit: 10, modelItemLimit: "invalid" } },
    { ...body, __magpie_turn_limit: { version: 1, attempts: 3 } })).usage.total_tokens, 1000000000);
});

test("large histories cannot bypass missing hooks, provider scope, disabled state or compaction exclusions", () => {
  const body = { ...request(1), input: inputItems(100) };
  const missing = { ...body };
  delete missing.__magpie_turn_limit;
  assert.equal(onResponse(response(), context(1, {}, missing)), undefined);
  for (const extra of [{ provider: { id: "other" } }, { options: { off: true } },
    { protocol: "chat" }, { path: "/v1/responses/compact" }]) {
    assert.equal(onResponse(response(), context(1, extra, body)), undefined);
  }
  for (const client_metadata of [
    { request_kind: "compaction" },
    { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) },
    JSON.stringify({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) }),
  ]) assert.equal(onResponse(response(), context(1, {}, { ...body, client_metadata })), undefined);
  const prompt = { ...body, input: [...body.input, { role: "user", content:
    "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize." }] };
  assert.equal(onResponse(response(), context(1, {}, prompt)), undefined);
  const ctx = context(1, {}, body);
  onRequest(request(1), ctx);
  assert.equal(onResponse(response(), ctx), undefined);
});

test("middleware reuses the hook's modelItems and falls back for older markers", () => {
  const items = [{ role: "user", content: "a" }, { type: "message", role: "assistant", content: [] }];
  const withCount = { ...request(5), input: items, [marker]: { version: 1, attempts: 5, modelItems: 7 } };
  const legacy = { ...request(5), input: items, [marker]: { version: 1, attempts: 5 } };
  const bad = { ...request(5), input: items, [marker]: { version: 1, attempts: 5, modelItems: -3 } };
  const a = { state: {} }, b = { state: {} }, c = { state: {} };
  onRequest(withCount, a); onRequest(legacy, b); onRequest(bad, c);
  const key = Object.keys(a.state).find((k) => /ModelItems$/.test(k));
  assert.equal(a.state[key], 7);
  assert.equal(b.state[key], c.state[key]);
  assert.equal(Object.hasOwn(onRequest(withCount, { state: {} }), marker), false);
});
