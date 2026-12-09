import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Space } from "../src/space.js";

function context(db) {
  const sql = { exec(query, ...bindings) {
    const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
  return { storage: { sql, setAlarm: async () => {} }, getWebSockets: () => [], acceptWebSocket: () => {} };
}
const request = (path, { method = "GET", token, admin = false, body } = {}) => new Request(`https://x${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(admin ? { "x-pipe-admin": "1" } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });

test("a member that joins after room decisions gets them once as a summary; members who were there do not", async () => {
  const space = new Space(context(new DatabaseSync(":memory:")), {});
  const add = async name => (await (await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name, kind: "agent" } }))).json()).token;
  const inbox = async token => (await (await space.fetch(request("/space/test/inbox", { token }))).json()).messages;
  const [alice, bob] = [await add("alice"), await add("bob")];
  await space.fetch(request("/space/test/msg", { method: "POST", token: alice, body: { to: "*", kind: "decision", text: "SQLite, not Postgres: one file, no server." } }));
  await space.fetch(request("/space/test/msg", { method: "POST", token: alice, body: { to: "bob", kind: "decision", text: "private" } }));
  const carol = await add("carol");
  const [summary, ...rest] = await inbox(carol);
  assert.deepEqual(rest, []);
  assert.equal(summary.from, "chute"); assert.equal(summary.kind, "decision");
  assert.match(summary.text, /^Room decisions made before you joined:\n- \d{4}-\d\d-\d\d alice: SQLite, not Postgres: one file, no server\.$/);
  assert.equal((await inbox(carol)).length, 1);
  assert.deepEqual((await inbox(bob)).map(item => item.from), ["alice", "alice"]);
  assert.deepEqual(await inbox(alice), []);
});

test("a member that connects with a new session id gets its last messages once; a reconnect or a new member gets none", async () => {
  const space = new Space(context(new DatabaseSync(":memory:")), {});
  const add = async name => (await (await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name, kind: "agent" } }))).json()).token;
  const inbox = async token => (await (await space.fetch(request("/space/test/inbox", { token }))).json()).messages;
  const connect = async (token, session) => {
    const OriginalPair = globalThis.WebSocketPair, OriginalResponse = globalThis.Response, sent = [];
    globalThis.WebSocketPair = class { constructor() { this.client = {}; this.server = { readyState: 1, serializeAttachment() {}, send(value) { sent.push(JSON.parse(value)); } }; } };
    globalThis.Response = class { constructor(body, init) { Object.assign(this, init); } };
    try { await space.fetch(new Request(`https://x/space/test/ws?provider=mcp&session=${session}`, { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `chute, chute.bearer.${token}` } })); }
    finally { globalThis.WebSocketPair = OriginalPair; globalThis.Response = OriginalResponse; }
    return sent.filter(frame => frame.type === "msg" && frame.from === "chute");
  };
  const [alice, bob] = [await add("alice"), await add("bob")];
  assert.deepEqual(await connect(bob, "b1"), []);
  const question = await (await space.fetch(request("/space/test/msg", { method: "POST", token: alice, body: { to: "bob", kind: "question", text: "Which   port?" } }))).json();
  await space.fetch(request("/space/test/ack", { method: "POST", token: bob, body: { ids: [question.id] } }));
  await space.fetch(request("/space/test/msg", { method: "POST", token: bob, body: { to: "*", text: "8080" } }));
  assert.deepEqual(await connect(bob, "b1"), []);
  const [catchup, ...rest] = await connect(bob, "b2");
  assert.deepEqual(rest, []);
  assert.match(catchup.text, /^Welcome back\. Your last messages in this room before this session:\n- #\d+ alice to you question: Which port\?\n- #\d+ you to all: 8080$/);
  assert.equal((await connect(bob, "b2")).length, 1);
  assert.deepEqual((await inbox(bob)).map(item => item.from), ["chute"]);
  assert.deepEqual(await connect(alice, "a1"), []);
});
