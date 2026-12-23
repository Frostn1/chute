import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { connectSpace, http } from "../lib/bus.mjs";
import { hubDurability, hubMode } from "../lib/hub-client.mjs";
import { startFakeCloud } from "./fake-cloud.mjs";
import { canConnect, sleep, startHub, uniqueSocket, useHubEnv, waitFor } from "./hub-helpers.mjs";

const members = [{ name: "a", kind: "human", token: "op_a" }, { name: "b", kind: "human", token: "op_b" }, { name: "c", kind: "agent", token: "op_c" }];
const tempHome = () => mkdtemp(path.join(process.cwd(), ".tmp-hub-"));
const client = (url, token, agent, handlers = {}) => connectSpace({ url, token, agent, provider: "test", ...handlers });
async function lineClient(socketPath, home, first) {
  const socket = net.createConnection(socketPath), connected = new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); }), key = (await readFile(path.join(home, "hub", "hub.key"), "utf8")).trim(); await connected; socket.write(JSON.stringify({ type: "auth", key }) + "\n");
  let buffer = "", queue = [], wake; socket.on("data", chunk => { buffer += chunk; for (;;) { const at = buffer.indexOf("\n"); if (at < 0) break; queue.push(JSON.parse(buffer.slice(0, at))); buffer = buffer.slice(at + 1); if (wake?.()) wake = null; } });
  const next = (type, timeout = 3000) => new Promise((resolve, reject) => { let timer; const take = () => { const at = queue.findIndex(item => !type || item.type === type); if (at >= 0) { clearTimeout(timer); resolve(queue.splice(at, 1)[0]); return true; } }; if (take()) return; wake = take; timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeout); });
  if (first) socket.write(JSON.stringify(first) + "\n"); return { socket, next, write: value => socket.write(JSON.stringify(value) + "\n") };
}

test("local exchange stays local and has low latency", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket }); const buses = [];
  try {
    const gotA = [], gotB = [], sentAt = new Map(), latency = [];
    const a = client(cloud.url("local-test"), "op_a", "a", { onMsg: env => gotA.push(env) }), b = client(cloud.url("local-test"), "op_b", "b", { onMsg(env) { gotB.push(env); const at = sentAt.get(env.text); if (at) latency.push(performance.now() - at); } }); buses.push(a, b);
    await waitFor(() => a.me === "a" && b.me === "b", 5000, "local clients"); await sleep(100);
    const question = await a.send({ to: "b", kind: "question", text: "question" }); const answer = await b.send({ to: "a", kind: "answer", reply_to: question.id, text: "answer" }); await a.send({ to: "b", kind: "correction", reply_to: answer.id, text: "correction" }); b.ack([question.id]);
    for (let i = 0; i < 200; i++) { const text = `latency-${i}`; sentAt.set(text, performance.now()); await a.send({ to: "b", text }); }
    await waitFor(() => latency.length === 200, 5000, "latency messages"); const sorted = latency.toSorted((x, y) => x - y), pick = p => sorted[Math.floor((sorted.length - 1) * p)]; console.log(`hub latency p50=${pick(.5).toFixed(2)}ms p95=${pick(.95).toFixed(2)}ms max=${sorted.at(-1).toFixed(2)}ms`); assert.ok(pick(.95) < 50); assert.equal(cloud.store.messages.length, 0); assert.equal(gotA.some(item => item.text === "answer"), true); assert.equal(gotB.some(item => item.text === "correction"), true);
  } finally { for (const bus of buses) bus.close(); await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("offline queue drains once in order with claim mapping and reply mapping", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket); let hub = await startHub({ home, socket, env: { CHUTE_HUB_UPLINK_OVERRIDE: "http://127.0.0.1:1" } }); const buses = [];
  try {
    const gotA = [], statuses = []; const a = client(cloud.url("sync"), "op_a", "a", { onMsg: env => gotA.push(env) }), b = client(cloud.url("sync"), "op_b", "b", { onMsg: env => { if (env.text === "team status") statuses.push(env); } }); buses.push(a, b); await waitFor(() => a.me && b.me, 5000, "offline clients");
    await a.send({ to: "b", text: "local" }); const remote = await a.send({ to: "c", kind: "question", text: "remote question" }); await a.send({ to: "*", kind: "status", text: "team status" }); await a.send({ to: "*", text: "local broadcast" });
    const pending = await http({ url: cloud.url("sync"), token: "op_a", method: "POST", path: "claim", body: { action: "claim", task: "work", files: ["x"] } }); assert.match(pending.claim.id, /^pending:/); await http({ url: cloud.url("sync"), token: "op_a", method: "POST", path: "claim", body: { action: "heartbeat", id: pending.claim.id, note: "alive" } });
    const ctl = await lineClient(socket, home); ctl.write({ type: "status-hub" }); const status = await ctl.next("hub-status"); ctl.socket.destroy(); assert.equal(status.spaces[cloud.url("sync")].queue, 4);
    for (const bus of buses) bus.close(); await hub.kill(); hub = await startHub({ home, socket }); await waitFor(() => cloud.store.requests.filter(item => item.method === "POST" && ["msg", "claim"].includes(item.route)).length >= 4, 10000, "queue drain");
    const posts = cloud.store.requests.filter(item => item.method === "POST" && ["msg", "claim"].includes(item.route)); assert.deepEqual(posts.map(item => item.route === "msg" ? item.body.text : item.body.action), ["remote question", "team status", "claim", "heartbeat"]); assert.equal(posts[3].body.id, cloud.store.claims[0].id); assert.equal(posts.some(item => item.body?.text === "local broadcast"), false);
    const again = client(cloud.url("sync"), "op_a", "a", { onMsg: env => gotA.push(env) }), bAgain = client(cloud.url("sync"), "op_b", "b", { onMsg: env => { if (env.text === "team status") statuses.push(env); } }); buses.push(again, bAgain); await waitFor(() => again.me === "a" && bAgain.me === "b"); await sleep(150); const cloudRemote = cloud.store.messages.find(item => item.text === "remote question"); cloud.seed("sync", "c", { to: "a", kind: "answer", reply_to: cloudRemote.id, text: "remote answer" }); await waitFor(() => gotA.some(item => item.text === "remote answer")); assert.equal(gotA.find(item => item.text === "remote answer").reply_to, remote.id); assert.equal(new Set(statuses.map(item => item.id)).size, 1); // replays of the same unacked local id are fine; a second copy under the cloud id is not
  } finally { for (const bus of buses) bus.close(); await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("inflight message is recovered idempotently", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket); let hub = await startHub({ home, socket });
  try {
    const bus = client(cloud.url("idem"), "op_a", "a"); await waitFor(() => bus.me === "a"); bus.close(); await hub.kill(); const existing = cloud.seed("idem", "a", { to: "c", kind: "question", text: "already sent" });
    const db = new DatabaseSync(path.join(home, "hub", "hub.db")); db.exec("PRAGMA busy_timeout=5000"); db.prepare("INSERT INTO uplink(uid,space,member,op,body,state,attempts,created) VALUES(?,?,?,?,?,'inflight',1,?)").run(randomUUID(), cloud.url("idem"), "a", "msg", JSON.stringify({ to: "c", kind: "question", text: "already sent", local_id: 1000000999 }), existing.ts); db.close();
    hub = await startHub({ home, socket }); await sleep(1000); assert.equal(cloud.store.messages.filter(item => item.text === "already sent").length, 1);
  } finally { await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("crash restart replays unacked and preserves pending send", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket }); const seen = new Map(), buses = [];
  try {
    let opens = 0; const a = client(cloud.url("crash"), "op_a", "a", { onOpen: () => opens++ }), b = client(cloud.url("crash"), "op_b", "b", { onOpen: () => opens++, onMsg: env => seen.set(env.id, (seen.get(env.id) || 0) + 1) }); buses.push(a, b); await waitFor(() => a.me && b.me);
    for (let i = 0; i < 3; i++) await a.send({ to: "b", text: `before-${i}` }); const pending = a.send({ to: "b", text: "during-crash" }); await hub.kill(); await pending; await waitFor(() => opens >= 4 && [...seen.values()].length === 4, 10000, "reconnect to the auto-started hub"); await sleep(300); assert.deepEqual([...seen.values()], [1, 1, 1, 1]);
    // The restarted hub must replay b's 3+1 unacked messages: a fresh client for b gets them all again.
    const replay = []; const b2 = client(cloud.url("crash"), "op_b", "b", { onMsg: env => replay.push(env.text) }); buses.push(b2); await waitFor(() => replay.length >= 4, 5000, "replay after crash"); assert.deepEqual(replay.toSorted(), ["before-0", "before-1", "before-2", "during-crash"]);
    for (const bus of buses) bus.close(); buses.length = 0; await sleep(100); const ctl = await lineClient(socket, home); ctl.write({ type: "shutdown" }); await ctl.next("ok"); ctl.socket.destroy(); await waitFor(async () => !(await canConnect(socket)), 3000, "restarted hub stop");
  } finally { for (const bus of buses) bus.close(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("key access control, hub isolation, and cloud bridge", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), homeA = await tempHome(), homeB = await tempHome(), socketA = uniqueSocket(), socketB = uniqueSocket(), hubA = await startHub({ home: homeA, socket: socketA }), hubB = await startHub({ home: homeB, socket: socketB }); let restore = useHubEnv(homeA, socketA); const buses = [];
  try {
    const wrong = net.createConnection(socketA); let bytes = 0; wrong.on("data", chunk => bytes += chunk.length); await new Promise(resolve => wrong.once("connect", resolve)); wrong.write('{"type":"auth","key":"wrong"}\n'); await new Promise(resolve => wrong.once("close", resolve)); assert.equal(bytes, 0);
    const keyA = (await readFile(path.join(homeA, "hub", "hub.key"), "utf8")).trim(), crossed = net.createConnection(socketB); await new Promise(resolve => crossed.once("connect", resolve)); crossed.write(JSON.stringify({ type: "auth", key: keyA }) + "\n"); await new Promise(resolve => crossed.once("close", resolve));
    const received = []; const a = client(cloud.url("access"), "op_a", "a", { onMsg: env => received.push(env) }); buses.push(a); await waitFor(() => a.me); restore(); restore = useHubEnv(homeB, socketB); const b = client(cloud.url("access"), "op_b", "b"); buses.push(b); await waitFor(() => b.me); await b.send({ to: "a", text: "across hubs" }); await waitFor(() => received.some(item => item.text === "across hubs")); assert.equal(cloud.store.messages.some(item => item.text === "across hubs"), true);
  } finally { for (const bus of buses) bus.close(); restore(); await hubA.kill(); await hubB.kill(); await cloud.close(); await rm(homeA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); await rm(homeB, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("mode off uses cloud without creating a hub socket", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"); const buses = [];
  try { const got = [], a = client(cloud.url("off"), "op_a", "a"), b = client(cloud.url("off"), "op_b", "b", { onMsg: env => got.push(env) }); buses.push(a, b); await waitFor(() => a.me && b.me); await a.send({ to: "b", text: "cloud only" }); await waitFor(() => got.length); assert.equal((await http({ url: cloud.url("off"), token: "op_a", path: "who" })).members.length, 3); assert.equal(await canConnect(socket), false); }
  finally { for (const bus of buses) bus.close(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("hub status: count of local agents, then one no-local-agents status, never blank", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket }); let bus;
  try {
    bus = client(cloud.url("status"), "op_a", "a"); await waitFor(() => bus.me === "a"); await waitFor(() => String(members[0].status).startsWith("hub: 1 local agent:"), 5000, "hub status"); bus.close(); bus = null;
    await waitFor(() => members[0].status === "hub: no local agents", 5000, "no-agents status"); members[0].status = "human status"; await sleep(2300); assert.equal(members[0].status, "human status");
  } finally { members[0].status = ""; bus?.close(); await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true }); }
});

test("duplicate cid returns the same local envelope", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket });
  try { const raw = await lineClient(socket, home, { type: "attach", space: cloud.url("dedupe"), token: "op_a", agent: "a", provider: "raw" }); await raw.next("hello"); const frame = { type: "send", cid: randomUUID(), to: "b", text: "once" }; raw.write(frame); const one = await raw.next("sent"); raw.write(frame); const two = await raw.next("sent"); assert.equal(two.envelope.id, one.envelope.id); const db = new DatabaseSync(path.join(home, "hub", "hub.db")); assert.equal(db.prepare("SELECT count(*) n FROM envelopes WHERE space=? AND cid=?").get(cloud.url("dedupe"), frame.cid).n, 1); db.close(); raw.socket.destroy(); }
  finally { await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("CLI request refreshes locality for an expired member", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket }); let bus;
  try {
    bus = client(cloud.url("request-local"), "op_c", "c"); await waitFor(() => bus.me === "c");
    await http({ url: cloud.url("request-local"), token: "op_a", path: "inbox" });
    const db = new DatabaseSync(path.join(home, "hub", "hub.db")); db.exec("PRAGMA busy_timeout=5000"); db.prepare("UPDATE members SET last_attach=0 WHERE space=? AND name='a'").run(cloud.url("request-local")); db.close();
    await http({ url: cloud.url("request-local"), token: "op_a", path: "inbox" });
    const sent = await bus.send({ to: "a", text: "local after CLI request" });
    assert.ok(sent.id >= 1_000_000_000);
    assert.equal(cloud.store.messages.some(item => item.text === "local after CLI request"), false);
  } finally { bus?.close(); await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true }); }
});

test("batched burst keeps order", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket }), buses = [];
  try { const received = [], b = client(cloud.url("burst"), "op_b", "b", { onMsg: env => received.push(env) }); buses.push(b); await waitFor(() => b.me === "b"); const a = await lineClient(socket, home, { type: "attach", space: cloud.url("burst"), token: "op_a", agent: "a", provider: "raw" }); await a.next("hello"); const frames = Array.from({ length: 500 }, (_, i) => ({ type: "send", cid: randomUUID(), to: "b", text: `burst-${i}` })); a.socket.write(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n"); const sent = []; for (let i = 0; i < frames.length; i++) sent.push(await a.next("sent", 10000)); await waitFor(() => received.length === 500, 10000, "burst delivery"); assert.deepEqual(received.map(item => item.text), frames.map(item => item.text)); assert.deepEqual(sent.map(item => item.envelope.text), frames.map(item => item.text)); for (let i = 1; i < received.length; i++) assert.ok(received[i].id > received[i - 1].id); const ctl = await lineClient(socket, home); ctl.write({ type: "status-hub" }); const status = await ctl.next("hub-status"); assert.ok(status.commits < 100, `expected fewer than 100 commits, got ${status.commits}`); ctl.socket.destroy(); const db = new DatabaseSync(path.join(home, "hub", "hub.db")); assert.equal(db.prepare("SELECT count(*) n FROM envelopes WHERE space=?").get(cloud.url("burst")).n, 500); assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE space=?").get(cloud.url("burst")).n, 500); db.close(); a.socket.destroy(); }
  finally { for (const bus of buses) bus.close(); await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("crash between delivery and commit loses nothing and duplicates nothing", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket); let hub = await startHub({ home, socket, env: { CHUTE_HUB_TEST_CRASH_BEFORE_COMMIT: "4" } }); const buses = [], texts = Array.from({ length: 8 }, (_, i) => `crash-batch-${i}`), seen = [], preCrash = [], postCrash = []; let restarted = false, crashedDelivered = false, crashedId, crashedCid, retryId;
  try { const a = client(cloud.url("crash-batch"), "op_a", "a"), b = client(cloud.url("crash-batch"), "op_b", "b", { onClose: () => restarted = true, onEnvelope: env => { if (env.from !== "a" || !texts.includes(env.text)) return; if (!restarted) { preCrash.push(env.id); if (env.text === texts[3]) { crashedDelivered = true; crashedId = env.id; crashedCid = env.cid; } } else { if (env.text === texts[3] && env.id !== crashedId) retryId = env.id; if (!preCrash.includes(env.id)) postCrash.push(env.id); } }, onMsg: env => { if (!texts.includes(env.text)) return; seen.push(env.text); b.ack([env.id]); } }); buses.push(a, b); await waitFor(() => a.me === "a" && b.me === "b"); const sends = []; for (const text of texts) { const pending = a.send({ to: "b", text }); sends.push(pending); await pending; } await Promise.all(sends); await waitFor(() => seen.length === texts.length, 10000, "all crash messages"); assert.deepEqual(seen, texts); assert.equal(crashedDelivered, true); await waitFor(() => retryId && postCrash.length > 0, 5000, "post-restart delivery"); await waitFor(() => hub.child.exitCode != null, 3000, "crashed hub exit"); assert.ok(typeof hub.child.exitCode === "number" && hub.child.exitCode !== 0 && hub.child.exitCode !== null, `expected crashed hub to exit nonzero, got ${hub.child.exitCode}`); assert.ok(retryId > Math.max(...preCrash)); assert.ok(Math.min(...postCrash) > Math.max(...preCrash)); await waitFor(() => { const db = new DatabaseSync(path.join(home, "hub", "hub.db")); const count = db.prepare("SELECT count(*) n FROM inbox WHERE space=? AND member='b' AND acked_ts IS NULL").get(cloud.url("crash-batch")).n; db.close(); return count === 0; }, 5000, "all alias inbox rows acked"); const db = new DatabaseSync(path.join(home, "hub", "hub.db")); assert.equal(db.prepare("SELECT count(*) n FROM envelopes WHERE space=? AND id=?").get(cloud.url("crash-batch"), crashedId).n, 0); assert.deepEqual({ ...db.prepare("SELECT id,text,cid FROM envelopes WHERE space=? AND id=?").get(cloud.url("crash-batch"), retryId) }, { id: retryId, text: texts[3], cid: crashedCid }); db.close(); const replay = [], fresh = client(cloud.url("crash-batch"), "op_b", "b", { onMsg: env => replay.push(env) }); buses.push(fresh); await waitFor(() => fresh.me === "b"); await sleep(300); assert.equal(replay.length, 0); assert.equal(new Set(seen).size, texts.length); }
  finally { for (const bus of buses) bus.close(); await hub.kill(); if (await canConnect(socket)) { const ctl = await lineClient(socket, home); ctl.write({ type: "shutdown" }); await ctl.next("ok"); ctl.socket.destroy(); await waitFor(async () => !(await canConnect(socket)), 3000, "auto-started hub stop"); } restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("durability option and hub config forms", { timeout: 20000 }, async () => {
  const old = { home: process.env.CHUTE_HOME, hub: process.env.CHUTE_HUB, sync: process.env.CHUTE_HUB_SYNC }; const statusOf = async (home, socket, env = {}) => { const hub = await startHub({ home, socket, env }), ctl = await lineClient(socket, home); ctl.write({ type: "status-hub" }); const status = await ctl.next("hub-status"); ctl.socket.destroy(); await hub.kill(); return status; };
  try { delete process.env.CHUTE_HUB_SYNC; const normalHome = await tempHome(), normal = await statusOf(normalHome, uniqueSocket()); assert.equal(normal.durability, "normal"); assert.equal(normal.synchronous, 1); await rm(normalHome, { recursive: true, force: true }); const fullHome = await tempHome(), full = await statusOf(fullHome, uniqueSocket(), { CHUTE_HUB_SYNC: "full" }); assert.equal(full.durability, "full"); assert.equal(full.synchronous, 2); await rm(fullHome, { recursive: true, force: true }); const configHome = await tempHome(); await writeFile(path.join(configHome, "config.json"), JSON.stringify({ hub: { mode: "on", durability: "full" } })); const configured = await statusOf(configHome, uniqueSocket()); assert.equal(configured.durability, "full"); assert.equal(configured.synchronous, 2); process.env.CHUTE_HOME = configHome; delete process.env.CHUTE_HUB; delete process.env.CHUTE_HUB_SYNC; assert.equal(hubMode(), "on"); assert.equal(hubDurability(), "full"); await writeFile(path.join(configHome, "config.json"), JSON.stringify({ hub: "auto" })); assert.equal(hubMode(), "auto"); await writeFile(path.join(configHome, "config.json"), JSON.stringify({ hub: { durability: "normal" } })); assert.equal(hubMode(), "off"); await rm(configHome, { recursive: true, force: true }); }
  finally { old.home === undefined ? delete process.env.CHUTE_HOME : process.env.CHUTE_HOME = old.home; old.hub === undefined ? delete process.env.CHUTE_HUB : process.env.CHUTE_HUB = old.hub; old.sync === undefined ? delete process.env.CHUTE_HUB_SYNC : process.env.CHUTE_HUB_SYNC = old.sync; }
});

test("startup initializes sqlite before accepting", { timeout: 20000 }, async () => {
  const home = await tempHome(), socket = uniqueSocket(), dbPath = path.join(home, "hub", "hub.db"); let stop = false, opens = 0, hub;
  const probe = (async () => { while (!stop) { if (existsSync(dbPath)) { const db = new DatabaseSync(dbPath); db.exec("PRAGMA busy_timeout=5000"); db.prepare("SELECT name FROM sqlite_master LIMIT 1").get(); db.close(); opens++; } await sleep(1); } })();
  try { hub = await startHub({ home, socket }); const db = new DatabaseSync(dbPath), tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name)); db.close(); assert.ok(opens > 0); for (const name of ["members", "envelopes", "inbox", "idmap", "uplink", "meta"]) assert.ok(tables.has(name), `missing ${name}`); }
  finally { stop = true; await probe; await hub?.kill(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("hub prunes read messages past retention on start and keeps unread ones", { timeout: 20000 }, async () => {
  const cloud = await startFakeCloud({ members }), home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), env = { CHUTE_HUB_RETENTION_DAYS: "0.00001" }; let hub = await startHub({ home, socket, env }); const buses = [];
  try {
    const space = cloud.url("retention"), a = client(space, "op_a", "a"), b = client(space, "op_b", "b"); buses.push(a, b);
    await waitFor(() => a.me === "a" && b.me === "b");
    const read = await a.send({ to: "b", text: "read" }), unread = await a.send({ to: "b", text: "unread" }); b.ack([read.id]);
    const count = id => { const db = new DatabaseSync(path.join(home, "hub", "hub.db")), n = db.prepare("SELECT count(*) n FROM envelopes WHERE space=? AND id=?").get(space, id).n; db.close(); return n; };
    await waitFor(() => { const db = new DatabaseSync(path.join(home, "hub", "hub.db")), row = db.prepare("SELECT acked_ts FROM inbox WHERE space=? AND id=?").get(space, read.id); db.close(); return row?.acked_ts; }, 5000, "ack");
    for (const bus of buses.splice(0)) bus.close(); await hub.kill(); await sleep(1000); hub = await startHub({ home, socket, env });
    await waitFor(() => count(read.id) === 0, 3000, "prune"); assert.equal(count(unread.id), 1);
  } finally { for (const bus of buses) bus.close(); await hub.kill(); restore(); await cloud.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("a non-object frame closes only its own connection, before or after auth", { timeout: 20000 }, async () => {
  const home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket }); const buses = [];
  try {
    const key = (await readFile(path.join(home, "hub", "hub.key"), "utf8")).trim();
    const closedAfter = lines => new Promise((resolve, reject) => { const conn = net.createConnection(socket); conn.once("connect", () => { for (const line of lines) conn.write(line + "\n"); }); conn.once("error", () => {}); conn.once("close", () => resolve(true)); setTimeout(() => { conn.destroy(); reject(new Error(`connection stayed open after ${lines.join(" | ")}`)); }, 3000); });
    for (const bad of ["null", "42", "[]", '"x"', "true"]) {
      await closedAfter([bad]);
      await closedAfter([JSON.stringify({ type: "auth", key }), bad]);
    }
    // A frame with a wrong shape for its type is also only that connection's problem.
    await closedAfter([JSON.stringify({ type: "auth", key }), JSON.stringify({ type: "add-member", space: "local:t", name: "x", kind: "agent", token: 5 })]);
    assert.equal(hub.child.exitCode, null, "hub must still run");
    // The hub still serves a real client afterwards.
    const { next, write, socket: conn } = await lineClient(socket, home); buses.push({ close: () => conn.destroy() });
    write({ type: "ping" }); assert.equal((await next("pong")).type, "pong");
  } finally { for (const bus of buses) bus.close(); await hub.kill(); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("local room members are stored as hashes only, and old plaintext rows are cleared", { timeout: 20000 }, async () => {
  const home = await tempHome(), socket = uniqueSocket(), restore = useHubEnv(home, socket); let hub = await startHub({ home, socket }); const buses = [];
  const dbFile = path.join(home, "hub", "hub.db"), rows = () => { const db = new DatabaseSync(dbFile), value = db.prepare("SELECT name, token, token_hash FROM members WHERE space='local:sec' ORDER BY name").all(); db.close(); return value; };
  try {
    const { next, write, socket: conn } = await lineClient(socket, home);
    write({ type: "add-member", space: "local:sec", name: "agent-1", kind: "agent", token: "op_secret_one" }); await next("ok"); conn.destroy();
    assert.deepEqual(rows().map(row => [row.name, row.token]), [["agent-1", null]]);
    assert.ok(!(await readFile(dbFile)).includes("op_secret_one"), "plain token must not be in hub.db");
    // A row written by an older hub (plain token) loses it on the next start and still authenticates.
    await hub.kill(); await sleep(300);
    const db = new DatabaseSync(dbFile); db.prepare("UPDATE members SET token='op_secret_one' WHERE space='local:sec'").run(); db.close();
    hub = await startHub({ home, socket });
    assert.deepEqual(rows().map(row => [row.name, row.token]), [["agent-1", null]]);
    const bus = client("local:sec", "op_secret_one", "agent-1"); buses.push(bus);
    await waitFor(() => bus.me === "agent-1", 5000, "attach by hash");
  } finally { for (const bus of buses) bus.close(); await hub.kill(); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
