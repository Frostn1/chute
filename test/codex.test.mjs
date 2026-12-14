import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import create from "../adapters/codex.mjs";
import { formatForAgent } from "../lib/format.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
test("codex: an urgent stop during a command interrupts the turn and resumes; other messages steer", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-")), log = path.join(dir, "fake.jsonl"), old = process.env.FAKE_LOG; process.env.FAKE_LOG = log;
  const mod = create({ options: { codexBin: path.resolve("test/fake-codex.mjs") }, cwd: dir, brief: "go", format: formatForAgent, emit() {}, log() {} });
  t.after(async () => { await mod.stop(); process.env.FAKE_LOG = old; await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  await mod.start(); await sleep(200);
  await mod.deliver({ id: 1, from: "manager", to: "codex", kind: "correction", text: "use tabs" });
  await mod.deliver({ id: 2, from: "manager", to: "codex", kind: "correction", text: "stop that build" });
  const methods = (await readFile(log, "utf8")).trim().split(/\r?\n/).map(JSON.parse).filter(line => line.method?.startsWith("turn/"));
  assert.deepEqual(methods.map(line => line.method), ["turn/start", "turn/steer", "turn/interrupt", "turn/start"]);
  assert.match(methods[3].params.input[0].text, /^You were interrupted\. Keep the work already done[^\n]*\n\[pipe #2 correction from manager\] URGENT/);
  assert.equal(mod.status().turnId, "turn-2");
});
