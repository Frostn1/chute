import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { connectSpace } from "../lib/bus.mjs";
import { canConnect, sleep, uniqueSocket, useHubEnv, waitFor } from "./hub-helpers.mjs";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pipe.mjs");

test("up and invite give two agents a working local room; only the human and the lead interrupt", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), buses = [];
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "" } }).then(result => result.stdout);
  try {
    const up = await hw("up", "--room", "crew");
    assert.match(up, /mcp --space local:crew --token-file ".*agent-1\.token"/);
    // The follow-up commands must run as printed after "npx chute-cli up": no chute on PATH, and no path into the npx cache.
    assert.match(up, /claude mcp add chute -- npx -y chute-cli mcp --space local:crew/);
    assert.match(up, /^Add another agent or a teammate: npx -y chute-cli invite$/m);
    assert.match(up, /^Watch the room: +npx -y chute-cli tail --space local:crew --token-file ".*you\.token"$/m);
    assert.match(up, /^ +npx -y chute-cli hooks install --space local:crew --token-file ".*agent-1\.token"$/m);
    assert.doesNotMatch(up, /pipe\.mjs/);
    const invite = await hw("invite");
    assert.match(invite, /mcp --space local:crew --token-file ".*agent-2\.token"/);
    assert.match(invite, /^Shared folder: .*CHUTE_TOKEN_FILE="[^"]*agent-2\.token"/m);
    const token = name => readFile(path.join(home, "rooms", "crew", `${name}.token`), "utf8").then(value => value.trim()), got = [];
    const one = connectSpace({ url: "local:crew", token: await token("agent-1"), onMsg: env => got.push(env) }), two = connectSpace({ url: "local:crew", token: await token("agent-2") }); buses.push(one, two);
    await waitFor(() => one.me === "agent-1" && two.me === "agent-2", 5000, "both agents");
    // A local room has no cloud ids to stay clear of, so its ids start at 1 (agents read and quote them).
    assert.equal((await two.send({ to: "agent-1", kind: "question", text: "ready?" })).id, 1);
    await waitFor(() => got.some(env => env.text === "ready?" && env.from === "agent-2"), 5000, "delivery");
    one.ack([1]);
    await assert.rejects(two.send({ to: "agent-1", kind: "correction", text: "stop" }), { reason: "forbidden" });
    // agent-1, the agent "up" made, leads the room: it may correct the invited agents (in the team bench it could not).
    assert.equal((await one.send({ to: "agent-2", kind: "correction", text: "use the ellipsis" })).kind, "correction");
    await assert.rejects(one.send({ to: "*", kind: "correction", text: "everyone stop" }), { reason: "forbidden" });
    await assert.rejects(two.send({ to: "nobody", text: "hi" }), { detail: "unknown to" });
    await two.send({ to: "*", kind: "status", text: "up" });
    assert.deepEqual(JSON.parse(await hw("hub", "status")).spaces["local:crew"].queue, 0);
    const you = connectSpace({ url: "local:crew", token: await token("you") }); buses.push(you); await waitFor(() => you.me === "you", 5000, "human");
    await you.send({ to: "agent-1", kind: "correction", text: "use main" }); await waitFor(() => got.some(env => env.text === "use main"), 5000, "correction");
    const rejected = [], stranger = connectSpace({ url: "local:crew", token: "op_not_a_member", onRejected: frame => rejected.push(frame) }); buses.push(stranger);
    await waitFor(() => rejected.length, 5000, "stranger rejected"); assert.equal(stranger.me, null);
  } finally { for (const bus of buses) bus.close(); await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("local room claims refuse overlapping files and expire when the holder goes quiet", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off");
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "", CHUTE_CLAIM_TTL_SEC: "1" } }).then(result => result.stdout);
  const claim = (name, files) => hw("claim", "--space", "local:crew", "--token-file", path.join(home, "rooms", "crew", `${name}.token`), "--action", "claim", "--task", "work", "--files", files).then(JSON.parse);
  try {
    await hw("up", "--room", "crew"); await hw("invite");
    const held = await claim("agent-1", "src/app.js");
    await assert.rejects(claim("agent-2", "src"), /409 files already claimed by agent-1 \(#\d+: work \[src\/app\.js\]\)/);
    await sleep(1200);
    assert.equal((await claim("agent-2", "src")).claim.agent, "agent-2");
    const db = new DatabaseSync(path.join(home, "hub", "hub.db")); assert.equal(db.prepare("SELECT status FROM claims WHERE id=?").get(held.claim.id).status, "expired"); db.close();
  } finally { await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("a final report or a lost connection closes the holder's claims and tells the agent that was refused", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), buses = [];
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "", CHUTE_CLAIM_GRACE_SEC: "1" } }).then(result => result.stdout);
  const as = name => ["--space", "local:crew", "--token-file", path.join(home, "rooms", "crew", `${name}.token`)];
  const claim = name => hw("claim", ...as(name), "--action", "claim", "--task", "text", "--files", "src/text.js").then(JSON.parse);
  const attach = async name => { const bus = connectSpace({ url: "local:crew", token: (await readFile(path.join(home, "rooms", "crew", `${name}.token`), "utf8")).trim() }); buses.push(bus); await waitFor(() => bus.me === name, 5000, name); return bus; };
  try {
    await hw("up", "--room", "crew"); await hw("invite"); await hw("invite");
    const one = await attach("agent-1"), held = await claim("agent-1");
    await assert.rejects(claim("agent-2"), /409 .*you get a message when they are free/);
    await one.send({ to: "you", kind: "answer", text: "slugify done" });
    await waitFor(async () => (await hw("inbox", ...as("agent-2"))).includes(`claim #${held.claim.id} (agent-1: text) is done; claim its files now: src/text.js`), 5000, "done notice");
    const two = await attach("agent-2"); await claim("agent-2");
    await assert.rejects(claim("agent-3"), /409/);
    two.close();
    await waitFor(async () => (await hw("inbox", ...as("agent-3"))).includes("(agent-2: text) is released"), 5000, "released notice");
    assert.equal((await claim("agent-3")).claim.agent, "agent-3");
  } finally { for (const bus of buses) bus.close(); await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("an agent that leaves with a direct message unread: the sender is told, once", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), buses = [];
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "", CHUTE_LEAVE_NOTICE_SEC: "0.2" } }).then(result => result.stdout);
  const as = name => ["--space", "local:crew", "--token-file", path.join(home, "rooms", "crew", `${name}.token`)];
  const attach = async name => { const bus = connectSpace({ url: "local:crew", token: (await readFile(path.join(home, "rooms", "crew", `${name}.token`), "utf8")).trim() }); buses.push(bus); await waitFor(() => bus.me === name, 5000, name); return bus; };
  try {
    await hw("up", "--room", "crew"); await hw("invite");
    const one = await attach("agent-1"), two = await attach("agent-2");
    const change = await one.send({ to: "agent-2", kind: "correction", text: "end with an ellipsis" });
    await one.send({ to: "*", text: "plan posted" });
    two.close();
    const notice = await waitFor(async () => (await hw("inbox", ...as("agent-1"))).match(/agent-2 left the room without reading #(\d+) from you/), 5000, "leave notice");
    assert.equal(Number(notice[1]), change.id);
    await attach("agent-2").then(bus => bus.close()); await sleep(600);
    assert.equal((await hw("inbox", ...as("agent-1"))).match(/left the room/g).length, 1);
  } finally { for (const bus of buses) bus.close(); await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("an agent back in a new session gets its last messages once; agents that never left get nothing", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), buses = [];
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "" } }).then(result => result.stdout);
  const got = { "agent-1": [], "agent-2": [] }, fromChute = name => got[name].filter(env => env.from === "chute");
  const attach = async name => { const bus = connectSpace({ url: "local:crew", token: (await readFile(path.join(home, "rooms", "crew", `${name}.token`), "utf8")).trim(), onMsg: env => { got[name].push(env); bus.ack([env.id]); } }); buses.push(bus); await waitFor(() => bus.me === name, 5000, name); return bus; };
  try {
    await hw("up", "--room", "crew"); await hw("invite");
    const one = await attach("agent-1"), two = await attach("agent-2");
    await one.send({ to: "agent-2", kind: "question", text: "Which   port?" });
    await waitFor(() => got["agent-2"].length, 5000, "question");
    await two.send({ to: "*", text: "8080" });
    await sleep(300); two.close();
    await attach("agent-2");
    await waitFor(() => fromChute("agent-2").length, 5000, "catch-up");
    await sleep(300);
    assert.equal(fromChute("agent-2").length, 1);
    assert.match(fromChute("agent-2")[0].text, /^Welcome back\. Your last messages in this room before this session:\n- #\d+ agent-1 to you question: Which port\?\n- #\d+ you to all: 8080$/);
    assert.deepEqual(fromChute("agent-1"), []);
  } finally { for (const bus of buses) bus.close(); await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("a changed note in a local room briefs the holder of an overlapping claim", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off");
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "" } }).then(result => result.stdout);
  const as = name => ["--space", "local:crew", "--token-file", path.join(home, "rooms", "crew", `${name}.token`)];
  try {
    await hw("up", "--room", "crew"); await hw("invite");
    await hw("claim", ...as("agent-1"), "--action", "claim", "--task", "api", "--files", "lib/api.mjs");
    assert.deepEqual(JSON.parse(await hw("claim", ...as("agent-2"), "--action", "changed", "--files", "lib", "--note", "send() returns the envelope")).briefed, ["agent-1"]);
    assert.match(await hw("inbox", ...as("agent-1")), /changed \[lib\]: send\(\) returns the envelope \(your claim #\d+: api\)/);
  } finally { await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("an agent invited after a room decision gets it as a summary on its first inbox read", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off");
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "" } }).then(result => result.stdout);
  const as = name => ["--space", "local:crew", "--token-file", path.join(home, "rooms", "crew", `${name}.token`)];
  const inbox = async name => JSON.parse(await hw("inbox", ...as(name), "--json")).messages;
  try {
    await hw("up", "--room", "crew");
    await hw("send", ...as("agent-1"), "--to", "*", "--kind", "decision", "tabs, not spaces");
    await hw("invite");
    const [summary, ...rest] = await inbox("agent-2");
    assert.deepEqual(rest, []);
    assert.equal(summary.from, "chute");
    assert.match(summary.text, /^Room decisions made before you joined:\n- \d{4}-\d\d-\d\d agent-1: tabs, not spaces$/);
    assert.equal((await inbox("agent-2")).length, 1);
    assert.deepEqual((await inbox("you")).map(item => item.text), ["tabs, not spaces"]);
  } finally { await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("--help on a command prints its help and does nothing else", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off");
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, CHUTE_NO_MAIN: "" } }).then(result => result.stdout);
  try {
    for (const args of [["up", "--help"], ["up", "--room", "x", "-h"], ["invite", "--help"], ["claim", "--help"], ["hooks", "install", "--help"], ["send", "--help"], ["hub", "--help"]]) {
      const out = await hw(...args);
      assert.match(out, new RegExp(`^usage: chute ${args[0] === "hooks" ? "hooks install" : args[0]}`), args.join(" "));
    }
    assert.equal(existsSync(path.join(home, "rooms")), false, "no room was created");
    assert.equal(existsSync(path.join(home, "config.json")), false, "no config was written");
    assert.equal(await canConnect(socket), false, "no hub was started");
  } finally { restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("after up, claim/who/send default to the current room as you, and hooks install works for it", { timeout: 30000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), project = await mkdtemp(path.join(process.cwd(), ".tmp-proj-"));
  const env = { ...process.env, CHUTE_NO_MAIN: "", CHUTE_HOST: "" }, hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env }).then(result => result.stdout);
  try {
    await hw("up", "--room", "crew");
    assert.match(await hw("who"), /you/);
    assert.deepEqual(JSON.parse(await hw("claim")).claims, []);
    assert.equal(JSON.parse(await hw("claim", "claim", "--task", "docs", "--files", "README.md")).claim.agent, "you");
    assert.match(await hw("send", "--to", "agent-1", "hello"), /you->agent-1/);
    // hooks install with no --space: current room, agent-1's token, a command that runs as printed.
    const file = (await hw("hooks", "install", "--dir", project)).trim(), settings = JSON.parse(await readFile(file, "utf8"));
    const command = settings.hooks.PreToolUse[0].hooks[0].command;
    assert.match(command, /^npx -y chute-cli hook --space local:crew --token-file ".*agent-1\.token"$/);
    assert.deepEqual(Object.keys(settings.hooks).sort(), ["PostToolUse", "PreToolUse", "SessionStart", "Stop"]);
    // The hook command with those arguments reads agent-1's inbox (run here through this checkout instead of npx).
    const hookArgs = command.replace(/^npx -y chute-cli /, "").match(/"[^"]*"|\S+/g).map(item => item.replace(/^"|"$/g, ""));
    const child = execFile(process.execPath, [cli, ...hookArgs], { env: { ...env, CHUTE_HOOK_THROTTLE_MS: "0" } }), out = new Promise(resolve => { let text = ""; child.stdout.on("data", chunk => text += chunk); child.once("exit", () => resolve(text)); });
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", cwd: project }));
    assert.match(JSON.parse(await out).hookSpecificOutput.additionalContext, /hello/);
  } finally { await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); await rm(project, { recursive: true, force: true }); }
});
