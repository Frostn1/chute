import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import create from "../adapters/claude.mjs";
import { formatForAgent, isUrgent } from "../lib/format.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const lines = async file => (await readFile(file, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
async function setup(t, options = {}, toolMs = 120000, context = {}, noTool = false) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "urgent-claude-")), log = path.join(dir, "fake.jsonl"), events = [];
  const oldLog = process.env.FAKE_LOG, oldMs = process.env.FAKE_TOOL_MS; process.env.FAKE_LOG = log; process.env.FAKE_TOOL_MS = String(toolMs);
  if (noTool) process.env.FAKE_NO_TOOL = "1"; else delete process.env.FAKE_NO_TOOL;
  const mod = create({ options: { claudeBin: path.resolve("test/urgent-fake-claude.mjs"), ackTimeoutMs: 10000, ...options }, cwd: dir, rules: "", brief: "go", task: "go", format: formatForAgent, emit() {}, log(kind, data) { events.push({ kind, data }); }, ...context });
  await mod.start();
  // Wait until the fake CLI is up and has logged its argv and the brief (node start-up can take > 100 ms under load).
  for (const until = Date.now() + 10000; Date.now() < until; await sleep(50)) { try { if ((await lines(log)).some(x => x.line?.type === "user")) break; } catch {} }
  // The fake CLI logs the brief before it reports its tool, so also wait until the mod has seen the tool start.
  if (!noTool) for (const until = Date.now() + 10000; Date.now() < until && !events.some(item => item.kind === "tool-use"); await sleep(5));
  t.after(async () => { await mod.stop(); process.env.FAKE_LOG = oldLog; process.env.FAKE_TOOL_MS = oldMs; await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  return { mod, log, events };
}
const env = (id, kind = "correction", text = "change") => ({ id, from: "manager", to: "tester", kind, text });

test("an urgent stop interrupts a running tool and says how to resume", async t => {
  const { mod, log } = await setup(t); const started = Date.now(); await mod.deliver(env(7, "correction", "stop, change")); assert.ok(Date.now() - started < 3000);
  const received = (await lines(log)).filter(x => x.line).map(x => x.line), ci = received.findIndex(x => x.type === "control_request"), ui = received.findIndex(x => x.type === "user" && x.message.content[0].text.includes("] URGENT"));
  assert.ok(ci >= 0 && ci < ui); assert.deepEqual(Object.keys(received[ci]).sort(), ["request", "request_id", "type"]); assert.equal(received[ci].request.subtype, "interrupt"); assert.equal(typeof received[ci].request_id, "string");
  const text = received[ui].message.content[0].text; assert.equal(text, "You were interrupted. Keep the work already done, apply this change, continue from where you were.\n[pipe #7 correction from manager] URGENT: apply now, then continue.\nstop, change");
});
test("an urgent change without stop lets the running tool finish", async t => {
  const { mod, log } = await setup(t, {}, 1500); const started = Date.now(); await mod.deliver(env(10)); assert.ok(Date.now() - started >= 1000); assert.equal((await lines(log)).some(x => x.line?.type === "control_request"), false);
});
test("an urgent change interrupts when no tool is running", async t => {
  const { mod, log } = await setup(t, {}, 120000, {}, true); const started = Date.now(); await mod.deliver(env(11)); assert.ok(Date.now() - started < 3000);
  const received = (await lines(log)).filter(x => x.line).map(x => x.line); assert.ok(received.some(x => x.type === "control_request"));
  assert.match(received.findLast(x => x.type === "user").message.content[0].text, /^You were interrupted\./);
});
test("normal messages wait for the tool boundary without interrupt", async t => {
  const { mod, log } = await setup(t, {}, 1500); const started = Date.now(); await mod.deliver(env(8, "msg", "ordinary")); assert.ok(Date.now() - started >= 1000); assert.equal((await lines(log)).some(x => x.line?.type === "control_request"), false);
});
test("urgent off preserves queued behavior", async t => {
  const { mod, log } = await setup(t, { urgent: "off", ackTimeoutMs: 1500 }); const pending = mod.deliver(env(9)).catch(() => {}); await sleep(1000); assert.equal((await lines(log)).some(x => x.line?.type === "control_request"), false); void pending;
});
test("isUrgent recognizes all urgent forms", () => { assert.equal(isUrgent({ urgent: true }), true); assert.equal(isUrgent({ kind: "cancel" }), true); assert.equal(isUrgent({ kind: "correction" }), true); assert.equal(isUrgent({ text: " [URGENT: x" }), true); assert.equal(isUrgent({ kind: "msg", text: "later" }), false); });
test("background prompt can be enabled and disabled", async t => {
  const on = await setup(t); const argv = (await lines(on.log))[0].argv, at = argv.indexOf("--append-system-prompt-file"); assert.ok(at >= 0); assert.match(await readFile(argv[at + 1].replace(/^"|"$/g, ""), "utf8"), /run_in_background: true/);
  const off = await setup(t, { bgPrompt: "off" }); const offArgv = (await lines(off.log))[0].argv; assert.equal(offArgv.includes("--append-system-prompt-file"), false);
});
test("room rules go to the system prompt only, not again in the first turn", async t => {
  const { log } = await setup(t, {}, 120000, { rules: "ROOM RULES", brief: "go\n\nROOM RULES", task: "go" }); const received = await lines(log), argv = received[0].argv;
  assert.match(await readFile(argv[argv.indexOf("--append-system-prompt-file") + 1].replace(/^"|"$/g, ""), "utf8"), /ROOM RULES/);
  assert.equal(received.find(x => x.line?.type === "user").line.message.content[0].text, "go");
});
test("with the send tool the system prompt drops the @-line room rules", async t => {
  const { log } = await setup(t, {}, 120000, { rules: "ROOM RULES", space: "http://127.0.0.1:1/space/team", tokenFile: "member.txt", pipeCli: "pipe.mjs" }); const argv = (await lines(log))[0].argv;
  const prompt = await readFile(argv[argv.indexOf("--append-system-prompt-file") + 1].replace(/^"|"$/g, ""), "utf8");
  assert.doesNotMatch(prompt, /ROOM RULES/); assert.match(prompt, /mcp__pipe__pipe_send/); assert.ok(argv.includes("--mcp-config"));
});
