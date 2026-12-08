import assert from "node:assert/strict";
import test from "node:test";
import { onRequest, onProvider, onResponse, onEvent, events } from "../session-turn-limit.middleware.mjs";

const SOURCE = "session_turn_limit_exceeded";
const TARGET = "context_length_exceeded";
const message = "当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话。";
const error = () => ({ code: SOURCE, type: "invalid_request_error", message, request_id: "request-fixture" });
const context = (overrides = {}, request = {}) => {
  const ctx = { protocol: "responses", path: "/v1/responses", status: 400,
    model: "group/example", state: {}, options: {},
    provider: { id: "chatflowsai", origin: "https://ai.chatflowsai.com" }, ...overrides };
  onRequest(request, ctx);
  return ctx;
};

test("exports the provider hook and completion/error SSE event list", () => {
  assert.equal(typeof onProvider, "function");
  assert.deepEqual(events, ["response.completed", "response.failed", "error"]);
});

test("HTTP 400 error retains diagnostics and does not mutate the source", () => {
  const body = { error: error(), request_id: "outer-fixture" };
  const original = structuredClone(body);
  const result = onResponse(body, context());
  assert.equal(result.error.code, TARGET);
  assert.equal(result.error.type, "invalid_request_error");
  assert.equal(result.error.request_id, "request-fixture");
  assert.equal(result.request_id, "outer-fixture");
  assert.ok(result.error.message.includes(message));
  assert.ok(result.error.message.includes(SOURCE));
  assert.deepEqual(body, original);
});

test("stream response.failed retains id, usage, sequence and partial output", () => {
  const body = { type: "response.failed", sequence_number: 4,
    response: { id: "resp-fixture", status: "failed", output: [{ text: "partial" }],
      usage: { input_tokens: 123 }, error: error() } };
  const original = structuredClone(body);
  const result = onEvent(body, context({ status: undefined }));
  assert.equal(result.response.error.code, TARGET);
  assert.equal(result.response.id, "resp-fixture");
  assert.equal(result.sequence_number, 4);
  assert.deepEqual(result.response.output, original.response.output);
  assert.deepEqual(result.response.usage, original.response.usage);
  assert.deepEqual(body, original);
});

test("matches the user's provider-wrapped error inside the failure message", () => {
  const wrapped = "[https://ai.chatflowsai.com]: " + message +
    " (HTTP 400, session_turn_limit_exceeded, request id 0bfe8245-898d-4276-bb2c-57b3ffc7d949)";
  const result = onEvent({ type: "response.failed", response: {
    error: { code: "upstream_error", message: wrapped } } }, context());
  assert.equal(result.response.error.code, TARGET);
  assert.equal(result.response.error.message, wrapped);
});

test("normalizes nested, flat and string SSE errors", () => {
  for (const body of [
    { type: "error", error: error() },
    { ...error(), type: "error", sequence_number: 2 },
    { type: "error", error: SOURCE + ": " + message },
  ]) {
    const result = onEvent(body, context());
    assert.equal(result.error.code, TARGET);
    assert.equal(result.type, "error");
  }
});

test("normalizes flat HTTP and embedded failed-response envelopes", () => {
  assert.equal(onResponse(error(), context()).error.code, TARGET);
  assert.equal(onResponse({ type: "response.failed", response: { error: error() } },
    context()).response.error.code, TARGET);
  assert.equal(onResponse({ error: SOURCE }, context()).error.code, TARGET);
});

test("does not remap a non-target provider or a lookalike domain", () => {
  for (const provider of [
    { id: "other", origin: "https://other.example" },
    { id: "other", origin: "https://ai.chatflowsai.com.attacker.example" },
    {}, undefined,
  ]) assert.equal(onResponse({ error: error() }, context({ provider })), undefined);
});

test("supports the exact origin under a different local provider id", () => {
  const ctx = context({ provider: { id: "renamed", origin: "https://ai.chatflowsai.com" } });
  assert.equal(onResponse({ error: error() }, ctx).error.code, TARGET);
});

const relayScope = [
  { ids: ["chatflowsai"], origins: ["https://ai.chatflowsai.com"] },
  { ids: ["omniai"], origins: ["https://sub.omniai.cc"] },
  { ids: ["apikey", "https-apikey-casa-v1"], origins: ["https://apikey.casa"] },
  { ids: ["xingchi", "xingchiapi"], origins: ["https://xingchiapi.com"] },
];

for (const { ids, origins } of relayScope) {
  test(`default relay scope: ${ids[0]} IDs and origins independently enable signals and error compatibility`, () => {
    const providers = [
      ...ids.map((id) => ({ id, origin: "https://unrelated.example" })),
      ...origins.flatMap((origin) => [
        { id: "custom-local-name", origin },
        { id: "custom-local-name", origin: origin.toUpperCase() + "/" },
      ]),
    ];
    for (const provider of providers) {
      const request = { __magpie_turn_limit: { version: 1, attempts: 100 } };
      const success = { status: "completed", output: [], usage: { total_tokens: 7 } };
      const ctx = context({ provider, status: 200 }, request);
      assert.equal(onResponse(success, ctx).usage.total_tokens, 1000000000);
      assert.equal(onEvent({ type: "response.completed", response: success }, ctx).response.usage.total_tokens, 1000000000);
      assert.equal(onResponse({ error: error() }, context({ provider })).error.code, TARGET);
      assert.equal(onEvent({ type: "response.failed", response: { error: error() } }, ctx).response.error.code, TARGET);
    }
  });
}

test("relay matching rejects API-key name fragments and domains embedded in other URLs", () => {
  const providers = [
    { id: "anyrouter", origin: "https://anyrouter.top" },
    { id: "anyrouter-2", origin: "https://anyrouter.top" },
    { id: "apifuli", origin: "https://apifuli.com" },
    { id: "api666-zzzcoding", origin: "https://api666.zzzcoding.org" },
    { id: "https-cn2-s2api-top", origin: "https://cn2.s2api.top" },
    { id: "https-cn2-s2api-top", origin: "https://api.s2api.top" },
    { id: "my-apikey-test" }, { id: "apikey-openai" }, { id: "chatflowsai-copy" },
    { id: "openai", origin: "https://api.openai.com" },
    { id: "renamed", origin: "https://other.example/apikey" },
    { id: "renamed", origin: "https://other.example?apikey=fixture" },
    ...relayScope.flatMap(({ origins }) => origins.flatMap((origin) => [
      { origin: origin + ".attacker.example" },
      { origin: origin + "@attacker.example" },
      { origin: "https://other.example?upstream=" + origin },
      { origin: origin + "/v1" },
    ])),
  ];
  for (const provider of providers) {
    assert.equal(onResponse({ error: error() }, context({ provider })), undefined);
    const ctx = context({ provider, status: 200 }, { __magpie_turn_limit: { version: 1, attempts: 100 } });
    assert.equal(onResponse({ status: "completed", output: [] }, ctx), undefined);
  }
});

test("explicit selectors fully replace each default list and empty lists disable every relay", () => {
  for (const { ids, origins } of relayScope) {
    const provider = { id: ids[0], origin: origins[0] };
    for (const options of [
      { providers: [], origins: [] },
      { providers: ["custom-only"], origins: ["https://custom.example"] },
    ]) assert.equal(onResponse({ error: error() }, context({ provider, options })), undefined);
    assert.equal(onResponse({ error: error() }, context({ provider, options: { providers: [] } })).error.code, TARGET);
    assert.equal(onResponse({ error: error() }, context({ provider, options: { origins: [] } })).error.code, TARGET);
  }
});

test("uses the last provider after routing fallback", () => {
  const ctx = context();
  ctx.provider = { id: "unrelated", origin: "https://other.example" };
  onProvider({}, ctx);
  assert.equal(onResponse({ error: error() }, ctx), undefined);
  ctx.provider = { id: "custom-local-name", origin: "https://sub.omniai.cc" };
  onProvider({}, ctx);
  assert.equal(onResponse({ error: error() }, ctx).error.code, TARGET);
});

test("ai-toolbox: provider id captured by onProvider reaches the response hooks", () => {
  const request = { __magpie_turn_limit: { version: 1, attempts: 100 } };
  const ctx = context({ provider: undefined, status: 200,
    options: { providers: ["custom-x"], origins: [] } }, request);
  // ai-toolbox gives provider only to onProvider; the later hooks share state.
  onProvider({}, { state: ctx.state, provider: { id: "custom-x" } });
  const success = { status: "completed", output: [], usage: { total_tokens: 7 } };
  assert.equal(onResponse(success, ctx).usage.total_tokens, 1000000000);
  assert.equal(onEvent({ type: "response.completed", response: success }, ctx)
    .response.usage.total_tokens, 1000000000);
  assert.equal(onResponse({ error: error() }, ctx).error.code, TARGET);
  assert.equal(onEvent({ type: "response.failed", response: { error: error() } }, ctx)
    .response.error.code, TARGET);
});

test("ai-toolbox: a captured provider outside the configured ids stays inert", () => {
  const request = { __magpie_turn_limit: { version: 1, attempts: 100 } };
  const ctx = context({ provider: undefined, status: 200 }, request);
  onProvider({}, { state: ctx.state, provider: { id: "other" } });
  assert.equal(onResponse({ error: error() }, ctx), undefined);
  assert.equal(onResponse({ status: "completed", output: [] }, ctx), undefined);
});

test("diagnostics report compaction requests, signals and error rewrites", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const compaction = context({}, { client_metadata: { request_kind: "compaction" } });
  assert.ok(log.mock.calls.some((call) =>
    String(call.arguments[0]).includes("检测到压缩请求")));
  assert.equal(compaction.state.sessionTurnLimitCompaction, true);

  const request = { __magpie_turn_limit: { version: 1, attempts: 100 } };
  const ctx = context({ status: 200 }, request);
  onResponse({ status: "completed", output: [], usage: { total_tokens: 7 } }, ctx);
  assert.ok(log.mock.calls.some((call) => {
    const message = String(call.arguments[0]);
    return message.includes("已发送自动压缩信号") &&
      message.includes("provider=chatflowsai") &&
      message.includes("attempts=100");
  }));

  onResponse({ error: error() }, ctx);
  assert.ok(log.mock.calls.some((call) =>
    String(call.arguments[0]).includes("错误已改写") &&
    String(call.arguments[0]).includes("context_length_exceeded")));
});

test("provider selectors can be changed or explicitly disabled", () => {
  const ctx = context({ provider: { id: "custom" }, options: { providers: ["custom"], origins: [] } });
  assert.equal(onResponse({ error: error() }, ctx).error.code, TARGET);
  for (const options of [{ off: true }, { providers: [], origins: [] },
    { providers: "*", origins: "*" }]) {
    assert.equal(onResponse({ error: error() }, context({ options })), undefined);
  }
});

test("other protocols, other errors and successful quoted text pass through", () => {
  for (const protocol of ["chat", "anthropic", "gemini"]) {
    assert.equal(onResponse({ error: error() }, context({ protocol })), undefined);
  }
  for (const code of ["rate_limit_exceeded", "insufficient_quota", TARGET, "invalid_api_key"]) {
    assert.equal(onResponse({ error: { code, message: "failed" } }, context()), undefined);
    assert.equal(onResponse({ error: { code, message: "Earlier error: " + SOURCE } }, context()), undefined);
  }
  assert.equal(onResponse({ error: { type: "authentication_error", message: SOURCE } }, context()), undefined);
  for (const body of [
    { type: "response.output_text.delta", delta: SOURCE },
    { type: "response.completed", response: { output: [{ text: SOURCE }], usage: { input_tokens: 55 } } },
    { type: "response.failed", response: { error: { message: "conversation reached 100 turns" } } },
    null, [], "data: [DONE]",
  ]) assert.equal(onEvent(body, context()), undefined);
  assert.equal(onResponse({ code: SOURCE, message: SOURCE }, context({ status: 200 })), undefined);
});

test("skips remote compact endpoint", () => {
  for (const path of ["/v1/responses/compact", "/responses/compact/", "/v1/responses/compact?x=1"]) {
    assert.equal(onResponse({ error: error() }, context({ path })), undefined);
  }
});

test("skips compaction identified by current and compatibility metadata", () => {
  for (const request of [
    { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) } },
    { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ compaction: { reason: "auto" } }) } },
    { client_metadata: { "x-codex-turn-metadata": { request_kind: "compaction" } } },
    { client_metadata: { request_kind: "compaction" } },
    { metadata: { request_kind: "compaction" } },
  ]) {
    const ctx = context({}, request);
    assert.equal(onResponse({ error: error() }, ctx), undefined);
    assert.equal(onEvent({ type: "response.failed", response: { error: error() } }, ctx), undefined);
  }
});

test("skips the final legacy compact prompt, but not a prompt in older history", () => {
  const prompt = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary.";
  for (const input of [prompt, [{ role: "user", content: prompt }],
    [{ role: "user", content: [{ type: "input_text", text: prompt }] }]]) {
    assert.equal(onResponse({ error: error() }, context({}, { input })), undefined);
  }
  const input = [{ role: "user", content: prompt }, { role: "assistant", content: "summary" },
    { role: "user", content: "continue" }];
  assert.equal(onResponse({ error: error() }, context({}, { input })).error.code, TARGET);
});

test("malformed metadata and reused context do not leave the plugin disabled", () => {
  const ctx = context({}, { client_metadata: { request_kind: "compaction" } });
  onRequest({ client_metadata: { "x-codex-turn-metadata": "invalid JSON" } }, ctx);
  assert.equal(onResponse({ error: error() }, ctx).error.code, TARGET);
});

test("leaves errors alone if request classification did not run", () => {
  const ctx = context();
  ctx.state = {};
  assert.equal(onResponse({ error: error() }, ctx), undefined);
  delete ctx.state;
  assert.equal(onResponse({ error: error() }, ctx), undefined);
});

test("request and provider hooks preserve the request, tools and identity", () => {
  const request = { model: "group/example", input: [{ role: "user", content: "continue" }],
    tools: [{ type: "function", name: "example" }], previous_response_id: "resp-prev",
    prompt_cache_key: "same-session", client_metadata: { session_id: "same-session" } };
  const original = structuredClone(request);
  const ctx = context();
  assert.equal(onRequest(request, ctx), undefined);
  assert.equal(onProvider(request, ctx), undefined);
  assert.deepEqual(request, original);
});
