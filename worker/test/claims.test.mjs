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
const value = async response => ({ status: response.status, body: await response.json() });
async function room() {
  const db = new DatabaseSync(":memory:"), space = new Space(context(db), {});
  const add = async name => (await value(await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name, kind: "agent" } })))).body.token;
  const [alice, bob, carol] = [await add("alice"), await add("bob"), await add("carol")];
  const claim = (token, files) => space.fetch(request("/space/test/claim", { method: "POST", token, body: { action: "claim", task: "work", files } })).then(value);
  const open = async () => (await value(await space.fetch(request("/space/test/claims", { token: alice })))).body.claims;
  return { db, space, alice, bob, carol, claim, open };
}

test("overlapping file claims are refused with the holder named", async () => {
  const { alice, bob, claim } = await room();
  assert.equal((await claim(alice, ["src/app.js"])).status, 200);
  for (const files of [["src"], ["./src/app.js"], ["src\\app.js"], ["src/"]]) {
    const refused = await claim(bob, files);
    assert.equal(refused.status, 409, JSON.stringify(files)); assert.match(refused.body.error, /^files already claimed by alice \(#\d+: work \[src\/app\.js\]\); you get a message when they are free$/);
  }
  assert.equal((await claim(bob, ["src/app.json", "src/other.js"])).status, 200);
  assert.equal((await claim(alice, ["src/app.js"])).status, 200);
});

test("claims expire after the TTL without holder activity; a message renews them", async () => {
  const { db, space, alice, bob, claim, open } = await room();
  const held = (await claim(alice, ["src/app.js"])).body.claim, age = () => db.prepare("UPDATE claims SET last_hb=last_hb-901000").run();
  age();
  await space.fetch(request("/space/test/msg", { method: "POST", token: alice, body: { to: "bob", text: "still on it" } }));
  assert.deepEqual((await open()).map(item => item.id), [held.id]);
  age();
  assert.deepEqual(await open(), []);
  assert.equal(db.prepare("SELECT status FROM claims WHERE id=?").get(held.id).status, "expired");
  assert.equal((await claim(bob, ["src/app.js"])).status, 200);
  assert.equal((await value(await space.fetch(request("/space/test/claim", { method: "POST", token: alice, body: { action: "heartbeat", id: held.id } })))).status, 404);
});

test("a changed note briefs agents whose open or recent claims cover the files, nobody else", async () => {
  const { space, alice, bob, carol, claim } = await room();
  await claim(alice, ["src/api.js"]);
  const done = (await claim(carol, ["lib"])).body.claim;
  await space.fetch(request("/space/test/claim", { method: "POST", token: carol, body: { action: "done", id: done.id } }));
  const changed = await value(await space.fetch(request("/space/test/claim", { method: "POST", token: bob, body: { action: "changed", files: ["src", "lib/util.js"], note: "renamed send() to post() in 3f9c2ab" } })));
  assert.deepEqual(changed.body.briefed, ["alice", "carol"]);
  const inbox = async token => (await value(await space.fetch(request("/space/test/inbox", { token })))).body.messages;
  assert.deepEqual((await inbox(alice)).map(item => [item.from, item.text]), [["bob", "changed [src, lib/util.js]: renamed send() to post() in 3f9c2ab (your claim #1: work)"]]);
  assert.equal((await inbox(carol)).length, 1);
  assert.equal((await value(await space.fetch(request("/space/test/claim", { method: "POST", token: alice, body: { action: "changed", files: ["docs"], note: "x" } })))).body.briefed.length, 0);
});

test("a final report or a socket gone past the grace period closes the holder's claims and tells the agent that was refused", async () => {
  const { db, space, alice, bob, carol, claim } = await room();
  const inbox = async token => (await value(await space.fetch(request("/space/test/inbox", { token })))).body.messages.map(item => [item.from, item.text]);
  const held = (await claim(alice, ["src/text.js"])).body.claim;
  assert.equal((await claim(bob, ["src/text.js"])).status, 409);
  await space.fetch(request("/space/test/msg", { method: "POST", token: alice, body: { to: "carol", kind: "answer", text: "slugify done" } }));
  assert.deepEqual(await inbox(bob), [["chute", `claim #${held.id} (alice: work) is done; claim its files now: src/text.js`]]);
  const next = (await claim(bob, ["src/text.js"])).body.claim;
  assert.equal((await claim(carol, ["src/text.js"])).status, 409);
  // bob's socket closed 31 s ago, after he claimed.
  db.prepare("UPDATE claims SET created=created-60000,last_hb=last_hb-60000 WHERE id=?").run(next.id); db.prepare("INSERT INTO presence(name,last_seen) VALUES('bob',?)").run(Date.now() - 31000);
  await space.alarm();
  assert.deepEqual((await inbox(carol)).at(-1), ["chute", `claim #${next.id} (bob: work) is released; claim its files now: src/text.js`]);
});

test("a touched file in another agent's claim tells the holder once; a free one joins the writer's auto claim", async () => {
  const { space, alice, bob, claim, open } = await room();
  const held = (await claim(alice, ["src"])).body.claim;
  const touch = (token, files) => space.fetch(request("/space/test/claim", { method: "POST", token, body: { action: "touched", files } })).then(value);
  const first = await touch(bob, ["src/app.js"]);
  assert.deepEqual([first.status, first.body.you, first.body.notified, first.body.held.map(item => item.file), first.body.claimed], [200, "bob", ["alice"], ["src/app.js"], []]);
  assert.deepEqual((await touch(bob, ["./src/app.js"])).body.notified, []);
  const inbox = async token => (await value(await space.fetch(request("/space/test/inbox", { token })))).body.messages;
  assert.deepEqual((await inbox(alice)).map(item => [item.from, item.urgent ?? false, item.text]), [["bob", false, `bob edited src/app.js, which is in your claim #${held.id} (work), without claiming it. Re-read the file before you write it again, and sort it out with bob.`]]);
  assert.deepEqual((await touch(bob, ["lib/a.js"])).body.claimed, ["lib/a.js"]);
  await touch(bob, ["lib\\b.js", "lib/a.js"]);
  assert.deepEqual((await open()).map(item => [item.agent, item.task, item.files]), [["alice", "work", ["src"]], ["bob", "edits outside a claim", ["lib/a.js", "lib/b.js"]]]);
  assert.deepEqual((await touch(alice, ["src/x.js"])).body, { you: "alice", held: [], notified: [], claimed: [] });
  assert.equal((await touch(bob, [])).status, 400);
});

test("a changed briefing is urgent when the sender may interrupt the holder, normal otherwise", async () => {
  const { space, alice, bob, claim } = await room();
  const human = (await value(await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name: "sean", kind: "human" } })))).body.token;
  await claim(alice, ["src/api.js"]);
  const changed = async (token, note) => (await value(await space.fetch(request("/space/test/claim", { method: "POST", token, body: { action: "changed", files: ["src"], note } })))).body;
  assert.deepEqual(await changed(human, "from a human"), { briefed: ["alice"], urgent: ["alice"], message: "briefed alice (urgent)" });
  assert.deepEqual(await changed(bob, "from a peer"), { briefed: ["alice"], urgent: [], message: "briefed alice (normal: you can't interrupt it)" });
  const inbox = (await value(await space.fetch(request("/space/test/inbox", { token: alice })))).body.messages;
  assert.deepEqual(inbox.map(item => [item.from, item.urgent]), [["sean", true], ["bob", false]]);
});
