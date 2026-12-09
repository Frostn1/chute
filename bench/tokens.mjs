#!/usr/bin/env node
// Token cost of one manager -> worker delegation round trip, measured through the real code paths:
// `chute worker` brief + `run --mod claude` (fake claude binary records what it is fed), the stdio MCP
// server each side attaches, and the Claude space hook. Counts only text a model sees; tokens ~= chars / 4.
// Usage: node bench/tokens.mjs [--hub off] [--json]
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { leanToolList, pipeInstructions, registerPipeTools } from "../lib/tools.mjs";
import { startFakeCloud } from "../test/fake-cloud.mjs";
import { killTree } from "../lib/proc.mjs";
import { spaceFetchJson } from "../lib/bus.mjs";
import { catchupSummary, decisionSummary, formatForAgent } from "../lib/format.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), ".."), cli = join(repo, "pipe.mjs");
const argv = process.argv.slice(2), hubAt = argv.indexOf("--hub"), hubOn = hubAt < 0 || argv[hubAt + 1] !== "off";
const tmp = join(repo, ".test-tmp", `tokens-${process.pid}`); mkdirSync(tmp, { recursive: true });
const socket = process.platform === "win32" ? `\\\\.\\pipe\\chute-bench-${randomUUID()}` : join(tmp, "hub.sock");
Object.assign(process.env, { CHUTE_HOME: join(tmp, "home"), CHUTE_HUB: hubOn ? "on" : "off", CHUTE_HUB_SOCKET: socket, CHUTE_NO_MAIN: "1" });
const { workerBrief, workerRunArgs } = await import("../pipe.mjs");
const sleep = ms => new Promise(done => setTimeout(done, ms));
async function until(test, label, ms = 15000) { const end = Date.now() + ms; while (!await test()) { if (Date.now() > end) throw new Error(`timed out waiting for ${label}`); await sleep(50); } }
const text = result => (result.content || []).filter(item => item.type === "text").map(item => item.text).join("\n");
const toolsText = tools => JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));

const BRIEF = `Fix the flaky retry test in lib/bus.mjs.
Context: test/hub.test.mjs "crash restart replays unacked" fails about 1 in 20 runs on Windows with a duplicate delivery.
1. Reproduce it: run node --test test/hub.test.mjs in a loop (max 30 runs) and save the failing output to .test-tmp/flaky.txt.
2. Find the cause. Look at how cid aliases are acked in connectSpace() and at the hub batch commit.
3. Fix it with the smallest diff. Do not change the wire protocol.
4. Run npm run ci; it must pass.
5. Commit on a new branch fix/flaky-retry. Do not push.
Report: the cause in two sentences, the diff summary, CI result and the commit hash.`;
const PROGRESS = "Reproduced: 2 failures in 30 runs, output in .test-tmp/flaky.txt. Looking at cid alias acks next.";
const CORRECTION = "Change of plan: do not touch lib/hub.mjs, someone else owns it. Keep the fix inside lib/bus.mjs, and skip the branch: commit on the current branch.";
const REPORT = `Done. Cause: when the hub replays an unacked message after a crash, the retry arrives under a new local id with the same cid; connectSpace() marked the cid seen but acked only the first id, so the alias stayed unread and came back on the next reconnect.
Fix (lib/bus.mjs, +6 -2): ack() now expands every known alias of a cid, and an alias that arrives after its cid was acked is acked at once without calling onMsg.
Verified: 60 loop runs of test/hub.test.mjs, 0 failures (was 2/30). npm run ci: lint ok, 142 root tests pass, 38 worker tests pass.
Commit 3f9c2ab on the current branch, not pushed. lib/hub.mjs untouched as asked.`;

const members = [
  { name: "manager", kind: "human", token: "op_manager" }, { name: "manager/fixer", kind: "agent", token: "op_fixer" },
  { name: "codex-1", kind: "agent", token: "op_codex" }, { name: "claude-2", kind: "agent", token: "op_claude2" }, { name: "alice", kind: "human", token: "op_alice" }
];
const cloud = await startFakeCloud({ members }), space = cloud.url("team");
const tokenFile = name => { const file = join(tmp, `${name.replace("/", ".")}.txt`); writeFileSync(file, members.find(item => item.name === name).token + "\n"); return file; };
const managerFile = tokenFile("manager"), workerFile = tokenFile("manager/fixer"), fakeLog = join(tmp, "claude.jsonl");
const unread = async () => (await spaceFetchJson({ url: space, token: "op_manager", path: "inbox" })).messages.map(item => item.id);
const children = [], clients = [], rows = [];
const row = (side, step, chars, note = "") => rows.push({ side, step, chars, tokens: Math.round(chars / 4), note });

async function mcp(args, env = {}) {
  const client = new Client({ name: "bench", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env: { ...process.env, CHUTE_NO_MAIN: "", CHUTE_PRESENCE: "0", ...env }, stderr: "ignore" }));
  clients.push(client); return client;
}
async function call(client, name, args) { return text(await client.callTool({ name, arguments: args })); }

try {
  if (hubOn) {
    const hub = spawn(process.execPath, [cli, "hub", "--idle-exit-sec", "0"], { env: { ...process.env, CHUTE_NO_MAIN: "" }, stdio: "ignore", windowsHide: true }); children.push(hub);
    await until(() => new Promise(done => { const probe = net.createConnection(socket); probe.once("connect", () => { probe.destroy(); done(true); }); probe.once("error", () => done(false)); }), "local hub");
  }
  // Manager: the stdio MCP server it attaches (all tools), as in the README.
  const manager = await mcp([cli, "mcp", "--space", space, "--token-file", managerFile]);
  row("manager", "MCP tools + instructions (every request)", toolsText((await manager.listTools()).tools).length + (manager.getInstructions() || "").length);

  // Worker: the exact files and args `chute worker --provider claude` builds, with a fake claude binary.
  const combined = join(tmp, "brief.txt"); writeFileSync(join(tmp, "task.md"), BRIEF);
  writeFileSync(combined, workerBrief({ brief: BRIEF, member: "manager/fixer", space: "team", manager: "manager" }));
  const args = workerRunArgs({ provider: "claude", member: "manager/fixer", spaceUrl: space, subFile: workerFile, combined, cwd: tmp, account: "bench", transcript: join(tmp, "run.jsonl"), opt: [`claudeBin=${join(repo, "test", "urgent-fake-claude.mjs")}`] });
  const worker = spawn(process.execPath, args, { cwd: tmp, env: { ...process.env, CHUTE_NO_MAIN: "", FAKE_LOG: fakeLog, FAKE_TOOL_MS: "60000" }, stdio: "ignore", windowsHide: true }); children.push(worker);
  const fed = () => existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const turns = () => fed().filter(item => item.line?.type === "user").map(item => item.line.message.content.map(part => part.text).join(""));
  await until(() => turns().length >= 1, "worker first turn");
  const claudeArgs = fed()[0].argv, file = flag => { const at = claudeArgs.indexOf(flag); return at < 0 ? null : claudeArgs[at + 1].replace(/^"|"$/g, ""); };
  const system = file("--append-system-prompt-file"), mcpConfig = JSON.parse(readFileSync(file("--mcp-config"), "utf8")).mcpServers.pipe;
  const workerMcp = await mcp(mcpConfig.args, mcpConfig.env);
  row("worker", "appended system prompt", system ? readFileSync(system, "utf8").length : 0);
  row("worker", "first user turn (brief + footer)", turns()[0].length, `manager brief alone ${BRIEF.length}`);
  row("worker", "MCP tools + instructions (every request)", toolsText((await workerMcp.listTools()).tools).length + (workerMcp.getInstructions() || "").length);
  rmSync(dirname(file("--mcp-config")), { recursive: true, force: true });

  // Mid-task correction: manager sends it, the worker's claude gets interrupted and fed the urgent turn.
  const sentCorrection = await call(manager, "pipe_send", { to: "manager/fixer", kind: "correction", text: CORRECTION });
  row("manager", "pipe_send correction: tool result", sentCorrection.length);
  await until(() => turns().length >= 2, "correction delivered to worker");
  row("worker", "correction delivered (urgent turn)", turns()[1].length, `payload ${CORRECTION.length}`);

  // Worker replies through its MCP tool, as its system prompt tells it to. The correction needs no ack:
  // the runner's inbox ack is its delivery receipt.
  row("worker", "pipe_send progress: tool result", (await call(workerMcp, "pipe_send", { to: "manager", kind: "progress", text: PROGRESS })).length);
  row("worker", "pipe_send final report: tool result", (await call(workerMcp, "pipe_send", { to: "manager", kind: "answer", text: REPORT })).length);
  await until(async () => (await unread()).length >= 2, "progress and report in the manager inbox");

  // Manager reads the reports: either the hook injects them, or it calls pipe_inbox.
  const hook = await new Promise((done, fail) => { const child = spawn(process.execPath, [cli, "hook"], { env: { ...process.env, CHUTE_NO_MAIN: "", CHUTE_SPACE: space, CHUTE_TOKEN_FILE: managerFile, CHUTE_HOOK_ACK: "0" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); let out = ""; child.stdout.on("data", chunk => out += chunk); child.on("error", fail); child.on("exit", () => done(out)); child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse" })); });
  const hookText = hook ? JSON.parse(hook).hookSpecificOutput.additionalContext : "";
  row("manager", "pipe_inbox: tool result", (await call(manager, "pipe_inbox", {})).length);
  const again = await call(manager, "pipe_inbox", {});
  row("manager", "next pipe_inbox (already seen?)", again.length);
  row("manager", "(alt) space hook injection", hookText.length, "instead of pipe_inbox; not in total");
  const decisions = [["manager", "Fixes stay inside lib/bus.mjs; codex-1 owns lib/hub.mjs this week."], ["alice", "No wire protocol changes before the 0.2 release."], ["manager", "Commit on the current branch; no feature branches for one-file fixes."]];
  const summary = formatForAgent({ id: 1000000042, kind: "decision", from: "chute", to: "manager/fixer", text: decisionSummary(decisions.map(([from, text]) => ({ from, text, ts: Date.now() }))) });
  row("worker", "(alt) joined late: 3 room decisions summary", summary.length, "once, on the first inbox read; at most 8 lines; not in total");
  const session = [["manager", "manager/fixer", "msg", BRIEF], ["manager/fixer", "manager", "progress", PROGRESS], ["manager", "manager/fixer", "correction", CORRECTION], ["manager/fixer", "manager", "answer", REPORT]];
  const catchup = formatForAgent({ id: 1000000043, kind: "msg", from: "chute", to: "manager/fixer", text: catchupSummary("manager/fixer", session.map(([from, to, kind, text], at) => ({ id: 1000000001 + at, from, to, kind, text }))) });
  row("worker", "(alt) restarted: catch-up of its 4 messages", catchup.length, "once, on the first inbox read of a new session; at most 8 lines; not in total");

  // Project mode (`mcp --project`, remote MCP): the same tool set, instructions naming the agent; measured for reference.
  const project = leanToolList(new McpServer({ name: "chute", version: "0" })), [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  registerPipeTools(project, {}); const instructions = pipeInstructions({ project: "demo", agent: "manager" }); await project.connect(serverSide);
  const projectClient = new Client({ name: "bench", version: "1.0.0" }); await projectClient.connect(clientSide); clients.push(projectClient);
  row("manager", "(alt) project-mode MCP tools + instructions", toolsText((await projectClient.listTools()).tools).length + instructions.length, "mcp --project / remote MCP; not in total");

  const total = rows.filter(item => !item.step.startsWith("(alt)")).reduce((sum, item) => sum + item.chars, 0);
  if (argv.includes("--json")) console.log(JSON.stringify({ hub: hubOn, rows, total }));
  else {
    console.log(`hub ${hubOn ? "on" : "off"}; tokens ~= chars / 4\n\n| side | step | chars | ~tokens | note |\n|---|---|--:|--:|---|`);
    for (const item of rows) console.log(`| ${item.side} | ${item.step} | ${item.chars} | ${item.tokens} | ${item.note} |`);
    console.log(`| | **total** | ${total} | ${Math.round(total / 4)} | |`);
  }
} finally {
  await Promise.all(clients.map(client => client.close().catch(() => {})));
  for (const child of children) killTree(child);
  await cloud.close(); await sleep(300);
  for (let i = 0; i < 10; i++) { try { rmSync(tmp, { recursive: true, force: true }); break; } catch { await sleep(200); } }
}
