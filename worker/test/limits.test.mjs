import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Space, demoSpaces, limitValue } from "../src/space.js";

function context(db = new DatabaseSync(":memory:")) {
  const sql = { exec(query, ...bindings) {
    const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
  return { storage: { sql, setAlarm: async () => {} }, getWebSockets: () => [], acceptWebSocket: () => {} };
}

const request = (path, { method = "GET", token, admin = false, body, ip } = {}) => new Request(`https://x${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(admin ? { "x-pipe-admin": "1" } : {}), ...(ip ? { "cf-connecting-ip": ip } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const value = async response => ({ status: response.status, body: await response.json().catch(() => null) });
const add = async (space, name, kind = "human") => (await value(await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name, kind } })))).body;
const send = (space, token, text, ip) => space.fetch(request("/space/test/msg", { method: "POST", token, ip, body: { to: "*", text } }));

test("limit config parsing", () => {
  assert.equal(limitValue({}, "X"), 0);
  assert.equal(limitValue({ X: "0" }, "X"), 0);
  assert.equal(limitValue({ X: "12" }, "X"), 12);
  assert.equal(limitValue({ X: "junk" }, "X", 5), 0);
  assert.equal(limitValue({}, "X", 5), 5);
  assert.deepEqual(demoSpaces({ DEMO_SPACES: " demo, lobby ,," }), ["demo", "lobby"]);
});

test("per-IP limit is on by default and \"0\" turns it off", async () => {
  const space = new Space(context(), {}), alice = await add(space, "alice");
  for (let i = 0; i < 120; i++) assert.equal((await send(space, alice.token, `m${i}`, "1.1.1.1")).status, 200);
  assert.equal((await send(space, alice.token, "one too many", "1.1.1.1")).status, 429);
  const open = new Space(context(), { RATE_LIMIT_IP_PER_MIN: "0" }), bob = await add(open, "bob");
  for (let i = 0; i < 121; i++) assert.equal((await send(open, bob.token, `m${i}`, "1.1.1.1")).status, 200);
});

test("only a human or the recipient's manager can send urgent messages or corrections", async () => {
  const space = new Space(context(), {}), human = await add(space, "sean"), agent = await add(space, "codex", "agent"), worker = await add(space, "claude", "agent");
  const sub = (await value(await space.fetch(request("/space/test/subs", { method: "POST", token: agent.token, body: { name: "helper" } })))).body;
  const post = (token, body) => space.fetch(request("/space/test/msg", { method: "POST", token, body })).then(value);
  const denied = await post(agent.token, { to: "claude", kind: "correction", text: "stop" });
  assert.equal(denied.status, 403); assert.match(denied.body.error, /claude's manager/);
  assert.equal((await post(agent.token, { to: "claude", text: "URGENT: stop now" })).status, 403);
  assert.equal((await post(agent.token, { to: "claude", text: "stop", urgent: true })).status, 403);
  assert.equal((await post(agent.token, { to: "*", kind: "correction", text: "everyone stop" })).status, 403);
  assert.equal((await post(sub.token, { to: "codex", kind: "correction", text: "no" })).status, 403);
  assert.equal((await post(agent.token, { to: "claude", text: "fyi" })).status, 200);
  assert.equal((await post(human.token, { to: "claude", kind: "correction", text: "stop" })).status, 200);
  assert.equal((await post(agent.token, { to: "codex/helper", kind: "correction", text: "use the other file" })).status, 200);
  assert.equal((await post(worker.token, { to: "sean", kind: "answer", text: "done" })).status, 200);
});

test("the sender's urgent flag reaches the recipient's inbox", async () => {
  const space = new Space(context(), {}), human = await add(space, "sean"), agent = await add(space, "claude", "agent");
  const post = body => space.fetch(request("/space/test/msg", { method: "POST", token: human.token, body })).then(value);
  assert.equal((await post({ to: "claude", kind: "correction", text: "when you can", urgent: false })).body.urgent, false);
  await post({ to: "claude", text: "now", urgent: true }); await post({ to: "claude", text: "plain" });
  const inbox = (await value(await space.fetch(request("/space/test/inbox", { token: agent.token })))).body.messages;
  assert.deepEqual(inbox.map(item => item.urgent), [false, true, undefined]);
});

test("the browser view takes a one-time code, never a token in the URL", async () => {
  const space = new Space(context(), {}), alice = await add(space, "alice");
  assert.equal((await space.fetch(request(`/space/test?view=${alice.token}`))).status, 401);
  const { path } = (await value(await space.fetch(request("/space/test/view", { method: "POST", token: alice.token })))).body;
  assert.match(path, /^\/space\/test\?code=[0-9a-f]{32}$/);
  const redeemed = await space.fetch(request(path));
  assert.equal(redeemed.status, 303); assert.equal(redeemed.headers.get("location"), "/space/test");
  const cookie = redeemed.headers.get("set-cookie"); assert.match(cookie, /^hw_view=[0-9a-f]{64}; Path=\/space\/test; .*HttpOnly; Secure; SameSite=Strict$/);
  assert.equal((await space.fetch(request(path))).status, 401);
  const page = await space.fetch(new Request("https://x/space/test", { headers: { cookie: cookie.split(";")[0] } }));
  assert.equal(page.status, 200); assert.match(await page.text(), /<title>test<\/title>/);
  assert.equal((await space.fetch(new Request("https://x/space/test/log", { headers: { cookie: cookie.split(";")[0] } }))).status, 401);
});

test("per-space limit counts every sender", async () => {
  const space = new Space(context(), { RATE_LIMIT_SPACE_PER_MIN: "3" }), alice = await add(space, "alice"), bob = await add(space, "bob");
  assert.equal((await send(space, alice.token, "1")).status, 200);
  assert.equal((await send(space, bob.token, "2")).status, 200);
  assert.equal((await send(space, alice.token, "3")).status, 200);
  const limited = await value(await send(space, bob.token, "4"));
  assert.equal(limited.status, 429); assert.equal(limited.body.error, "rate_limited"); assert.ok(limited.body.retry_after_ms > 0);
});

test("per-IP limit only stops the noisy address", async () => {
  const space = new Space(context(), { RATE_LIMIT_IP_PER_MIN: "2" }), alice = await add(space, "alice"), bob = await add(space, "bob");
  assert.equal((await send(space, alice.token, "1", "10.0.0.1")).status, 200);
  assert.equal((await send(space, alice.token, "2", "10.0.0.1")).status, 200);
  assert.equal((await send(space, alice.token, "3", "10.0.0.1")).status, 429);
  assert.equal((await send(space, bob.token, "4", "10.0.0.2")).status, 200);
});

test("demo join is off unless the space is listed", async () => {
  const space = new Space(context(), {});
  assert.equal((await space.fetch(request("/space/test/join", { method: "POST", body: { name: "alice" } }))).status, 404);
});

test("demo join issues agent tokens with per-IP and size caps", async () => {
  const space = new Space(context(), { DEMO_SPACES: "test", DEMO_JOIN_PER_IP_PER_HOUR: "2", DEMO_MAX_MEMBERS: "3" });
  const join = (name, ip = "10.0.0.1") => space.fetch(request("/space/test/join", { method: "POST", ip, body: { name } })).then(value);
  const alice = await join("alice");
  assert.equal(alice.status, 201); assert.equal(alice.body.name, "alice"); assert.match(alice.body.token, /^op_[0-9a-f]{64}$/);
  assert.equal((await join("Bad Name!")).status, 400);
  assert.equal((await join("alice", "10.0.0.9")).status, 409);
  assert.equal((await join("bob")).status, 201);
  assert.equal((await join("carol")).status, 429);
  assert.equal((await join("carol", "10.0.0.2")).status, 201);
  assert.equal((await join("dave", "10.0.0.3")).status, 409);
  const who = await value(await space.fetch(request("/space/test/who", { token: alice.body.token })));
  assert.equal(who.status, 200);
  assert.equal((await send(space, alice.body.token, "hello from the demo room")).status, 200);
});

test("read messages past the retention window are pruned, unread ones stay", async () => {
  const db = new DatabaseSync(":memory:"), space = new Space(context(db), {}), alice = await add(space, "alice"), bob = await add(space, "bob");
  const sendTo = async text => (await value(await space.fetch(request("/space/test/msg", { method: "POST", token: alice.token, body: { to: "bob", text } })))).body;
  const read = await sendTo("read"), unread = await sendTo("unread");
  await space.fetch(request("/space/test/ack", { method: "POST", token: bob.token, body: { ids: [read.id] } }));
  db.prepare("UPDATE msgs SET ts=ts-31*86400000").run(); db.prepare("DELETE FROM meta WHERE k='pruned'").run();
  await sendTo("trigger");
  assert.deepEqual(db.prepare("SELECT text FROM msgs ORDER BY id").all().map(row => row.text), ["unread", "trigger"]);
  assert.deepEqual(db.prepare("SELECT msg_id FROM inbox ORDER BY msg_id").all().map(row => row.msg_id), [unread.id, unread.id + 1]);
});
