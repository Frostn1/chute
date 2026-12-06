import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { Space } from "../src/space.js";
import { signObject } from "../../lib/release.mjs";

registerHooks({ resolve(specifier, context, nextResolve) { if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class WorkerEntrypoint{}", shortCircuit: true }; return nextResolve(specifier, context); } });
const { app } = await import("../src/index.js");

const keys = () => { const pair = generateKeyPairSync("ed25519"); return { publicKey: pair.publicKey.export({ type: "spki", format: "pem" }), privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }) }; };
function context(db = new DatabaseSync(":memory:")) { const sockets = []; const sql = { exec(query, ...bindings) { const statement = db.prepare(query), rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }; } }; return { db, sockets, ctx: { storage: { sql, setAlarm: async () => {} }, getWebSockets: () => sockets, acceptWebSocket: ws => sockets.push(ws) } }; }
function r2() { const data = new Map(); return { data, async get(key) { if (!data.has(key)) return null; const bytes = typeof data.get(key) === "string" ? new TextEncoder().encode(data.get(key)) : new Uint8Array(data.get(key)); return { body: bytes, json: async () => JSON.parse(new TextDecoder().decode(bytes)), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }; }, async put(key, value) { data.set(key, typeof value === "string" ? value : new Uint8Array(value)); }, async head(key) { return data.has(key) ? {} : null; } }; }
function fixture(extra = {}) { const setup = context(), releases = extra.RELEASES === null ? undefined : r2(), space = new Space(setup.ctx, { RELEASES: releases, RELEASE_PUBKEY: extra.RELEASE_PUBKEY }); const env = { ADMIN_TOKEN: "admin", RELEASES: releases, RELEASE_PUBKEY: extra.RELEASE_PUBKEY, SPACE: { idFromName: x => x, get: () => space } }; return { ...setup, releases, space, env }; }
const call = (env, path, { method = "GET", admin = false, token, body, raw } = {}) => app.fetch(new Request(`https://x${path}`, { method, headers: { ...(admin ? { authorization: "Bearer admin" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) }), env);
const json = async response => ({ status: response.status, body: await response.json() });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const release = (privateKey, hash, version = "1.0.0") => signObject({ type: "release", version, channel: "stable", created: 1, min_launcher: 1, notes: "", entry: "pipe.mjs", bundle: { sha256: hash, size: 4 }, files: { "pipe.mjs": "0".repeat(64) } }, privateKey);
async function member(x) { return (await json(await call(x.env, "/admin/space/test/members", { method: "POST", admin: true, body: { name: "reader", kind: "agent" } }))).body.token; }

test("release administration requires auth and R2", async () => { let x = fixture(); assert.equal((await call(x.env, "/admin/releases", { method: "POST", body: {} })).status, 401); x = fixture({ RELEASES: null }); assert.equal((await call(x.env, "/admin/releases", { method: "POST", admin: true, body: {} })).status, 503); assert.equal((await call(x.env, "/admin/space/test/release", { method: "POST", admin: true, body: { channel: "stable", version: "1" } })).status, 503); });

test("blob upload checks hash and is idempotent; manifest requires blob and trusted signature", async () => {
  const trusted = keys(), other = keys(), x = fixture({ RELEASE_PUBKEY: trusted.publicKey }), bytes = new TextEncoder().encode("blob"), hash = sha(bytes);
  assert.equal((await call(x.env, `/admin/releases/blob/${"0".repeat(64)}`, { method: "PUT", admin: true, raw: bytes })).status, 400);
  let out = await json(await call(x.env, `/admin/releases/blob/${hash}`, { method: "PUT", admin: true, raw: bytes })); assert.deepEqual(out.body, { ok: true, existed: false }); out = await json(await call(x.env, `/admin/releases/blob/${hash}`, { method: "PUT", admin: true, raw: bytes })); assert.equal(out.body.existed, true);
  assert.equal((await call(x.env, "/admin/releases", { method: "POST", admin: true, body: { signed: release(trusted.privateKey, "1".repeat(64)) } })).status, 400);
  assert.equal((await call(x.env, "/admin/releases", { method: "POST", admin: true, body: { signed: release(other.privateKey, hash) } })).status, 400);
  assert.equal((await call(x.env, "/admin/releases", { method: "POST", admin: true, body: { signed: release(trusted.privateKey, hash) } })).status, 200);
});

test("release pointer is returned, broadcasts update, and gates blob downloads", async () => {
  const key = keys(), x = fixture(), bytes = new TextEncoder().encode("blob"), hash = sha(bytes), signed = release(key.privateKey, hash); await x.releases.put(`blobs/${hash}`, bytes); await x.releases.put("manifests/stable/1.0.0.json", JSON.stringify(signed)); const sent = []; x.sockets.push({ readyState: 1, send: value => sent.push(JSON.parse(value)), deserializeAttachment: () => ({ name: "reader" }) });
  assert.equal((await call(x.env, `/space/test/release/blob/${hash}`, { token: await member(x) })).status, 404);
  assert.equal((await call(x.env, "/admin/space/test/release", { method: "POST", admin: true, body: { channel: "stable", version: "1.0.0" } })).status, 200); assert.deepEqual(sent.at(-1), { type: "update", channel: "stable", version: "1.0.0" });
  const token = (await json(await call(x.env, "/admin/space/test/members", { method: "POST", admin: true, body: { name: "reader2", kind: "agent" } }))).body.token; const got = await json(await call(x.env, "/space/test/release?channel=stable", { token })); assert.deepEqual(got.body, { signed }); const blob = await call(x.env, `/space/test/release/blob/${hash}`, { token }); assert.equal(blob.status, 200); assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
});

test("signed notes enforce space and increasing versions and can be read", async () => {
  const key = keys(), x = fixture({ RELEASE_PUBKEY: key.publicKey }), sign = (space, version, text = "hello") => signObject({ type: "notes", space, version, created: 1, text }, key.privateKey);
  assert.equal((await call(x.env, "/admin/space/test/notes", { method: "POST", admin: true, body: { signed: sign("wrong", 1) } })).status, 400);
  const signed = sign("test", 2); assert.equal((await call(x.env, "/admin/space/test/notes", { method: "POST", admin: true, body: { signed } })).status, 200); assert.equal((await call(x.env, "/admin/space/test/notes", { method: "POST", admin: true, body: { signed: sign("test", 2, "again") } })).status, 409);
  const token = await member(x), got = await json(await call(x.env, "/space/test/notes", { token })); assert.deepEqual(got.body, { signed });
});

test("old presence schema gains client column", () => { const setup = context(); setup.db.exec("CREATE TABLE presence(name TEXT PRIMARY KEY,provider TEXT,account TEXT,status TEXT,last_seen INTEGER)"); new Space(setup.ctx, {}); assert.ok(setup.db.prepare("PRAGMA table_info(presence)").all().some(row => row.name === "client")); });
