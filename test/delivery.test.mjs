import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { start } from "./fake-space.mjs";
import { startProjectFake } from "./fake-project.mjs";
import { formatBatch, isHeld, isUrgent } from "../lib/format.mjs";

const clean = { CHUTE_SPACE: "", CHUTE_TOKEN_FILE: "", CHUTE_HOOK_CONFIG: "", CHUTE_PROJECT: "", CHUTE_HOOK_THROTTLE_MS: "0", CHUTE_LAUNCHER: "" };
function cli(args, { env = {}, input = "", cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("pipe.mjs"), ...args], { cwd, env: { ...process.env, ...clean, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", x => stdout += x); child.stderr.on("data", x => stderr += x);
    child.on("error", reject); child.on("close", code => resolve({ code, stdout, stderr })); child.stdin.end(input);
  });
}
async function temp(t, name) { const dir = await mkdtemp(path.join(os.tmpdir(), name)); t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })); return dir; }
async function room(t) {
  const fake = await start(), dir = await temp(t, "delivery-"), tokenFile = path.join(dir, "token.txt"); await writeFile(tokenFile, fake.token); t.after(() => fake.close());
  return { fake, dir, env: { CHUTE_HOME: dir, CHUTE_SPACE: fake.url, CHUTE_TOKEN_FILE: tokenFile } };
}

test("a sender's urgent flag wins over the defaults; FYI traffic is held", () => {
  assert.equal(isUrgent({ kind: "correction", urgent: false }), false);
  assert.equal(isUrgent({ kind: "question", urgent: true }), true);
  assert.equal(isHeld({ to: "*", kind: "msg" }), true);
  assert.equal(isHeld({ to: "me", kind: "progress" }), true);
  assert.equal(isHeld({ to: "me", kind: "msg" }), false);
  assert.equal(isHeld({ to: "*", kind: "question" }), false);
  assert.equal(isHeld({ to: "*", kind: "decision" }), false);
  assert.equal(isHeld({ to: "*", kind: "correction" }), false);
  const text = formatBatch([{ id: 1, from: "bob", to: "*", kind: "progress", text: "done with   the parser" }, { id: 2, from: "sean", to: "me", kind: "msg", text: "look at #4" }]);
  assert.ok(text.indexOf("look at #4") < text.indexOf("FYI, 1 update(s)"));
  assert.match(text, /^- #1 bob progress: done with the parser$/m);
});

test("the hook holds FYI messages at tool calls and gives them as one digest at Stop", async t => {
  const { fake, env } = await room(t);
  const fyi = fake.seed({ to: "*", kind: "progress", text: "done with parser" }), direct = fake.seed({ text: "check the build" });
  const tool = JSON.parse((await cli(["hook"], { env, input: JSON.stringify({ hook_event_name: "PostToolUse" }) })).stdout).hookSpecificOutput.additionalContext;
  assert.match(tool, /check the build/); assert.doesNotMatch(tool, /done with parser/);
  assert.deepEqual(fake.store.acked, [direct.id]);
  assert.equal((await cli(["hook"], { env, input: JSON.stringify({ hook_event_name: "PreToolUse" }) })).stdout, "");
  const stop = JSON.parse((await cli(["hook"], { env, input: JSON.stringify({ hook_event_name: "Stop" }) })).stdout);
  assert.equal(stop.decision, "block"); assert.match(stop.reason, /FYI, 1 update\(s\)[^\n]*\n- #\d+ manager progress: done with parser/);
  assert.deepEqual(fake.store.acked, [direct.id, fyi.id]);
});

test("the global hook prints nothing in a folder without .chute.json, even with a default project", async t => {
  const fake = await startProjectFake(), dir = await temp(t, "global-hook-"), home = path.join(dir, "home"), folder = path.join(dir, "folder"); t.after(() => fake.close());
  await mkdir(home); await mkdir(folder);
  fake.state.messages.push({ id: 1, from: "sam", to: "claude", kind: "msg", text: "for the default project" });
  await writeFile(path.join(home, "config.json"), JSON.stringify({ host: fake.url, default_project: "demo" }));
  await writeFile(path.join(home, "credentials.json"), JSON.stringify({ [fake.url]: { demo: { claude: { access_token: "pat", refresh_token: "prt", expires_at: Date.now() + 3600000, agent: "claude" } } } }));
  assert.match((await cli(["hook"], { env: { CHUTE_HOME: home }, input: JSON.stringify({ hook_event_name: "Stop", cwd: folder }) })).stdout, /for the default project/);
  fake.state.messages.push({ id: 2, from: "sam", to: "claude", kind: "msg", text: "still unread" });
  for (const event of ["SessionStart", "PreToolUse", "Stop"]) {
    const result = await cli(["hook", "--global"], { env: { CHUTE_HOME: home }, input: JSON.stringify({ hook_event_name: event, cwd: folder }) });
    assert.equal(result.stdout, "", event);
  }
});

test("hooks install --global merges into the user's settings and connects this folder", async t => {
  const dir = await temp(t, "global-install-"), config = path.join(dir, "claude"), home = path.join(dir, "home"), folder = path.join(dir, "folder"), roomDir = path.join(home, "rooms", "crew");
  await mkdir(config); await mkdir(roomDir, { recursive: true }); await mkdir(folder);
  const other = { matcher: "Bash", hooks: [{ type: "command", command: "my-linter" }] };
  await writeFile(path.join(config, "settings.json"), JSON.stringify({ model: "opus", hooks: { PreToolUse: [other] } }));
  await writeFile(path.join(home, "config.json"), JSON.stringify({ room: "crew" }));
  await writeFile(path.join(roomDir, "room.json"), JSON.stringify({ name: "crew", dir: roomDir, space: "local:crew" }));
  await writeFile(path.join(roomDir, "agent-1.token"), "op_x\n");
  const env = { CLAUDE_CONFIG_DIR: config, CHUTE_HOME: home };
  for (let i = 0; i < 2; i++) assert.equal((await cli(["hooks", "install", "--global", "--dir", folder], { env })).code, 0);
  const settings = JSON.parse(await readFile(path.join(config, "settings.json"), "utf8"));
  assert.equal(settings.model, "opus");
  assert.deepEqual(settings.hooks.PreToolUse[0], other);
  for (const event of ["SessionStart", "PreToolUse", "PostToolUse", "Stop"]) assert.deepEqual(settings.hooks[event].filter(group => group.hooks[0].command === "npx -y chute-cli hook --global").length, 1, event);
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, ".chute.json"), "utf8")), { space: "local:crew", tokenFile: path.join(roomDir, "agent-1.token") });
});

test("send --urgent and --normal set the sender's urgency", async t => {
  const { fake, env } = await room(t);
  await cli(["send", "--space", fake.url, "--token-file", env.CHUTE_TOKEN_FILE, "--to", "manager", "--urgent", "look now"]);
  await cli(["send", "--space", fake.url, "--token-file", env.CHUTE_TOKEN_FILE, "--to", "manager", "--kind", "correction", "--normal", "when you can"]);
  await cli(["send", "--space", fake.url, "--token-file", env.CHUTE_TOKEN_FILE, "--to", "manager", "plain"]);
  assert.deepEqual(fake.store.sent.map(item => item.urgent), [true, false, undefined]);
});

async function mcp(t, args, env = {}) {
  const client = new Client({ name: "test", version: "1.0.0" }); t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("adapters/mcp/server.mjs"), ...args], env: { ...process.env, ...clean, CHUTE_PRESENCE: "0", ...env }, stderr: "pipe" }));
  return client;
}

test("pipe_send passes urgent; mcp --global reads .chute.json and has no tools without one", async t => {
  const { fake, dir, env } = await room(t);
  const empty = await mcp(t, ["--global"], { CLAUDE_PROJECT_DIR: await temp(t, "no-room-") });
  assert.equal(empty.getServerCapabilities().tools, undefined);
  await writeFile(path.join(dir, ".chute.json"), JSON.stringify({ space: fake.url, tokenFile: "token.txt" }));
  const client = await mcp(t, ["--global"], { CLAUDE_PROJECT_DIR: dir, CHUTE_HOME: env.CHUTE_HOME });
  await client.callTool({ name: "pipe_send", arguments: { to: "manager", text: "now", urgent: true } });
  assert.equal(fake.store.sent[0].urgent, true);
});
