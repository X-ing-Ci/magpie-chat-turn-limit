// Break down the hook's synchronous file operations: node test/bench-io.mjs <dir>
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = realpathSync(process.argv[2] || os.tmpdir());
const dir = mkdtempSync(path.join(root, "tl-io-"));
const file = path.join(dir, "k.json"), lock = path.join(dir, "k.lock"), tmp = path.join(dir, "k.tmp");
writeFileSync(file, JSON.stringify({ version: 1, attempts: 1 }) + "\n");
const t = {};
const lap = (k, s) => { t[k] = (t[k] || 0) + Number(process.hrtime.bigint() - s) / 1e3; };
const N = 60;
for (let i = 0; i < N; i++) {
  let s = process.hrtime.bigint(); mkdirSync(dir, { recursive: true }); lap("mkdir", s);
  s = process.hrtime.bigint(); const lh = openSync(lock, "wx"); lap("lock create", s);
  s = process.hrtime.bigint(); statSync(file); JSON.parse(readFileSync(file, "utf8")); lap("read", s);
  s = process.hrtime.bigint(); const h = openSync(tmp, "wx"); writeFileSync(h, "{\"version\":1,\"attempts\":2}\n"); lap("tmp write", s);
  s = process.hrtime.bigint(); fsyncSync(h); lap("fsync", s);
  s = process.hrtime.bigint(); closeSync(h); renameSync(tmp, file); lap("close+rename", s);
  s = process.hrtime.bigint(); closeSync(lh); unlinkSync(lock); lap("lock release", s);
}
for (const [k, v] of Object.entries(t)) console.log(k.padEnd(14), (v / N).toFixed(0).padStart(7), "us");
const resolved = realpathSync(dir);
if (path.dirname(resolved) !== root || !path.basename(resolved).startsWith("tl-io-")) {
  throw new Error("Benchmark cleanup target is outside its temporary parent");
}
rmSync(resolved, { recursive: true, force: true });
