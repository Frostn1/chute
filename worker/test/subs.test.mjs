import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Space } from "../src/space.js";

function context(db = new DatabaseSync(":memory:")) {
  const sockets = [];
  const sql = { exec(query, ...bindings) {
    const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
  return { db, sockets, ctx: { storage: { sql, setAlarm: async () => {} }, getWebSockets: () => sockets, acceptWebSocket: socket => sockets.push(socket) } };
}

const request = (path, { method = "GET", token, admin = false, body } = {}) => new Request(`https://x${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(admin ? { "x-pipe-admin": "1" } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const value = async response => ({ status: response.status, body: await response.json() });
async function add(space, name, kind = "agent") { return (await value(await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name, kind } })))).body; }

test("sub-members create, list, rotate, receive, delete, limit, and cascade", async () => {
  const { ctx, sockets } = context(), space = new Space(ctx, {}), parent = await add(space, "alice", "human"), viewer = await add(space, "watch", "viewer");
  let result = await value(await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: "sim" } })));
  assert.equal(result.status, 201); assert.equal(result.body.name, "alice/sim"); assert.equal(result.body.parent, "alice"); const firstToken = result.body.token;
  result = await value(await space.fetch(request("/space/test/subs", { token: parent.token })));
  assert.equal(result.body.parent, "alice"); assert.equal(result.body.subs[0].parent, "alice");
  assert.equal((await value(await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: "BAD" } })))).status, 400);
  assert.equal((await space.fetch(request("/space/test/subs", { method: "POST", token: viewer.token, body: { name: "x" } }))).status, 403);
  assert.deepEqual((await value(await space.fetch(request("/space/test/subs", { method: "POST", token: firstToken, body: { name: "x" } })))).body, { error: "sub-members cannot create sub-members" });
  result = await value(await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: "sim", rotate: true } })));
  assert.equal(result.status, 200); assert.equal(result.body.rotated, true); const subToken = result.body.token;
  assert.equal((await space.fetch(request("/space/test/who", { token: firstToken }))).status, 401);
  await space.fetch(request("/space/test/msg", { method: "POST", token: parent.token, body: { to: "alice/sim", text: "direct" } }));
  await space.fetch(request("/space/test/msg", { method: "POST", token: viewer.token, body: { to: "*", text: "no" } }));
  const other = await add(space, "sam", "human");
  await space.fetch(request("/space/test/msg", { method: "POST", token: other.token, body: { to: "*", text: "all" } }));
  result = await value(await space.fetch(request("/space/test/inbox", { token: subToken })));
  assert.deepEqual(result.body.messages.map(item => item.text), ["direct", "all"]);
  assert.equal((await value(await space.fetch(request("/space/test/who", { token: subToken })))).body.members.find(item => item.name === "alice/sim").parent, "alice");
  await space.fetch(request("/space/test/subs/sim", { method: "DELETE", token: parent.token }));
  assert.equal((await space.fetch(request("/space/test/who", { token: subToken }))).status, 401);
  for (let i = 0; i < 20; i++) assert.equal((await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: `s${i}` } }))).status, 201);
  assert.deepEqual((await value(await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: "overflow" } })))).body, { error: "sub-member limit reached (20)" });
  const last = await value(await space.fetch(request("/space/test/subs", { token: parent.token }))); const doomedToken = (await value(await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: "s0", rotate: true } })))).body.token;
  assert.equal(last.body.subs.length, 20);
  const closed = []; sockets.push({ readyState: 1, deserializeAttachment: () => ({ name: "alice/s0" }), close: (code, reason) => closed.push([code, reason]), send() {} });
  await space.fetch(request("/admin/space/test/members/alice", { method: "DELETE", admin: true }));
  assert.equal((await space.fetch(request("/space/test/who", { token: doomedToken }))).status, 401);
  assert.deepEqual(closed, [[1008, "member deleted"]]);
});

test("offline sub-members are ended without stale run metadata and record disconnect time", async () => {
  const { ctx, db, sockets } = context(), space = new Space(ctx, {}), parent = await add(space, "parent", "human");
  await space.fetch(request("/space/test/subs", { method: "POST", token: parent.token, body: { name: "helper" } }));
  db.prepare("INSERT INTO presence(name,provider,account,status,last_seen,client) VALUES(?,?,?,?,?,?)").run("parent/helper", "direct", "old-account", "busy", 123, "1.0.0");
  let listed = (await value(await space.fetch(request("/space/test/subs", { token: parent.token })))).body.subs[0];
  assert.deepEqual({ online: listed.online, state: listed.state, provider: listed.provider, account: listed.account, status: listed.status, client: listed.client, last_seen: listed.last_seen }, { online: false, state: "ended", provider: "", account: "", status: "", client: "", last_seen: 123 });
  const before = Date.now(), socket = { readyState: 1, deserializeAttachment: () => ({ name: "parent/helper", provider: "direct", connected: before }), close() { this.readyState = 3; }, send() {} }; sockets.push(socket); space.webSocketClose(socket);
  listed = (await value(await space.fetch(request("/space/test/subs", { token: parent.token })))).body.subs[0];
  assert.equal(listed.online, false); assert.ok(listed.last_seen >= before && listed.last_seen <= Date.now());
});

test("old members schema and existing messages migrate without data loss", async () => {
  const setup = context(), db = setup.db;
  db.exec("CREATE TABLE members(name TEXT PRIMARY KEY,kind TEXT NOT NULL,token_hash TEXT UNIQUE NOT NULL,created INTEGER NOT NULL,user_id TEXT); CREATE TABLE msgs(id INTEGER PRIMARY KEY AUTOINCREMENT,from_ TEXT NOT NULL,to_ TEXT NOT NULL,kind TEXT NOT NULL,reply_to INTEGER,text TEXT NOT NULL,ts INTEGER NOT NULL,status TEXT NOT NULL,reason TEXT,hop INTEGER NOT NULL); CREATE TABLE inbox(msg_id INTEGER NOT NULL,agent TEXT NOT NULL,acked_ts INTEGER,PRIMARY KEY(msg_id,agent));");
  const token = "op_old", hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))].map(x => x.toString(16).padStart(2, "0")).join("");
  db.prepare("INSERT INTO members VALUES(?,?,?,?,?)").run("old", "agent", hash, 1, null);
  db.prepare("INSERT INTO msgs(from_,to_,kind,reply_to,text,ts,status,reason,hop) VALUES(?,?,?,?,?,?,?,?,?)").run("old", "old", "msg", null, "kept", 1, "ok", null, 0);
  const space = new Space(setup.ctx, {});
  assert.equal((await space.fetch(request("/space/test/who", { token }))).status, 200);
  const log = await value(await space.fetch(request("/space/test/log", { token })));
  assert.equal(log.body.messages[0].text, "kept"); assert.equal(log.body.members[0].parent, null);
});
