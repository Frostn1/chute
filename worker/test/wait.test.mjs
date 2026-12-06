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

test("inbox ?wait= holds an empty read until a message arrives for the reader", async () => {
  const space = new Space(context(new DatabaseSync(":memory:")), {});
  const add = async name => (await (await space.fetch(request("/admin/space/test/members", { method: "POST", admin: true, body: { name, kind: "agent" } }))).json()).token;
  const [alice, bob] = [await add("alice"), await add("bob")];
  const started = Date.now(), held = space.fetch(request("/space/test/inbox?wait=30", { token: bob })).then(response => response.json());
  await new Promise(resolve => setTimeout(resolve, 100));
  await space.fetch(request("/space/test/msg", { method: "POST", token: alice, body: { to: "bob", text: "ping" } }));
  const { messages } = await held;
  assert.deepEqual(messages.map(item => item.text), ["ping"]);
  assert.ok(Date.now() - started < 5000);
});
