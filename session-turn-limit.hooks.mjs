// Native Magpie request hook. Bun provides these Node-compatible modules.
// The paired middleware consumes/removes __magpie_turn_limit before routing.
// Count inference attempts conservatively: a cancelled/failed request is not
// refunded, and the final tried provider is known only to the middleware.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactionRequest, historyUsage, turnMetadata } from "./session-turn-limit.middleware.mjs";

const DIRECTORY = path.join(path.dirname(fileURLToPath(import.meta.url)), "state");
const MARKER = "__magpie_turn_limit";
const DEFAULT_LIMIT = 100;
const DEFAULT_TTL_DAYS = 14;
const MAX_ID_LENGTH = 1024;
const MAX_STATE_BYTES = 1024;
// The locked section is a few synchronous syscalls (<2 ms on a 5400 rpm disk
// without fsync). Ten seconds is far beyond any live holder.
const STALE_LOCK_MS = 10_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const ready = new Set();
const swept = new Map();

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH ? value : "";
}

function metadata(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return object(value) ? value : {};
}

function identity(body, ctx) {
  const client = metadata(body.client_metadata);
  const compat = metadata(body.metadata);
  const turn = turnMetadata(body);
  const kind = turn.request_kind ?? client.request_kind ?? compat.request_kind;
  if (kind !== undefined && kind !== "turn") return null;
  // thread_id is the actor; session_id can be shared by parent and subagents.
  const thread = identifier(turn.thread_id) || identifier(client.thread_id) ||
    identifier(compat.thread_id) || identifier(turn.session_id) ||
    identifier(client.session_id) || identifier(compat.session_id) || identifier(ctx.session);
  const window = identifier(client["x-codex-window-id"]) || identifier(turn.window_id) ||
    identifier(client.window_id) || identifier(compat["x-codex-window-id"]) ||
    identifier(compat.window_id) || identifier(turn.context_window_id);
  if (!thread || !window) return null;
  return [identifier(ctx.key?.id), thread, window];
}

function limitOf(options) {
  return Number.isSafeInteger(options.turnLimit) && options.turnLimit > 0 ? options.turnLimit : DEFAULT_LIMIT;
}

function ttlOf(options) {
  const days = options.stateTtlDays;
  if (days === 0) return 0;
  return typeof days === "number" && Number.isFinite(days) && days > 0 ? days * 86_400_000 : DEFAULT_TTL_DAYS * 86_400_000;
}

function assertActive(signal) {
  if (signal?.aborted) throw new Error("The counter request was cancelled");
}

function ensureDirectory(directory) {
  if (ready.has(directory)) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  ready.add(directory);
}

async function acquire(lock, signal) {
  const deadline = Date.now() + 750;
  for (;;) {
    assertActive(signal);
    try { return openSync(lock, "wx", 0o600); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // A stale lock can remain only after a host died inside the section.
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error("The counter is busy");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

function previousCount(file, limit) {
  let raw;
  try { raw = readFileSync(file); } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  // Oversized, empty (torn by a crash) or corrupt state requests early
  // compaction instead of forgetting the count.
  if (raw.length > MAX_STATE_BYTES) return limit;
  try {
    const stored = JSON.parse(raw.toString("utf8"));
    if (object(stored) && stored.version === 1 && Number.isSafeInteger(stored.attempts) && stored.attempts >= 0) {
      return stored.attempts;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return limit;
}

// Window IDs advance after each compaction and subagent threads end, so old
// counter files are never read again. Remove them in the background at most
// hourly per directory; history recovery restores a resumed old window.
function sweep(directory, ttl) {
  if (!ttl) return;
  const now = Date.now();
  if (now - (swept.get(directory) || 0) < SWEEP_INTERVAL_MS) return;
  swept.set(directory, now);
  (async () => {
    for (const name of await readdir(directory)) {
      const json = /^[a-f0-9]{64}\.json$/.test(name);
      const scratch = /^[a-f0-9]{64}\..+\.tmp$/.test(name);
      if (!json && !scratch) continue;
      const file = path.join(directory, name);
      try {
        if (now - (await stat(file)).mtimeMs > (json ? ttl : SWEEP_INTERVAL_MS)) await unlink(file);
      } catch { /* raced with a live writer or another sweeper */ }
    }
  })().catch(() => {});
}

export async function onRequest(body, ctx) {
  const options = object(ctx.options) ? ctx.options : {};
  if (options.off || ctx.protocol !== "responses" || !object(body) || compactionRequest(body, ctx)) return;
  const scope = identity(body, ctx);
  if (!scope) return;
  assertActive(ctx.signal);
  // One scan supplies both the history estimate and the middleware's item count.
  const usage = historyUsage(body);
  const history = options.historyRecovery === false ? 0 : usage.replies;
  const directory = typeof options.stateDirectory === "string" && options.stateDirectory.length
    ? path.resolve(options.stateDirectory) : DIRECTORY;
  ensureDirectory(directory);
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  const file = path.join(directory, key + ".json");
  const lock = path.join(directory, key + ".lock");
  let lockHandle;
  try { lockHandle = await acquire(lock, ctx.signal); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // The directory was removed while the process kept running.
    ready.delete(directory);
    ensureDirectory(directory);
    lockHandle = await acquire(lock, ctx.signal);
  }
  let temporary;
  let attempts;
  try {
    assertActive(ctx.signal);
    // Reconcile inside the lock, taking the larger count. Adding history to
    // stored progress would recount the same replies on every request.
    const count = Math.max(previousCount(file, limitOf(options)), history);
    attempts = Math.min(Number.MAX_SAFE_INTEGER, count + 1);
    temporary = path.join(directory, key + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp");
    const handle = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(handle, JSON.stringify({ version: 1, attempts }) + "\n", "utf8");
      // Rename is atomic for concurrent readers either way. fsync only adds
      // power-loss durability and costs ~50 ms per request on a spinning disk;
      // a torn file after power loss reads as corrupt and compacts early.
      if (options.durableWrites === true) fsyncSync(handle);
    } finally { closeSync(handle); }
    renameSync(temporary, file);
    temporary = undefined;
  } finally {
    if (temporary) try { unlinkSync(temporary); } catch { /* already gone */ }
    closeSync(lockHandle);
    unlinkSync(lock);
  }
  sweep(directory, ttlOf(options));
  return { ...body, [MARKER]: { version: 1, attempts, modelItems: usage.modelItems } };
}
