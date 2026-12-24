import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Space } from "../src/space.js";

function context() {
  const db = new DatabaseSync(":memory:"), sockets = [];
  const sql = { exec(query, ...bindings) { const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }; } };
  return { db, sockets, ctx: { storage: { sql, setAlarm: async () => {} }, getWebSockets: () => sockets, acceptWebSocket: socket => sockets.push(socket) } };
}

const socket = attachment => ({ readyState: 1, deserializeAttachment: () => attachment, serializeAttachment() {}, send() {} });

test("presence prefers the newest live direct client over auxiliary metadata", () => {
  const { db, sockets, ctx } = context(), space = new Space(ctx, {}); space.setup();
  db.prepare("INSERT INTO members(name,kind,token_hash,created) VALUES(?,?,?,?)").run("agent", "agent", "hash", 1);
  db.prepare("INSERT INTO presence(name,provider,account,status,last_seen,client) VALUES(?,?,?,?,?,?)").run("agent", "hub", "local", "working", 2, "");
  sockets.push(
    socket({ name: "agent", provider: "direct", account: "old", client: "1.0.0", connected: 1 }),
    socket({ name: "agent", provider: "direct", account: "desktop", client: "1.1.0", connected: 3 }),
    socket({ name: "agent", provider: "hub", account: "local", client: "", connected: 4 })
  );
  assert.deepEqual(space.presence()[0], { name: "agent", kind: "agent", parent: null, provider: "direct", account: "desktop", status: "working", client: "1.1.0", last_seen: 2, online: true });
});

test("presence reports auxiliary metadata when no direct client is live", () => {
  const { db, sockets, ctx } = context(), space = new Space(ctx, {}); space.setup();
  db.prepare("INSERT INTO members(name,kind,token_hash,created) VALUES(?,?,?,?)").run("agent", "agent", "hash", 1);
  db.prepare("INSERT INTO presence(name,provider,account,status,last_seen,client) VALUES(?,?,?,?,?,?)").run("agent", "hub", "local", "", 2, "");
  sockets.push(socket({ name: "agent", provider: "hub", account: "local", client: "", connected: 2 }));
  assert.equal(space.presence()[0].provider, "hub");
  assert.equal(space.presence()[0].account, "local");
  assert.equal(space.presence()[0].client, "");
});

test("a WebSocket authenticates with the bearer subprotocol and gets chute back", async () => {
  const { db, ctx } = context(), space = new Space(ctx, {}); space.setup();
  const token = (await (await space.fetch(new Request("https://x/admin/space/test/members", { method: "POST", headers: { "x-pipe-admin": "1" }, body: JSON.stringify({ name: "agent", kind: "agent" }) }))).json()).token;
  const OriginalPair = globalThis.WebSocketPair, OriginalResponse = globalThis.Response, sent = [];
  globalThis.WebSocketPair = class { constructor() { this.client = {}; this.server = { readyState: 1, serializeAttachment(value) { this.attachment = value; }, deserializeAttachment() { return this.attachment; }, send(value) { sent.push(JSON.parse(value)); } }; } };
  globalThis.Response = class { constructor(body, init) { this.body = body; Object.assign(this, init); } };
  let response;
  try { response = await space.fetch(new Request("https://x/space/test/ws?provider=cli", { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `chute, chute.bearer.${token}` } })); }
  finally { globalThis.WebSocketPair = OriginalPair; globalThis.Response = OriginalResponse; }
  assert.equal(response.status, 101);
  assert.equal(response.headers["sec-websocket-protocol"], "chute");
  assert.deepEqual(sent[0].you, { name: "agent", kind: "agent" });
  assert.equal(db.prepare("SELECT provider FROM presence WHERE name='agent'").get().provider, "cli");
});

test("presence ignores hub identity probes", () => {
  const { db, ctx } = context(), space = new Space(ctx, {}); space.setup();
  db.prepare("INSERT INTO members(name,kind,token_hash,created) VALUES(?,?,?,?)").run("agent", "agent", "hash", 1);
  const OriginalPair = globalThis.WebSocketPair, OriginalResponse = globalThis.Response, sent = []; let broadcasts = 0;
  const server = { readyState: 1, serializeAttachment(value) { this.attachment = value; }, deserializeAttachment() { return this.attachment; }, send(value) { sent.push(JSON.parse(value)); } };
  globalThis.WebSocketPair = class { constructor() { this.client = {}; this.server = server; } };
  globalThis.Response = class { constructor(body, init) { this.body = body; Object.assign(this, init); } };
  space.broadcastPresence = () => broadcasts++;
  try { space.connect({ headers: new Headers({ Upgrade: "websocket" }) }, new URL("https://example.test/space/test?provider=hub-probe"), { name: "agent", kind: "agent" }); }
  finally { globalThis.WebSocketPair = OriginalPair; globalThis.Response = OriginalResponse; }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM presence").get().count, 0);
  assert.equal(broadcasts, 0);
  assert.equal(sent[0].type, "hello");
  assert.deepEqual(space.presence()[0], { name: "agent", kind: "agent", parent: null, provider: "", account: "", status: "", client: "", last_seen: null, online: false });
});
