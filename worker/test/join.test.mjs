import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Hub } from "../src/hub.js";
import { allowPage, joinPage } from "../src/join.js";
import { claudeInstallLink } from "../src/install.js";
import { joinCode } from "../src/tokens.js";

const ORIGIN = "https://chute.example", ADMIN = "adm_test";
function hub(extra = {}, db = new DatabaseSync(":memory:")) {
  const sql = { exec(query, ...bindings) {
    const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows };
  } };
  const env = { ADMIN_TOKEN: ADMIN, SESSION_SECRET: "s", SPACE: { idFromName: name => name, get: () => ({ fetch: async () => Response.json({ members: [] }) }) }, ...extra };
  const it = new Hub({ storage: { sql } }, env);
  // A browser: keeps the session cookie and sends the page's origin.
  const browser = () => {
    let sid = "";
    return async (method, path, body, headers = {}) => {
      const response = await it.fetch(new Request(ORIGIN + path, { method, redirect: "manual", headers: { origin: ORIGIN, ...(sid ? { cookie: `pipe_sid=${sid}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body && JSON.stringify(body) }));
      const set = response.headers.getSetCookie().find(item => item.startsWith("pipe_sid="));
      if (set) sid = set.split(";")[0].slice(9);
      return { status: response.status, to: response.headers.get("location"), cookies: response.headers.getSetCookie(), body: await response.json().catch(() => null) };
    };
  };
  const signIn = async name => {
    const page = browser(), session = await it.sessionResponse(await it.identify("github", name, { name, suggested: name.split(" ")[0] }), "/"), cookie = session.headers.get("set-cookie").split(";")[0];
    return (method, path, body) => page(method, path, body, { cookie });
  };
  return { it, sql, browser, signIn };
}
const link = async (sam, body = { name: "Nia", about: "Print orders" }) => { const made = await sam("POST", "/api/links", body); assert.equal(made.status, 200, JSON.stringify(made.body)); return { ...made.body, path: new URL(made.body.url).pathname }; };
const page = async (who, path) => (await who("GET", `/_page/join?code=${path.split("/").pop()}`)).body;

test("one link: a room is made, and a person without an account gets in and is sent to Claude with the room filled in", async () => {
  const { signIn, browser } = hub(), sam = await signIn("Sam Levi"), nia = browser(), made = await link(sam);
  assert.equal(made.project, "print-orders"); assert.match(made.url, /^https:\/\/chute\.example\/join\/[2-9a-hjkmnp-z]{10}$/);
  assert.deepEqual(await page(nia, made.path), { state: "open", project: "print-orders", about: "Print orders", guest: "Nia", from: "Sam" });
  const joined = await nia("POST", `${made.path}/connect`);
  assert.equal(joined.status, 303);
  const claude = new URL(joined.to);
  assert.equal(claude.origin + claude.pathname, "https://claude.ai/customize/connectors");
  assert.equal(claude.searchParams.get("connectorUrl"), `${ORIGIN}/mcp/print-orders`); assert.equal(claude.searchParams.get("connectorName"), "Chute Print orders");
  assert.ok(!joined.to.includes(made.path.split("/").pop()), "the code does not go to Claude");
  assert.ok(joined.cookies.some(item => item.startsWith("chute_room=print-orders; Path=/authorize;")));
  assert.deepEqual((await nia("GET", "/api/me")).body.projects, [{ name: "print-orders", role: "member" }]);
  assert.equal((await nia("GET", "/api/me")).body.user.handle, "nia");
});

test("until the agent connects the same link lets that guest back in from another browser; then it is dead for everyone else", async () => {
  const { it, signIn, browser } = hub(), sam = await signIn("Sam Levi"), first = browser(), second = browser(), stranger = browser(), made = await link(sam);
  await first("POST", `${made.path}/connect`); await second("POST", `${made.path}/connect`);
  const id = (await first("GET", "/api/me")).body.user.id;
  assert.equal((await second("GET", "/api/me")).body.user.id, id);
  it.markConnected("print-orders", id);
  assert.equal((await first("GET", `${made.path}/status`)).body.state, "connected");
  assert.equal((await stranger("GET", `${made.path}/status`)).body.state, "gone");
  assert.equal((await stranger("POST", `${made.path}/connect`)).to, made.path);
  assert.equal((await stranger("GET", "/api/me")).status, 401);
});

test("a link never opens a real account, or a guest who is also in another room", async () => {
  const { signIn, browser } = hub(), sam = await signIn("Sam Levi"), nia = await signIn("Nia Cohen"), made = await link(sam);
  await nia("POST", `${made.path}/connect`);
  assert.equal((await nia("GET", "/api/me")).body.projects.length, 1);
  assert.equal((await browser()("GET", `${made.path}/status`)).body.state, "gone");
  const guest = browser(), one = await link(sam, { name: "Ben", about: "One" }), two = await link(sam, { name: "Ben", about: "Two" });
  await guest("POST", `${one.path}/connect`); await guest("POST", `${two.path}/connect`);
  assert.deepEqual((await guest("GET", "/api/me")).body.projects.map(item => item.name), ["one", "two"]);
  for (const path of [one.path, two.path]) assert.equal((await browser()("GET", `${path}/status`)).body.state, "gone");
});

test("the person who made the link does not use it up by opening it", async () => {
  const { signIn, browser } = hub(), sam = await signIn("Sam Levi"), made = await link(sam);
  assert.equal((await page(sam, made.path)).state, "host");
  assert.equal((await sam("POST", `${made.path}/connect`)).to, "/p/print-orders/connect");
  assert.equal((await page(browser(), made.path)).state, "open");
  assert.match((await sam("POST", "/p/print-orders/connect")).to, /^https:\/\/claude\.ai\/customize\/connectors\?/);
});

test("removing the guest kills the link too", async () => {
  const { signIn, browser } = hub(), sam = await signIn("Sam Levi"), nia = browser(), made = await link(sam);
  await nia("POST", `${made.path}/connect`);
  assert.equal((await sam("DELETE", "/api/projects/print-orders/members/nia")).status, 200);
  assert.equal((await nia("GET", `${made.path}/status`)).body.state, "gone");
  await nia("POST", `${made.path}/connect`);
  assert.deepEqual((await nia("GET", "/api/me")).body.projects, []);
});

test("a guest cannot make rooms or links, and only an owner can invite to a room", async () => {
  const { signIn, browser } = hub(), sam = await signIn("Sam Levi"), max = await signIn("Max Bar"), nia = browser(), made = await link(sam);
  await nia("POST", `${made.path}/connect`);
  assert.equal((await nia("POST", "/api/projects", { name: "mine" })).status, 403);
  assert.equal((await nia("POST", "/api/links", { name: "Ben", about: "Mine" })).status, 403);
  assert.equal((await nia("POST", "/api/links", { name: "Ben", project: "print-orders" })).status, 403);
  assert.equal((await max("POST", "/api/links", { name: "Ben", project: "print-orders" })).status, 401);
  assert.equal((await browser()("POST", "/api/links", { name: "Ben", about: "x" })).status, 401);
  assert.equal((await sam("POST", "/api/links", { name: " ", about: "x" })).status, 400);
  assert.equal((await link(sam)).project, "print-orders-2");
});

test("two people press at the same moment: one gets in, never both", async () => {
  const { it, sql, signIn, browser } = hub(), sam = await signIn("Sam Levi"), ben = await signIn("Ben Oz"), nia = browser(), made = await link(sam);
  // Ben's press lands while the guest account for the other browser is still being made.
  const identify = it.identify.bind(it);
  it.identify = async (...args) => { const user = await identify(...args); if (args[0] === "guest") await ben("POST", `${made.path}/connect`); return user; };
  assert.equal((await nia("POST", `${made.path}/connect`)).to, made.path, "the slower one is told the link is used");
  const members = sql.exec("SELECT u.handle FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.project=? AND m.role='member'", made.project).toArray();
  assert.deepEqual(members.map(item => item.handle), ["ben"]);
  assert.equal((await nia("GET", "/api/me")).status, 401);
});

test("another site cannot sign a browser in with a link", async () => {
  const { signIn, browser } = hub(), made = await link(await signIn("Sam Levi"));
  for (const origin of ["https://evil.example", "null", ""]) assert.equal((await browser()("POST", `${made.path}/connect`, null, { origin })).status, 403);
});

test("an old link is dead, and guessing codes is slowed down per address", async () => {
  const { sql, signIn, browser } = hub(), made = await link(await signIn("Sam Levi")), who = browser();
  sql.exec("UPDATE invites SET expires=?", Date.now() - 1);
  assert.equal((await who("GET", `${made.path}/status`)).body.state, "gone");
  const ip = { "cf-connecting-ip": "192.0.2.1" };
  for (let i = 0; i < 20; i++) assert.equal((await who("GET", `/join/${joinCode()}/status`, null, ip)).body.state, "gone");
  assert.equal((await who("GET", `/join/${joinCode()}/status`, null, ip)).status, 429);
  assert.equal((await who("GET", `/join/${joinCode()}/status`, null, { "cf-connecting-ip": "192.0.2.2" })).status, 200);
});

test("the admin can make a link in an owner's name, on the short address", async () => {
  const { signIn, browser } = hub({ SHORT_URL: "https://short.example/" }), sam = await signIn("Sam Levi"), admin = { authorization: `Bearer ${ADMIN}` };
  await sam("POST", "/api/projects", { name: "team" });
  const made = await browser()("POST", "/admin/projects/team/links", { name: "Nia", about: "Team work", from: "sam" }, admin);
  assert.match(made.body.url, /^https:\/\/short\.example\/join\/[a-z0-9]{10}$/);
  assert.equal((await page(browser(), made.body.url)).from, "Sam");
  assert.equal((await browser()("POST", "/admin/projects/team/links", { name: "Nia", from: "max" }, admin)).status, 400);
  assert.equal((await browser()("POST", "/admin/projects/team/links", { name: "Nia", from: "sam" })).status, 401);
});

test("a hub from before join links gets the new columns, and its invites do not work as join links", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE projects(name TEXT PRIMARY KEY, created INTEGER, created_by TEXT, test_signin INTEGER DEFAULT 0, bridge TEXT, share_hash TEXT)");
  db.exec("CREATE TABLE invites(hash TEXT PRIMARY KEY, project TEXT, role TEXT, created_by TEXT, created INTEGER, expires INTEGER, max_uses INTEGER, uses INTEGER, revoked INTEGER, label TEXT)");
  const { signIn, browser } = hub({}, db), sam = await signIn("Sam Levi");
  await sam("POST", "/api/projects", { name: "team" });
  const code = (await sam("POST", "/api/projects/team/invites", {})).body.url.split("/i/")[1];
  assert.equal((await browser()("GET", `/join/${code}/status`)).body.state, "gone");
  assert.equal((await browser()("GET", `/_page/invite?code=${code}`)).body.invite.project, "team");
  assert.equal((await link(sam, { name: "Nia", project: "team" })).project, "team");
});

test("names typed by people are escaped on the pages", () => {
  const bad = `"><script>alert(1)</script>`, html = joinPage({ state: "open", project: "team", about: bad, guest: bad, from: bad }, "abc", ORIGIN) + joinPage({ state: "host", project: "team", about: bad, guest: bad, from: bad }, "abc", ORIGIN)
    + allowPage({ clientName: bad, clientHost: bad, projects: [{ name: "team", title: bad, owner: bad }], project: "team", agent: "nia-claude", oauthRequest: "x", me: bad });
  assert.ok(!html.includes("<script>alert"));
  assert.match(claudeInstallLink(`${ORIGIN}/`, "team", "A & B"), /connectorName=Chute%20A%20%26%20B&connectorUrl=https%3A%2F%2Fchute\.example%2Fmcp%2Fteam$/);
});
