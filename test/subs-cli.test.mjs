import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { start } from "./fake-space.mjs";
process.env.HIVEWIRE_NO_MAIN = "1";
const { main, subTokenPath, workerAccount, workerBrief, workerLogExit, workerLogStart, workerRunArgs } = await import("../pipe.mjs");

const run = async args => { const lines = [], original = console.log; console.log = (...values) => lines.push(values.join(" ")); try { await main([...args]); return { status: 0, stdout: lines.join("\n") + "\n", stderr: "" }; } catch (error) { return { status: 1, stdout: lines.join("\n"), stderr: error.message }; } finally { console.log = original; } };

test("subTokenPath and worker builders are portable", () => {
  assert.equal(subTokenPath(join("x", "alice.txt"), "sim"), resolve("x", "alice.sim.txt"));
  assert.equal(subTokenPath(join("x", "alice-token"), "sim"), resolve("x", "alice-token.sim.txt"));
  assert.equal(workerAccount("claude", { "config-dir": join("x", ".claude-work") }), "work");
  const plain = workerBrief({ brief: "task", member: "alice/sim", space: "team", manager: "manager", sub: "sim" });
  assert.match(plain, /HIVEWIRE: you are 'alice\/sim'/); assert.match(plain, /your manager 'manager'/);
  const launch = workerRunArgs({ provider: "claude", member: "alice/sim", spaceUrl: "https://x/space/team", subFile: "sub.txt", combined: "brief.txt", cwd: resolve("."), account: "work", transcript: "run.jsonl", idle: 1, max: 2, model: "opus", opt: ["claudeBin=fake.mjs"] });
  assert.deepEqual(launch.slice(-4), ["--opt", "model=opus", "--opt", "claudeBin=fake.mjs"]);
  assert.match(workerLogStart({ space: "team", provider: "claude", member: "alice/sim", manager: "manager" }, "2026-01-02T03:04:05"), /^start 2026-01-02T03:04:05/);
  assert.equal(workerLogExit(0, "2026-01-02T03:04:06"), "exit 0 2026-01-02T03:04:06\n");
});

test("subs create/list/rm and --as-sub use the sub token without printing it", async t => {
  const fake = await start(); t.after(() => fake.close());
  const dir = mkdtempSync(resolve("test", ".tmp-subs-")); t.after(() => rmSync(dir, { recursive: true, force: true })); const parent = join(dir, "tester.txt"); writeFileSync(parent, fake.token + "\n");
  let result = await run(["subs", "create", "sim", "--space", fake.url, "--token-file", parent]);
  assert.equal(result.status, 0, result.stderr); const subFile = subTokenPath(parent, "sim"), secret = readFileSync(subFile, "utf8").trim();
  assert.ok(secret); assert.doesNotMatch(result.stdout, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  if (process.platform !== "win32") assert.equal(statSync(subFile).mode & 0o777, 0o600);
  result = await run(["subs", "list", "--space", fake.url, "--token-file", parent, "--json"]); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).subs[0].name, "tester/sim");
  fake.store.subs[0] = { ...fake.store.subs[0], provider: "stale-provider", account: "stale-account", status: "busy", last_seen: Date.now() - 2 * 60 * 60 * 1000 };
  fake.store.subs.push({ name: "tester/old", kind: "agent", parent: "tester", provider: "stale-provider", account: "stale-account", status: "busy", online: false, last_seen: Date.now() - 25 * 60 * 60 * 1000 });
  result = await run(["subs", "list", "--space", fake.url, "--token-file", parent]); assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /tester\/sim\s+ended 2h ago/); assert.doesNotMatch(result.stdout, /stale-provider|tester\/old/);
  result = await run(["subs", "list", "--space", fake.url, "--token-file", parent, "--all", "--json"]); assert.deepEqual(JSON.parse(result.stdout).subs.map(item => item.name), ["tester/sim", "tester/old"]);
  result = await run(["send", "--space", fake.url, "--token-file", parent, "--as-sub", "sim", "--to", "tester", "hello"]); assert.equal(result.status, 0, result.stderr); assert.equal(fake.store.sent.at(-1).from, "tester/sim");
  result = await run(["subs", "rm", "sim", "--space", fake.url, "--token-file", parent]); assert.equal(result.status, 0, result.stderr); assert.equal(existsSync(subFile), false);
});
