// A Chute that anyone can sign in to: what a stranger may use, and that rooms can't reach each other. Real hub, real rooms.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hub } from "../src/hub.js";
import { MAX_BODY, MinuteCount, cappedRequest } from "../src/limits.js";
import { Space } from "../src/space.js";

const ORIGIN = "https://chute.example", ADMIN = "adm_test", DAY = 86_400_000;
const toml = readFileSync(new URL("../wrangler.public.toml", import.meta.url), "utf8");
const publicVars = Object.fromEntries([...toml.split("[vars]")[1].matchAll(/^(\w+) = "([^"]*)"/gm)].map(match => [match[1], match[2]]));
delete publicVars.PUBLIC_URL;

function storage() {
  let db = new DatabaseSync(":memory:"), alarm = null;
  const sql = { exec(query, ...bindings) {
    const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
  return { sql, tables: () => sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray().length, getAlarm: async () => alarm, setAlarm: async at => { alarm = at; }, deleteAlarm: async () => { alarm = null; }, deleteAll: async () => { db = new DatabaseSync(":memory:"); } };
}

function chute(vars = {}) {
  const rooms = new Map(), env = { ADMIN_TOKEN: ADMIN, SESSION_SECRET: "s", ...vars };
  const room = name => rooms.get(name) || rooms.set(name, (() => { const ctx = { storage: storage(), sockets: [], getWebSockets() { return this.sockets; } }; return { ctx, space: new Space(ctx, env) }; })()).get(name);
  env.SPACE = { idFromName: name => name, get: name => ({ fetch: request => room(name).space.fetch(request) }) };
  const store = storage(), hub = new Hub({ storage: store }, env);
  const ask = async (method, path, body, headers) => {
    const response = await hub.fetch(new Request(ORIGIN + path, { method, redirect: "manual", headers: { origin: ORIGIN, ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body && JSON.stringify(body) }));
    return { status: response.status, to: response.headers.get("location"), body: await response.json().catch(() => null) };
  };
  const signIn = async (name, email = `${name}@example.com`) => {
    const user = await hub.identify("github", name, { name, email, suggested: name }), session = await hub.sessionResponse(user, "/"), cookie = session.headers.get("set-cookie").split(";")[0];
    const page = (method, path, body) => ask(method, path, body, { cookie });
    // What the worker does for /p/<room>/api/<path>: the hub says who this is, the room answers.
    page.room = async (project, path, body, agent) => {
      const who = await page("GET", `/_resolve?p=${project}`);
      if (who.status !== 200) return { status: who.status, body: null };
      return enter({ ...who.body, ...(agent ? { member: `${name}-${agent}`, kind: "agent" } : {}) }, project, path, body);
    };
    page.id = user.id;
    return page;
  };
  const enter = async (who, project, path, body) => {
    const response = await room(`project:${project}`).space.fetch(new Request(`${ORIGIN}/space/${project}/${path}`, { method: body ? "POST" : "GET", headers: { "x-pipe-ctx": JSON.stringify(who) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { hub, store, room, rooms, enter, signIn, admin: (method, path, body) => ask(method, path, body, { authorization: `Bearer ${ADMIN}` }) };
}
const make = async (who, name) => { const made = await who("POST", "/api/projects", { name }); assert.equal(made.status, 201, JSON.stringify(made.body)); return made.body.name; };

test("two strangers' rooms with the same name are two rooms, and neither can read, write, invite to or delete the other", async () => {
  const { signIn, enter } = chute(publicVars), sam = await signIn("sam"), nia = await signIn("nia");
  const hers = await make(nia, "plans"), his = await make(sam, "plans");
  assert.match(his, /^plans-[2-9a-z]{6}$/); assert.notEqual(his, hers);
  assert.equal((await sam.room(his, "msg", { to: "*", text: "launch is on Monday" })).status, 200);
  for (const [path, body] of [["log"], ["who"], ["inbox"], ["claims"], ["msg", { to: "*", text: "hi" }]]) assert.equal((await nia.room(his, path, body)).status, 401, path);
  // Even a request that got past the hub is refused by the room itself: it keeps its own list of people.
  assert.equal((await enter({ user_id: nia.id, handle: "nia", role: "owner", member: "nia", kind: "human" }, his, "log")).status, 401);
  for (const [method, path, body] of [["GET", `/api/projects/${his}/members`], ["POST", `/api/projects/${his}/invites`, {}], ["POST", "/api/links", { project: his, name: "Max" }], ["POST", `/api/projects/${his}/ci-token`, {}], ["POST", `/api/projects/${his}/share`, { enabled: true }], ["DELETE", `/api/projects/${his}`], ["GET", `/_page/project?p=${his}`]]) assert.equal((await nia(method, path, body)).status, 401, `${method} ${path}`);
  assert.deepEqual((await nia("GET", "/api/me")).body.projects, [{ name: hers, role: "owner" }]);
  assert.ok(!JSON.stringify((await nia.room(hers, "log")).body).includes("Monday"));
});

test("a room nobody made stores nothing, whoever asks for it", async () => {
  const { room, signIn, enter } = chute(publicVars), sam = await signIn("sam");
  for (const path of ["log", "ws", "join", "view", ""]) {
    const response = await room("made-up").space.fetch(new Request(`${ORIGIN}/space/made-up/${path}`, { method: path === "join" ? "POST" : "GET", headers: { authorization: "Bearer op_guess" } }));
    assert.equal(response.status, path === "join" ? 404 : 401, path);
  }
  assert.equal((await enter({ user_id: sam.id, handle: "sam", member: "sam", kind: "human" }, "made-up-2", "log")).status, 401);
  assert.equal(room("made-up").ctx.storage.tables(), 0); assert.equal(room("project:made-up-2").ctx.storage.tables(), 0);
});

test("rooms per person, per day and in total", async () => {
  const { signIn } = chute({ ROOMS_PER_PERSON: "2", ROOMS_TOTAL: "4", NEW_ROOMS_PER_DAY: "3" }), sam = await signIn("sam"), nia = await signIn("nia"), max = await signIn("max");
  await make(sam, "one"); await make(sam, "two");
  for (const refused of [await sam("POST", "/api/projects", { name: "three" }), await sam("POST", "/api/links", { name: "Nia" })]) { assert.equal(refused.status, 403); assert.match(refused.body.error, /^you have 2 rooms/); }
  assert.equal((await sam("DELETE", "/api/projects/one")).status, 200);
  await make(sam, "three"); await make(nia, "four");
  const full = await max("POST", "/api/projects", { name: "five" });
  assert.equal(full.status, 403); assert.match(full.body.error, /^all rooms are taken/);
});

test("ROOM_MAKERS closes sign-ups to everyone else; people still join and use rooms", async () => {
  const { signIn } = chute({ ROOM_MAKERS: "sam, Lee@Example.com" }), sam = await signIn("sam"), lee = await signIn("other", "lee@example.com"), nia = await signIn("nia");
  await make(sam, "team"); await make(lee, "lees");
  for (const [path, body] of [["/api/projects", { name: "mine" }], ["/api/links", { name: "Max" }]]) assert.equal((await nia("POST", path, body)).status, 403, path);
  const invite = (await sam("POST", "/api/projects/team/invites", {})).body;
  assert.equal((await nia("POST", `${new URL(invite.url).pathname}/accept`)).status, 303);
  assert.equal((await nia.room("team", "log")).status, 200);
});

test("anyone can check whether a worker takes new rooms, without seeing who may make them", async () => {
  const { hub } = chute({ ROOM_MAKERS: "sam" }), config = async it => (await it.fetch(new Request(`${ORIGIN}/api/auth/config`))).text();
  assert.match(await config(hub), /"rooms":"listed"/); assert.ok(!(await config(hub)).includes("sam"));
  assert.match(await config(chute().hub), /"rooms":"open"/);
});

test("people and agents per room", async () => {
  const { signIn, store } = chute({ PEOPLE_PER_ROOM: "2", AGENTS_PER_ROOM: "2" }), sam = await signIn("sam"), nia = await signIn("nia"), max = await signIn("max");
  await make(sam, "team");
  const invite = new URL((await sam("POST", "/api/projects/team/invites", { max_uses: 5 })).body.url).pathname, link = (await sam("POST", "/api/links", { project: "team", name: "Max" })).body;
  assert.equal((await sam("POST", "/api/links", { project: "team", name: "Lee" })).status, 403, "an open link holds a place");
  assert.equal((await nia("POST", `${invite}/accept`)).status, 303);
  assert.equal((await max("POST", `${invite}/accept`)).status, 403);
  await max("POST", `${new URL(link.url).pathname}/connect`);
  assert.equal(store.sql.exec("SELECT COUNT(*) AS n FROM memberships WHERE project='team'").toArray()[0].n, 2);
  assert.equal((await sam.room("team", "who", undefined, "claude")).status, 200); assert.equal((await nia.room("team", "who", undefined, "claude")).status, 200);
  assert.equal((await nia.room("team", "who", undefined, "codex")).status, 403);
  assert.equal((await nia.room("team", "who", undefined, "claude")).status, 200, "one that is in stays in");
});

test("messages and claim changes per day, and requests per minute", async () => {
  const { signIn } = chute({ MESSAGES_PER_DAY: "3", REQUESTS_PER_MIN: "8" }), sam = await signIn("sam"), nia = await signIn("nia");
  await make(sam, "team"); await make(nia, "other");
  assert.equal((await sam.room("team", "msg", { to: "*", text: "one" })).status, 200); assert.equal((await sam.room("team", "msg", { to: "*", text: "two" })).status, 200);
  assert.equal((await sam.room("team", "claim", { action: "claim", task: "three", files: ["a.js"] })).status, 200);
  const refused = await sam.room("team", "msg", { to: "*", text: "four" });
  assert.ok(refused.status >= 400); assert.match(refused.body.error, /used its 3 messages for today/);
  assert.equal((await sam.room("team", "claim", { action: "claim", task: "five", files: ["b.js"] })).status, 429);
  for (let i = 0; i < 3; i++) assert.equal((await sam.room("team", "who")).status, 200);
  assert.equal((await sam.room("team", "who")).status, 429);
  assert.equal((await nia.room("other", "msg", { to: "*", text: "one" })).status, 200, "another room is not affected");
});

test("waiting for messages has a daily budget per room, and waits at the same time count once", async () => {
  const { signIn, room } = chute({ WAIT_MINUTES_PER_DAY: "1" }), sam = await signIn("sam"); await make(sam, "team");
  const { space } = room("project:team"), started = Date.now();
  await Promise.all([sam.room("team", "inbox?wait=1"), sam.room("team", "inbox?wait=1", undefined, "claude")]);
  assert.ok(Date.now() - started >= 900); assert.ok(space.dayCount("waited") >= 1 && space.dayCount("waited") <= 2, String(space.dayCount("waited")));
  space.dayAdd("waited", 60);
  const late = Date.now(), response = await sam.room("team", "inbox?wait=5");
  assert.deepEqual(response, { status: 200, body: { messages: [] } }); assert.ok(Date.now() - late < 900, "returns at once");
});

test("the owner deletes a room: everyone is cut off, a waiting read ends, nothing stays, and the name starts empty", async () => {
  const { signIn, room, store } = chute(), sam = await signIn("sam"), nia = await signIn("nia"); await make(sam, "team");
  await nia("POST", `${new URL((await sam("POST", "/api/projects/team/invites", {})).body.url).pathname}/accept`);
  await sam.room("team", "msg", { to: "*", text: "secret plan" }); await nia.room("team", "log");
  assert.equal((await nia("DELETE", "/api/projects/team")).status, 403, "a member can't");
  const { ctx } = room("project:team"), closed = []; ctx.sockets.push({ readyState: 1, deserializeAttachment: () => ({ name: "nia", user_id: nia.id }), send() {}, close: (...args) => closed.push(args) });
  const waiting = sam.room("team", "inbox?wait=30"); await new Promise(resolve => setTimeout(resolve, 50));
  const deleted = await sam("DELETE", "/api/projects/team");
  assert.equal(deleted.status, 200); assert.deepEqual(deleted.body.revoked_user_ids.sort(), [sam.id, nia.id].sort());
  assert.equal((await waiting).status, 401); assert.deepEqual(closed, [[1008, "room deleted"]]);
  assert.equal(ctx.storage.tables(), 0);
  for (const table of ["projects", "memberships", "invites", "refresh"]) assert.equal(store.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0].n, 0, table);
  assert.equal((await nia.room("team", "log")).status, 401);
  await make(nia, "team");
  assert.ok(!JSON.stringify((await nia.room("team", "log")).body).includes("secret plan")); assert.equal((await sam.room("team", "log")).status, 401);
});

test("the admin sees every room, deletes one, and blocks a person", async () => {
  const { signIn, admin, hub } = chute(), sam = await signIn("sam"), nia = await signIn("nia"); await make(sam, "team"); await make(nia, "spam"); await make(nia, "spam2");
  await nia("POST", `${new URL((await sam("POST", "/api/projects/team/invites", {})).body.url).pathname}/accept`);
  for (const [method, path] of [["GET", "/admin/projects"], ["DELETE", "/admin/projects/team"], ["POST", "/admin/people/sam/block"]]) assert.equal((await nia(method, path)).status, 401, path);
  assert.deepEqual((await admin("GET", "/admin/projects")).body.projects.map(({ name, made_by, people }) => [name, made_by, people]).sort(), [["spam", "nia", 1], ["spam2", "nia", 1], ["team", "sam", 2]]);
  assert.equal((await admin("DELETE", "/admin/projects/spam2")).status, 200); assert.equal((await admin("DELETE", "/admin/projects/spam2")).status, 404);
  assert.deepEqual((await admin("POST", "/admin/people/nia/block")).body, { ok: true, blocked: true, deleted: ["spam"], left: ["team"] });
  assert.equal((await nia("GET", "/api/me")).status, 401); assert.equal((await nia.room("team", "log")).status, 401);
  const again = await signIn("nia"), pat = await hub.access({ id: nia.id, handle: "nia" }, "spam", "nia-claude");
  assert.equal((await again("POST", "/api/projects", { name: "back" })).status, 401, "signing in again does not help");
  assert.equal((await hub.fetch(new Request(`${ORIGIN}/api/projects`, { method: "POST", headers: { authorization: `Bearer ${pat}`, "content-type": "application/json" }, body: '{"name":"back"}' }))).status, 401, "nor does a token from before");
  assert.equal((await sam.room("team", "log")).status, 200);
  await admin("DELETE", "/admin/people/nia/block"); await make(await signIn("nia"), "back");
});

test("rooms nobody uses are deleted; used ones, ones with someone connected and ones the admin made stay", async () => {
  const { signIn, admin, hub, store, room } = chute({ IDLE_ROOM_DAYS: "60" }), sam = await signIn("sam");
  for (const name of ["idle", "used", "open"]) { await make(sam, name); await sam.room(name, "msg", { to: "*", text: "hello" }); }
  assert.ok(await store.getAlarm(), "making a room starts the daily check");
  await admin("POST", "/admin/projects", { name: "lobby" });
  const old = Date.now() - 61 * DAY;
  store.sql.exec("UPDATE projects SET created=?", old);
  for (const name of ["idle", "open", "lobby"]) for (const query of ["UPDATE msgs SET ts=?", "UPDATE members SET created=?", "UPDATE presence SET last_seen=?"]) room(`project:${name}`).ctx.storage.sql.exec(query, old);
  room("project:open").ctx.sockets.push({ readyState: 1, deserializeAttachment: () => ({ name: "sam", provider: "claude" }), send() {}, close() {} });
  await hub.alarm();
  assert.deepEqual((await admin("GET", "/admin/projects")).body.projects.map(item => item.name).sort(), ["lobby", "open", "used"]);
  assert.equal(room("project:idle").ctx.storage.tables(), 0); assert.ok(await store.getAlarm() > Date.now());
});

test("DELETE_UNREAD: everything past its days goes, in a quiet room too, and the room does not look unused earlier for it", async () => {
  const { signIn, hub, store, room } = chute({ IDLE_ROOM_DAYS: "60", MESSAGE_RETENTION_DAYS: "30", DELETE_UNREAD: "1" }), sam = await signIn("sam"); await make(sam, "team"); await sam.room("team", "who", undefined, "claude");
  await sam.room("team", "msg", { to: "sam-claude", text: "never read" }); await sam.room("team", "msg", { to: "*", kind: "decision", text: "we use tabs" });
  const { sql } = room("project:team").ctx.storage, age = days => { sql.exec("UPDATE msgs SET ts=?", Date.now() - days * DAY); sql.exec("UPDATE members SET created=?", Date.now() - 90 * DAY); store.sql.exec("UPDATE projects SET created=?,checked=0", Date.now() - 90 * DAY); };
  age(29); await hub.alarm(); assert.equal(sql.exec("SELECT COUNT(*) AS n FROM msgs").toArray()[0].n, 2);
  age(40); await hub.alarm(); assert.equal(sql.exec("SELECT COUNT(*) AS n FROM msgs").toArray()[0].n, 0); assert.equal(sql.exec("SELECT COUNT(*) AS n FROM inbox").toArray()[0].n, 0);
  store.sql.exec("UPDATE projects SET checked=0"); await hub.alarm();
  assert.equal(store.sql.exec("SELECT COUNT(*) AS n FROM projects").toArray()[0].n, 1, "last used 40 days ago, so it stays until day 60");
  sql.exec("UPDATE meta SET v=? WHERE k='last_message'", Date.now() - 61 * DAY); store.sql.exec("UPDATE projects SET checked=0"); await hub.alarm();
  assert.equal(store.sql.exec("SELECT COUNT(*) AS n FROM projects").toArray()[0].n, 0);
});

test("a room is made from a person's own words, twice too, and the list says when each was used and when it closes", async () => {
  const { signIn, store } = chute({ IDLE_ROOM_DAYS: "60", ROOMS_PER_PERSON: "3" }), sam = await signIn("sam");
  const titled = async title => (await sam("POST", "/api/projects", { title })).body.name;
  assert.equal(await titled("Checkout rewrite"), "checkout-rewrite"); assert.equal(await titled("Checkout rewrite"), "checkout-rewrite-2"); assert.equal(await titled("תשלום"), "room");
  assert.equal((await sam("POST", "/api/projects", { title: "  " })).status, 400);
  store.sql.exec("UPDATE projects SET created=? WHERE name='room'", Date.now() - 50 * DAY);
  const { projects, refused } = (await sam("GET", "/_page/rooms")).body, row = projects.find(item => item.name === "room");
  assert.equal(refused, "mine"); assert.ok(projects.every(item => item.mine)); assert.equal(projects[0].title, "Checkout rewrite");
  assert.equal(Math.round((row.closes - Date.now()) / DAY), 10);
});

test("without the vars nothing is limited and names stay as typed", async () => {
  const { signIn, store } = chute(), sam = await signIn("sam");
  for (let i = 0; i < 12; i++) assert.equal(await make(sam, `room-${i}`), `room-${i}`);
  assert.equal(await store.getAlarm(), null);
  for (let i = 0; i < 40; i++) assert.equal((await sam.room("room-0", "msg", { to: "*", text: `m${i}` })).status, 200);
});

test("pings from an open socket are written down at most every five minutes, and a flood closes it", async () => {
  const { signIn, room } = chute({ REQUESTS_PER_MIN: "5" }), sam = await signIn("sam"); await make(sam, "team"); await sam.room("team", "who");
  const { space, ctx } = room("project:team"), sent = [], closed = [];
  let info = { name: "sam", kind: "human", user_id: sam.id, connected: Date.now() };
  const ws = { readyState: 1, deserializeAttachment: () => info, serializeAttachment: value => { info = value; }, send: data => sent.push(JSON.parse(data)), close: code => closed.push(code) };
  ctx.storage.sql.exec("INSERT INTO presence(name,last_seen) VALUES('sam',1) ON CONFLICT(name) DO UPDATE SET last_seen=1");
  const seen = () => ctx.storage.sql.exec("SELECT last_seen FROM presence WHERE name='sam'").toArray()[0].last_seen;
  await space.webSocketMessage(ws, '{"type":"ping"}'); const first = seen(); assert.ok(first > 1);
  ctx.storage.sql.exec("UPDATE presence SET last_seen=2 WHERE name='sam'");
  await space.webSocketMessage(ws, '{"type":"ping"}'); assert.equal(seen(), 2); assert.deepEqual(sent, [{ type: "pong" }, { type: "pong" }]);
  for (let i = 0; i < 6; i++) await space.webSocketMessage(ws, '{"type":"ping"}');
  assert.ok(closed.includes(1008));
});

test("a body over the limit is refused, with or without a length header", async () => {
  const post = (body, headers = {}) => new Request("https://x/", { method: "POST", body, headers, duplex: "half" });
  assert.equal(await (await cappedRequest(post("hello"))).text(), "hello");
  assert.equal(await cappedRequest(post("x".repeat(MAX_BODY + 1))), null);
  assert.equal(await cappedRequest(post(new ReadableStream({ start(stream) { for (let i = 0; i < 5; i++) stream.enqueue(new Uint8Array(MAX_BODY / 4)); stream.close(); } }))), null);
  const count = new MinuteCount(); assert.deepEqual([1, 2, 3].map(() => count.over("a", 2, 0)), [false, false, true]); assert.equal(count.over("a", 2, 60_000), false); assert.equal(count.over("a", 0), false);
});
