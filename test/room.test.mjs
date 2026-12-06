import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { connectSpace } from "../lib/bus.mjs";
import { sleep, uniqueSocket, useHubEnv, waitFor } from "./hub-helpers.mjs";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pipe.mjs");

test("up and invite give two agents a working local room; only the human interrupts", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), buses = [];
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, HIVEWIRE_NO_MAIN: "" } }).then(result => result.stdout);
  try {
    const up = await hw("up", "--room", "crew");
    assert.match(up, /mcp --space local:crew --token-file ".*agent-1\.token"/);
    // The follow-up commands must run as printed, also after "npx hivewire up" where no hivewire is on PATH.
    assert.match(up, /^Add another agent or a teammate: node ".*pipe\.mjs" invite$/m);
    assert.match(up, /^Watch the room: +node ".*pipe\.mjs" tail --space local:crew --token-file ".*you\.token"$/m);
    const invite = await hw("invite");
    assert.match(invite, /mcp --space local:crew --token-file ".*agent-2\.token"/);
    assert.match(invite, /^Shared folder: .*HIVEWIRE_TOKEN_FILE="[^"]*agent-2\.token"/m);
    const token = name => readFile(path.join(home, "rooms", "crew", `${name}.token`), "utf8").then(value => value.trim()), got = [];
    const one = connectSpace({ url: "local:crew", token: await token("agent-1"), onMsg: env => got.push(env) }), two = connectSpace({ url: "local:crew", token: await token("agent-2") }); buses.push(one, two);
    await waitFor(() => one.me === "agent-1" && two.me === "agent-2", 5000, "both agents");
    // A local room has no cloud ids to stay clear of, so its ids start at 1 (agents read and quote them).
    assert.equal((await two.send({ to: "agent-1", kind: "question", text: "ready?" })).id, 1);
    await waitFor(() => got.some(env => env.text === "ready?" && env.from === "agent-2"), 5000, "delivery");
    one.ack([1]);
    await assert.rejects(two.send({ to: "agent-1", kind: "correction", text: "stop" }), { reason: "forbidden" });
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
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, HIVEWIRE_NO_MAIN: "", HIVEWIRE_CLAIM_TTL_SEC: "1" } }).then(result => result.stdout);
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
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, HIVEWIRE_NO_MAIN: "", HIVEWIRE_CLAIM_GRACE_SEC: "1" } }).then(result => result.stdout);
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

test("a changed note in a local room briefs the holder of an overlapping claim", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-room-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off");
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, HIVEWIRE_NO_MAIN: "" } }).then(result => result.stdout);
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
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, HIVEWIRE_NO_MAIN: "" } }).then(result => result.stdout);
  const as = name => ["--space", "local:crew", "--token-file", path.join(home, "rooms", "crew", `${name}.token`)];
  const inbox = async name => JSON.parse(await hw("inbox", ...as(name), "--json")).messages;
  try {
    await hw("up", "--room", "crew");
    await hw("send", ...as("agent-1"), "--to", "*", "--kind", "decision", "tabs, not spaces");
    await hw("invite");
    const [summary, ...rest] = await inbox("agent-2");
    assert.deepEqual(rest, []);
    assert.equal(summary.from, "hivewire");
    assert.match(summary.text, /^Room decisions made before you joined:\n- \d{4}-\d\d-\d\d agent-1: tabs, not spaces$/);
    assert.equal((await inbox("agent-2")).length, 1);
    assert.deepEqual((await inbox("you")).map(item => item.text), ["tabs, not spaces"]);
  } finally { await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
