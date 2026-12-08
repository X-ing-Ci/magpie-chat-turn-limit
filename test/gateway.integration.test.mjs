import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

// This test runs the installed Magpie engine in a disposable portable copy.
// Every provider in that copy points at the HTTP fixture below. No credentials
// or configuration are copied from the user's running Magpie installation.
const binaryLookup = process.env.MAGPIE_TEST_BINARY ? undefined : spawnSync(
  process.platform === "win32" ? "where.exe" : "which", ["magpie"],
  { encoding: "utf8", windowsHide: true },
);
const installedBinary = process.env.MAGPIE_TEST_BINARY || binaryLookup?.stdout?.trim().split(/\r?\n/)[0];
const pluginFile = fileURLToPath(new URL("../session-turn-limit.middleware.mjs", import.meta.url));
const targetProvider = "chatflowsai";
const communityProviders = ["omniai", "apikey", "xingchi"];
const otherProvider = "unrelated-fixture";
const model = "gpt-6";
const originalMessage = "This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session.";

function run(binary, args, env, cwd, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Magpie CLI timed out: ${args.slice(0, 2).join(" ")}`));
    }, timeoutMs);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Magpie CLI exited ${code}: ${args.slice(0, 2).join(" ")}\n${output.slice(-4000)}`));
      else resolve(output);
    });
  });
}

function errorBody(code = "session_turn_limit_exceeded", message = originalMessage) {
  return { error: { type: "invalid_request_error", code, message, param: null } };
}

function completeResponse(text, requestModel) {
  return {
    id: "resp_fixture", object: "response", created_at: 1, status: "completed",
    model: requestModel, error: null,
    output: [{ id: "msg_fixture", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

function eventsFrom(text) {
  return text.split(/\r?\n\r?\n/).flatMap((frame) => {
    const line = frame.split(/\r?\n/).find((item) => item.startsWith("data:"));
    if (!line || line.slice(5).trim() === "[DONE]") return [];
    return [JSON.parse(line.slice(5).trim())];
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "close");
  child.kill();
  let timer;
  try {
    await Promise.race([exited, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The isolated Magpie did not exit")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

test("installed Magpie signals at 100 and rewrites only the intended Responses errors", { timeout: 120_000 }, async (t) => {
  if (!installedBinary) {
    t.skip("Magpie integration binary unavailable; set MAGPIE_TEST_BINARY or add magpie to PATH");
    return;
  }
  try { await access(installedBinary); } catch {
    t.skip(`Magpie integration binary unavailable: ${installedBinary}; set MAGPIE_TEST_BINARY to run this test`);
    return;
  }
  await access(pluginFile);
  const temporaryParent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temporaryParent, "magpie-turn-limit-test-"));
  const portable = path.join(directory, "portable");
  const profile = path.join(directory, "profile");
  await mkdir(path.join(portable, "data"), { recursive: true });
  await mkdir(profile, { recursive: true });
  const binary = path.join(portable, process.platform === "win32" ? "magpie.exe" : "magpie");
  await copyFile(installedBinary, binary);
  await writeFile(path.join(portable, ".portable"), "");

  let gateway;
  let gatewayOutput = "";
  const upstreamCalls = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", owned_by: "fixture" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = JSON.parse(raw); } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(errorBody("fixture_invalid_json", "Invalid fixture request")));
      return;
    }
    upstreamCalls.push({ path: req.url, body });
    const fixture = body.metadata?.fixture || (typeof body.input === "string" ? body.input : undefined);
    if (fixture === "http-limit" || fixture === "http-other" || fixture === "http-quoted") {
      const value = fixture === "http-limit" ? errorBody()
        : fixture === "http-other" ? errorBody("invalid_model", "The fixture model is unavailable; a previous session_turn_limit_exceeded diagnosis is unrelated.")
          : errorBody("invalid_request_error", "A diagnostic quoted session_turn_limit_exceeded in ordinary prose.");
      res.writeHead(400, { "content-type": "application/json", "x-request-id": "fixture-request-id" });
      res.end(JSON.stringify(value));
      return;
    }
    if (fixture === "stream-limit" || fixture === "stream-error") {
      const event = fixture === "stream-limit"
        ? { type: "response.failed", response: { id: "resp_fixture", object: "response", status: "failed", error: errorBody().error } }
        : { ...errorBody().error, type: "error" };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      return;
    }
    const text = "Normal output mentioning session_turn_limit_exceeded must remain unchanged.";
    const response = completeResponse(text, body.model);
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_fixture", output_index: 0, content_index: 0, delta: text })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    }
  });

  t.after(async () => {
    await stop(gateway);
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
    // Verify the fully resolved target before any recursive Windows removal.
    const resolved = await realpath(directory);
    assert.equal(path.dirname(resolved).toLowerCase(), temporaryParent.toLowerCase());
    assert.ok(path.basename(resolved).startsWith("magpie-turn-limit-test-"));
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const upstreamOrigin = await listen(upstream);
  const portReservation = http.createServer();
  const gatewayOrigin = await listen(portReservation);
  await new Promise((resolve) => portReservation.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("MAGPIE_")));
  Object.assign(env, {
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    XDG_CONFIG_HOME: path.join(profile, ".config"),
    XDG_CACHE_HOME: path.join(profile, ".cache"),
    XDG_STATE_HOME: path.join(profile, ".state"),
    MAGPIE_NO_ACCOUNTS: "1",
    MAGPIE_TEST_SANDBOX: profile,
    MAGPIE_ADDR: gatewayOrigin.slice("http://".length),
  });
  const cli = (...args) => run(binary, args, env, portable);
  const dataInfo = await cli("data");
  assert.ok(dataInfo.toLowerCase().replaceAll("\\", "/").includes(path.join(portable, "data").toLowerCase().replaceAll("\\", "/")), "portable data directory was not isolated");
  await cli("plugin", "add", pluginFile);
  for (const id of [targetProvider, ...communityProviders, otherProvider]) {
    await cli("provider", "add", id, `id=${id}`, `responses=${upstreamOrigin}/v1`, `key=fixture-local-only-${id}`, `models=${model}`, "list=off", "errors=pass", "patience=off", "socket=off", "codex=as-sent");
  }
  gateway = spawn(binary, ["serve"], { env, cwd: portable, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  gateway.stdout.on("data", (chunk) => { gatewayOutput = (gatewayOutput + chunk).slice(-8000); });
  gateway.stderr.on("data", (chunk) => { gatewayOutput = (gatewayOutput + chunk).slice(-8000); });
  gateway.on("error", (error) => { gatewayOutput += `\n${error.message}`; });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    assert.equal(gateway.exitCode, null, `isolated Magpie exited before becoming ready:\n${gatewayOutput}`);
    try {
      const health = await fetch(`${gatewayOrigin}/v1/models`, { signal: AbortSignal.timeout(1000) });
      if (health.ok) { ready = true; break; }
    } catch {}
    await delay(200);
  }
  assert.ok(ready, `isolated Magpie did not become ready:\n${gatewayOutput}`);

  async function request(fixture, provider = targetProvider, stream = false, overrides = {}) {
    const before = upstreamCalls.length;
    const body = { model: `${provider}/${model}`, input: fixture, metadata: { fixture }, stream, max_output_tokens: 32, ...overrides };
    const response = await fetch(`${gatewayOrigin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "codex_cli_rs/0.99.0", "originator": "codex_cli_rs" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    assert.equal(upstreamCalls.length, before + 1, `fixture must reach the local upstream exactly once: ${fixture}; ${text}\n${gatewayOutput}`);
    assert.deepEqual(upstreamCalls.at(-1).body.input, body.input, "middleware changed request input");
    assert.equal(Object.hasOwn(upstreamCalls.at(-1).body, "__magpie_turn_limit"), false, "private counter leaked upstream");
    return { response, text };
  }

  for (const id of [targetProvider, ...communityProviders]) {
    await t.test(`${id}: default 99/100 boundary and HTTP/SSE error compatibility`, async () => {
      for (const stream of [false, true]) {
        for (const attempts of [99, 100, 101]) {
          const { response, text } = await request("normal", id, stream, {
            __magpie_turn_limit: { version: 1, attempts },
          });
          assert.equal(response.status, 200);
          const completed = stream
            ? eventsFrom(text).find((event) => event.type === "response.completed")?.response
            : JSON.parse(text);
          assert.equal(completed?.usage?.total_tokens, attempts < 100 ? 15 : 1000000000);
        }
        const { response, text } = await request(stream ? "stream-limit" : "http-limit", id, stream);
        assert.equal(response.status, stream ? 200 : 400);
        const failure = stream
          ? eventsFrom(text).find((event) => event.type === "response.failed")?.response
          : JSON.parse(text);
        assert.equal(failure?.error?.code, "context_length_exceeded");
      }
    });
  }

  await t.test("HTTP 400 error keeps its status and receives the standard error code", async () => {
    const { response, text } = await request("http-limit");
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).error.code, "context_length_exceeded");
  });
  await t.test("SSE response.failed carries the standard error code", async () => {
    const { response, text } = await request("stream-limit", targetProvider, true);
    assert.equal(response.status, 200);
    assert.equal(eventsFrom(text).find((event) => event.type === "response.failed")?.response?.error?.code, "context_length_exceeded");
  });
  await t.test("SSE error carries the standard error code", async () => {
    const { response, text } = await request("stream-error", targetProvider, true);
    assert.equal(response.status, 200);
    assert.ok(eventsFrom(text).some((event) => event.code === "context_length_exceeded" || event.error?.code === "context_length_exceeded" || event.response?.error?.code === "context_length_exceeded"), text);
  });
  await t.test("unrelated provider keeps the original code", async () => {
    const { response, text } = await request("http-limit", otherProvider);
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).error.code, "session_turn_limit_exceeded");
  });
  await t.test("another error is unchanged", async () => {
    const { response, text } = await request("http-other");
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).error.code, "invalid_model");
  });
  await t.test("normal streamed text mentioning the error is unchanged", async () => {
    const { response, text } = await request("normal", targetProvider, true);
    assert.equal(response.status, 200);
    const events = eventsFrom(text);
    const normal = "Normal output mentioning session_turn_limit_exceeded must remain unchanged.";
    assert.equal(events.find((event) => event.type === "response.output_text.delta")?.delta, normal);
    assert.equal(events.find((event) => event.type === "response.completed")?.response?.status, "completed");
  });
  await t.test("compaction request metadata excludes the request", async () => {
    const { response, text } = await request("http-limit", targetProvider, false, {
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) },
    });
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).error.code, "session_turn_limit_exceeded");
  });
  await t.test("a final local compaction instruction excludes the request", async () => {
    const { response, text } = await request("http-limit", targetProvider, false, {
      input: [{ role: "user", content: [{ type: "input_text", text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the conversation." }] }],
    });
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).error.code, "session_turn_limit_exceeded");
  });
  await t.test("an older compaction instruction does not disable a later ordinary request", async () => {
    const { response, text } = await request("http-limit", targetProvider, false, {
      input: [
        { role: "user", content: [{ type: "input_text", text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the conversation." }] },
        { role: "assistant", content: [{ type: "output_text", text: "A previous summary." }] },
        { role: "user", content: [{ type: "input_text", text: "Continue with the original task." }] },
      ],
    });
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).error.code, "context_length_exceeded");
  });
  await t.test("default Magpie error handling still exposes the normalized code", async () => {
    await cli("provider", "set", targetProvider, "errors=magpie");
    // Magpie notices changes made by another process within one second.
    await delay(1100);
    const { response, text } = await request("http-limit", targetProvider, true);
    const messages = (response.headers.get("content-type") || "").includes("event-stream")
      ? eventsFrom(text) : [JSON.parse(text)];
    assert.ok(messages.some((event) => event.error?.code === "context_length_exceeded" || event.response?.error?.code === "context_length_exceeded"), text);
    t.diagnostic(`Default error handling: HTTP ${response.status}, ${response.headers.get("content-type")}`);
  });
  await t.test("loaded middleware has no compile error in the real engine", async () => {
    const listing = await cli("plugin", "list", "--json");
    assert.ok(listing.includes("session-turn-limit"), listing);
    assert.doesNotMatch(listing, /"error"\s*:\s*"[^"\s][^"]*"/);
  });
});
