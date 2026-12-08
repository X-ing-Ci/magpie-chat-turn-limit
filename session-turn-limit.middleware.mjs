// Magpie gateway middleware; no Node/Bun imports or network requests.
// Install the package directory to include the durable request counter hook.
// Options: { off: false, turnLimit: 100, modelItemLimit: 100,
//            signalTokens: 1000000000, providers: [...], origins: [...] }
// See README for the default community relay scope and selector overrides.
// After reply 100 (or the model-item limit), signal native auto-compaction.
// Only total_tokens changes; upstream input/output/cache billing stays intact.

export const events = ["response.completed", "response.failed", "error"];

const SOURCE_CODE = "session_turn_limit_exceeded";
const CONTEXT_CODE = "context_length_exceeded";
const STATE_KEY = "sessionTurnLimitCompaction";
const COUNT_KEY = "sessionTurnLimitAttempts";
const ITEMS_KEY = "sessionTurnLimitModelItems";
const PROVIDER_KEY = "sessionTurnLimitProvider";
const MARKER = "__magpie_turn_limit";
// Exact local IDs (including documented aliases) or exact public API origins.
// Do not match name fragments: "apikey" is a particular relay, not any API key.
const DEFAULT_PROVIDERS = [
  "chatflowsai", "omniai", "apikey", "https-apikey-casa-v1",
  "xingchi", "xingchiapi",
];
const DEFAULT_ORIGINS = [
  "https://ai.chatflowsai.com", "https://sub.omniai.cc", "https://apikey.casa",
  "https://xingchiapi.com",
];
const SUMMARY_PREFIX = "Another language model started to solve this problem and produced a summary of its thinking process.";
const COMPACT_PROMPTS = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION.",
  "You are doing a CONTEXT CHECKPOINT COMPACTION.",
];

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function log(message) {
  // Magpie and ai-toolbox both expose console inside the middleware sandbox.
  // Keep the diagnostic optional so a host without console still applies the response.
  try { console.log("[magpie-chat-turn-limit] " + message); } catch { /* console is optional */ }
}

function metadataObject(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return object(value) ? value : undefined;
}

export function turnMetadata(body) {
  for (const raw of [body.client_metadata, body.metadata]) {
    const metadata = metadataObject(raw);
    if (!metadata) continue;
    const nested = metadataObject(metadata["x-codex-turn-metadata"]);
    if (nested) return nested;
    if (typeof metadata.request_kind === "string" || object(metadata.compaction)) return metadata;
  }
  return {};
}

function compactMetadata(value) {
  value = metadataObject(value);
  if (!value) return false;
  return value.request_kind === "compaction" || object(value.compaction);
}

// Equivalent to joining all text parts with "\n", trimming leading whitespace
// and testing startsWith, without copying large tool or attachment text.
// The separators are whitespace and no prefix contains "\n", so a prefix can
// only match inside the first text part that holds a non-whitespace character.
function startsWithText(content, prefixes) {
  if (typeof content === "string") {
    const first = content.trimStart();
    return prefixes.some((prefix) => first.startsWith(prefix));
  }
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!object(part) || (part.type !== "input_text" && part.type !== "text") ||
      typeof part.text !== "string") continue;
    const first = part.text.trimStart();
    if (first) return prefixes.some((prefix) => first.startsWith(prefix));
  }
  return false;
}

const SUMMARY_PREFIXES = [SUMMARY_PREFIX];

export function compactionRequest(body, ctx) {
  if (/\/responses\/compact\/?(?:\?|$)/.test(ctx.path || "")) return true;
  for (const raw of [body.client_metadata, body.metadata]) {
    const metadata = metadataObject(raw);
    if (compactMetadata(metadata)) return true;
    if (object(metadata) && compactMetadata(metadata["x-codex-turn-metadata"])) return true;
  }

  // Older Codex local compaction uses a standard final user prompt.
  // Inspect only the final input item; an older summary instruction in the
  // history must not disable this plugin for every subsequent request.
  if (typeof body.input === "string") return startsWithText(body.input, COMPACT_PROMPTS);
  if (!Array.isArray(body.input) || !body.input.length) return false;
  const last = body.input[body.input.length - 1];
  return object(last) && last.role === "user" && startsWithText(last.content, COMPACT_PROMPTS);
}

// Callers pass only plain objects.
function modelItem(item) {
  const type = item.type;
  return item.role === "assistant" || type === "reasoning" || type === "item_reference" ||
    (typeof type === "string" && type.endsWith("_call"));
}

// History cannot reveal every HTTP request (for example failed requests).
// Estimate reply groups without treating parallel tools or multiple messages
// in one model response as independent requests. Count native items separately:
// some providers enforce their limit against the submitted history instead.
export function historyUsage(body) {
  let replies = 0;
  let modelItems = 0;
  let inReply = false;
  const input = body?.input;
  if (!Array.isArray(input)) return { replies, modelItems };
  // One linear pass; each item is classified once and no text is copied.
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (!object(item)) continue;
    const type = item.type;
    const model = modelItem(item);
    if (model) modelItems++;
    if (type === "compaction" || (item.role === "user" &&
      (type === undefined || type === "message") &&
      startsWithText(item.content, SUMMARY_PREFIXES))) {
      // Only the request estimate resets at an actual summary boundary.
      // Native items retained before that boundary are still sent upstream.
      replies = 0;
      inReply = false;
    } else if (type === "item_reference") {
      // A reference does not identify a new model reply.
      continue;
    } else if (model) {
      if (!inReply) replies++;
      inReply = true;
    } else if (typeof item.role === "string" ||
      (typeof type === "string" && type.endsWith("_output"))) {
      inReply = false;
    }
  }
  return { replies, modelItems };
}

export function onRequest(body, ctx) {
  if (!object(ctx.state)) ctx.state = {};
  // Always overwrite request-local state; Magpie pools JS runtimes.
  const compaction = object(body) && compactionRequest(body, ctx);
  ctx.state[STATE_KEY] = compaction;
  ctx.state[COUNT_KEY] = 0;
  ctx.state[ITEMS_KEY] = 0;
  if (compaction) log("检测到压缩请求，跳过计数与改写");
  if (!object(body) || !Object.prototype.hasOwnProperty.call(body, MARKER)) return;
  const marker = body[MARKER];
  if (object(marker) && marker.version === 1 && Number.isSafeInteger(marker.attempts) && marker.attempts > 0) {
    ctx.state[COUNT_KEY] = marker.attempts;
    // The hook already scanned this exact body; reuse its count. Older hooks
    // omit it, so fall back to a local scan.
    ctx.state[ITEMS_KEY] = Number.isSafeInteger(marker.modelItems) && marker.modelItems >= 0
      ? marker.modelItems : historyUsage(body).modelItems;
  }
  // This is a private hook-to-middleware message, never an upstream API field.
  const clean = { ...body };
  delete clean[MARKER];
  return clean;
}

// Declaring this hook makes Magpie attach the actual tried provider to ctx.
// It is refreshed on fallback, so routing groups are scoped to the provider
// that actually answered, not the group's public model name.
//
// ai-toolbox only exposes `provider` to onProvider, not to onEvent/onResponse.
// Keep the last attempt in request-local state so the response hooks can use it.
export function onProvider(body, ctx) {
  if (!object(ctx) || !object(ctx.state) || !object(ctx.provider)) return;
  const provider = ctx.provider;
  if (typeof provider.id !== "string" || !provider.id) return;
  ctx.state[PROVIDER_KEY] = typeof provider.origin === "string" && provider.origin
    ? { id: provider.id, origin: provider.origin }
    : { id: provider.id };
}

function activeProvider(ctx) {
  if (object(ctx.provider)) return ctx.provider;
  const saved = ctx.state && ctx.state[PROVIDER_KEY];
  return object(saved) ? saved : undefined;
}

function providerLabel(ctx) {
  const provider = activeProvider(ctx);
  return object(provider) && typeof provider.id === "string" && provider.id
    ? provider.id : "unknown";
}

function logErrorRewrite(ctx) {
  log("错误已改写：" + SOURCE_CODE + " -> " + CONTEXT_CODE + "，provider=" + providerLabel(ctx));
}

function enabled(ctx) {
  const options = object(ctx.options) ? ctx.options : {};
  if (options.off || ctx.protocol !== "responses") return false;
  // If onRequest failed/timed out, we cannot establish whether this was a
  // compaction request. Leave the error alone in that case as well.
  if (!ctx.state || ctx.state[STATE_KEY] !== false) return false;
  if (/\/responses\/compact\/?(?:\?|$)/.test(ctx.path || "")) return false;
  const provider = activeProvider(ctx);
  if (!object(provider)) return false;
  const ids = options.providers === undefined ? DEFAULT_PROVIDERS : options.providers;
  const origins = options.origins === undefined ? DEFAULT_ORIGINS : options.origins;
  if (Array.isArray(ids) && ids.some((id) => typeof id === "string" && id === provider.id)) return true;
  if (typeof provider.origin !== "string" || !Array.isArray(origins)) return false;
  const origin = provider.origin.toLowerCase().replace(/\/+$/, "");
  return origins.some((entry) => typeof entry === "string" &&
    entry.toLowerCase().replace(/\/+$/, "") === origin);
}

function isTurnLimit(error) {
  if (typeof error === "string") return /\bsession_turn_limit_exceeded\b/i.test(error);
  if (!object(error)) return false;
  const code = typeof error.code === "string" ? error.code.toLowerCase() : "";
  const type = typeof error.type === "string" ? error.type.toLowerCase() : "";
  if (code === SOURCE_CODE || type === SOURCE_CODE) return true;
  // Magpie can wrap the upstream code in a provider-prefixed error message.
  // A concrete unrelated error code still wins over a quoted diagnosis.
  const wrappers = ["", "error", "upstream_error", "invalid_request_error",
    "api_error", "server_error", "bad_request", "unknown_error"];
  if (!wrappers.includes(code) || !wrappers.includes(type)) return false;
  return typeof error.message === "string" && /\bsession_turn_limit_exceeded\b/i.test(error.message);
}

function normalized(error) {
  const result = object(error) ? { ...error } : { message: error };
  // The message retains the upstream diagnosis even after its code changes.
  const message = typeof result.message === "string" ? result.message : "";
  result.code = CONTEXT_CODE;
  result.type = "invalid_request_error";
  result.message = message.includes(SOURCE_CODE) ? message :
    "[" + SOURCE_CODE + "] " + (message || "The provider's conversation turn limit was reached. Run /compact and continue.");
  return result;
}

function compactionSignal(response, ctx) {
  const options = object(ctx.options) ? ctx.options : {};
  const limit = Number.isSafeInteger(options.turnLimit) && options.turnLimit > 0
    ? options.turnLimit : 100;
  // A valid native-hook reservation also establishes the thread/window and
  // excludes prewarm/memory requests. History alone must not bypass that scope.
  if (!(ctx.state[COUNT_KEY] > 0) || !object(response) || response.status !== "completed" || response.error) return;
  const itemLimit = options.modelItemLimit === 0 ? 0 :
    (Number.isSafeInteger(options.modelItemLimit) && options.modelItemLimit > 0 ? options.modelItemLimit : limit);
  const outputItems = Math.max(1, historyUsage({ input: response.output }).modelItems);
  const items = ctx.state[ITEMS_KEY] + outputItems;
  if (ctx.state[COUNT_KEY] < limit && (!itemLimit || items < itemLimit)) return;
  const signal = Number.isSafeInteger(options.signalTokens) && options.signalTokens > 0
    ? options.signalTokens : 1000000000;
  const usage = object(response.usage) ? response.usage : {};
  log("已发送自动压缩信号：provider=" + providerLabel(ctx) +
    " attempts=" + ctx.state[COUNT_KEY] + " items=" + items +
    " turnLimit=" + limit + " itemLimit=" + itemLimit);
  // Codex reads last usage.total_tokens for auto-compaction. Raising only this
  // field avoids the cumulative-token bug in the context_length_exceeded path.
  // Magpie measures upstream usage before response middleware runs.
  return { ...response, usage: {
    input_tokens: 0, output_tokens: 0, ...usage,
    total_tokens: Math.max(usage.total_tokens || 0, signal),
  } };
}

export function onEvent(event, ctx) {
  if (!enabled(ctx) || !object(event)) return;
  if (event.type === "response.completed") {
    const response = compactionSignal(event.response, ctx);
    if (response) return { ...event, response };
  }
  if (event.type === "response.failed" && object(event.response) && isTurnLimit(event.response.error)) {
    logErrorRewrite(ctx);
    return { ...event, response: { ...event.response, error: normalized(event.response.error) } };
  }
  if (event.type === "error") {
    if (isTurnLimit(event.error)) {
      logErrorRewrite(ctx);
      return { ...event, error: normalized(event.error) };
    }
    if (isTurnLimit(event)) {
      // Keep the flat code/message for consumers of the original event shape,
      // and also supply the error object read by Codex's Responses parser.
      const error = normalized(event);
      delete error.sequence_number;
      logErrorRewrite(ctx);
      return { ...event, code: CONTEXT_CODE, message: error.message, error };
    }
  }
}

export function onResponse(body, ctx) {
  if (!enabled(ctx) || !object(body)) return;
  if (ctx.status >= 200 && ctx.status < 300) {
    const response = compactionSignal(body, ctx);
    if (response) return response;
  }
  if (isTurnLimit(body.error)) {
    logErrorRewrite(ctx);
    return { ...body, error: normalized(body.error) };
  }
  if (body.type === "response.failed" && object(body.response) && isTurnLimit(body.response.error)) {
    logErrorRewrite(ctx);
    return { ...body, response: { ...body.response, error: normalized(body.response.error) } };
  }
  // Flat error envelopes are considered only for an actual failed HTTP reply.
  if (ctx.status >= 400 && isTurnLimit(body)) {
    const error = normalized(body);
    logErrorRewrite(ctx);
    return { ...body, code: CONTEXT_CODE, message: error.message, error };
  }
}
