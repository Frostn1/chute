import test, { after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseApp, defaultState, healthCheck, main, verifyDir } from "../launcher/launcher.mjs";
import { packBundle, sha256, signObject } from "../lib/release.mjs";

const root = mkdtempSync(join(tmpdir(), "pipe-launcher-test-"));
after(() => { process.exitCode = 0; rmSync(root, { recursive: true, force: true }); });
const keyPair = () => { const pair = generateKeyPairSync("ed25519"); return { publicKey: pair.publicKey.export({ type: "spki", format: "pem" }), privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }) }; };
const trusted = keyPair();
const manifest = (dir, version) => { const packed = packBundle(dir, { exclude: ["release.json", ".verified"] }); return { type: "release", version, channel: "stable", created: Date.now(), min_launcher: 1, notes: "", entry: "pipe.mjs", bundle: { sha256: sha256(packed.buffer), size: packed.buffer.length }, files: packed.files }; };
function app(parent, version, mode = "good", key = trusted, marker = true) {
  const dir = join(parent, version); mkdirSync(dir, { recursive: true });
  const source = mode === "hang" ? "if(process.argv[2]==='selftest')setInterval(()=>{},1000);" : mode === "child-pending" ? "import{mkdirSync,readFileSync,writeFileSync}from'node:fs';import{join}from'node:path';const d=join(process.env.HIVEWIRE_HOME,'versions'),f=join(d,'state.json');mkdirSync(d,{recursive:true});const s=JSON.parse(readFileSync(f,'utf8'));s.pending='9.9.9';writeFileSync(f,JSON.stringify(s));" : `if(process.argv[2]==='selftest'){${mode === "good" ? "console.log('SELFTEST OK '+process.env.HIVEWIRE_APP_VERSION);process.exit(0)" : "process.exit(1)"}}else process.exit(${mode === "broken" ? 1 : 0});`;
  writeFileSync(join(dir, "pipe.mjs"), source); writeFileSync(join(dir, "release.json"), JSON.stringify(signObject(manifest(dir, version), key.privateKey))); if (marker) writeFileSync(join(dir, ".verified"), ""); return dir;
}
const fixture = name => { const base = join(root, name), versionsDir = join(base, "versions"); mkdirSync(versionsDir, { recursive: true }); const bundled = app(base, "bundled", "good"); return { base, versionsDir, bundled }; };
const stateFor = values => Object.assign(defaultState("stable"), values);

test("verifyDir validates signatures, entry hashes, and marker", () => {
  const x = fixture("verify"), good = app(x.versionsDir, "1.0.0"); assert.equal(verifyDir(good, { publicKey: trusted.publicKey, version: "1.0.0" }).manifest.version, "1.0.0");
  const wrong = app(x.versionsDir, "2.0.0", "good", keyPair()); assert.throws(() => verifyDir(wrong, { publicKey: trusted.publicKey }), /signature/);
  const changed = app(x.versionsDir, "3.0.0"); writeFileSync(join(changed, "pipe.mjs"), "changed"); assert.throws(() => verifyDir(changed, { publicKey: trusted.publicKey }), /hash/);
  const unmarked = app(x.versionsDir, "4.0.0", "good", trusted, false); assert.throws(() => verifyDir(unmarked, { publicKey: trusted.publicKey }), /verified/);
});

test("healthCheck accepts the marker and times out a hanging child", async () => {
  const x = fixture("health"), good = app(x.versionsDir, "1.0.0"), hanging = app(x.versionsDir, "2.0.0", "hang");
  assert.deepEqual(await healthCheck(good, "1.0.0", [], { timeoutMs: 1500 }), { ok: true });
  assert.deepEqual(await healthCheck(hanging, "2.0.0", [], { timeoutMs: 1500 }), { ok: false, reason: "health check timed out" });
});

test("chooseApp promotes good pending and rolls back broken or hanging pending", async () => {
  const x = fixture("pending"), old = app(x.versionsDir, "1.0.0"), good = app(x.versionsDir, "2.0.0"), broken = app(x.versionsDir, "3.0.0", "broken"), hanging = app(x.versionsDir, "4.0.0", "hang");
  let state = stateFor({ current: "1.0.0", pending: "2.0.0" }); let chosen = await chooseApp({ ...x, state, config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey }); assert.equal(chosen.dir, good); assert.equal(state.current, "2.0.0"); assert.equal(state.previous, "1.0.0"); assert.equal(state.reports.at(-1).kind, "updated");
  state = stateFor({ current: "1.0.0", pending: "3.0.0" }); chosen = await chooseApp({ ...x, state, config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey }); assert.equal(chosen.dir, old); assert.match(state.bad["3.0.0"], /exited 1/); assert.equal(state.reports.at(-1).kind, "rollback");
  state = stateFor({ current: "1.0.0", pending: "4.0.0" }); chosen = await chooseApp({ ...x, state, config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey, healthTimeoutMs: 1500 }); assert.equal(chosen.dir, old); assert.equal(state.reports.at(-1).reason, "health check timed out");
  state = stateFor({ pending: "2.0.0" }); chosen = await chooseApp({ ...x, state, config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey }); assert.equal(chosen.dir, good); assert.equal(state.previous, "bundled"); assert.equal((await chooseApp({ ...x, state: stateFor({ current: state.previous }), config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey })).dir, x.bundled);
});

test("invalid installed dirs never spawn and selection honors updates off and pin", async () => {
  const x = fixture("selection"), pinned = app(x.versionsDir, "1.0.0"), wrong = app(x.versionsDir, "2.0.0", "good", keyPair()), changed = app(x.versionsDir, "3.0.0"), unmarked = app(x.versionsDir, "4.0.0", "good", trusted, false); writeFileSync(join(changed, "pipe.mjs"), "tampered");
  for (const version of ["2.0.0", "3.0.0", "4.0.0"]) { let spawned = false; const chosen = await chooseApp({ ...x, state: stateFor({ pending: version }), config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey, spawnFn: () => { spawned = true; throw new Error("spawned"); } }); assert.equal(chosen.dir, x.bundled); assert.equal(spawned, false); }
  assert.equal((await chooseApp({ ...x, state: stateFor({ current: "1.0.0" }), config: { updates: "off", pin: null }, argv: [], publicKey: trusted.publicKey })).dir, x.bundled);
  assert.equal((await chooseApp({ ...x, state: stateFor({ current: "2.0.0" }), config: { updates: "on", pin: "1.0.0" }, argv: [], publicKey: trusted.publicKey })).dir, pinned);
});

test("main rolls back after three quick long-lived crashes but ignores who", async () => {
  const x = fixture("crashes"), current = app(x.versionsDir, "2.0.0", "broken"); app(x.versionsDir, "1.0.0"); const stateFile = join(x.versionsDir, "state.json"); writeFileSync(stateFile, JSON.stringify(stateFor({ current: "2.0.0", previous: "1.0.0" })));
  process.env.HIVEWIRE_HOME = x.base; for (let i = 0; i < 3; i++) { await main(["mcp"], { home: x.base, bundled: x.bundled, publicKey: trusted.publicKey }); process.exitCode = 0; } let state = JSON.parse(readFileSync(stateFile)); assert.equal(state.current, "1.0.0"); assert.equal(state.bad["2.0.0"], "three quick crashes"); assert.equal(state.reports.at(-1).reason, "three quick crashes");
  writeFileSync(stateFile, JSON.stringify(stateFor({ current: "2.0.0", previous: "1.0.0" }))); for (let i = 0; i < 3; i++) { await main(["who"], { home: x.base, bundled: x.bundled, publicKey: trusted.publicKey }); process.exitCode = 0; } state = JSON.parse(readFileSync(stateFile)); assert.equal(state.current, "2.0.0"); assert.deepEqual(state.crashes, {}); assert.equal(current, join(x.versionsDir, "2.0.0")); delete process.env.HIVEWIRE_HOME;
  writeFileSync(stateFile, JSON.stringify(stateFor({ current: "2.0.0", previous: "bundled" }))); process.env.HIVEWIRE_HOME = x.base; for (let i = 0; i < 3; i++) { await main(["mcp"], { home: x.base, bundled: x.bundled, publicKey: trusted.publicKey }); process.exitCode = 0; } state = JSON.parse(readFileSync(stateFile)); assert.equal(state.current, "bundled"); assert.equal((await chooseApp({ ...x, state, config: { updates: "on", pin: null }, argv: [], publicKey: trusted.publicKey })).dir, x.bundled); delete process.env.HIVEWIRE_HOME;
});

test("main preserves pending state written by its child", async () => {
  const x = fixture("pending-write"), current = app(x.versionsDir, "2.0.0", "child-pending"), stateFile = join(x.versionsDir, "state.json"); writeFileSync(stateFile, JSON.stringify(stateFor({ current: "2.0.0" }))); process.env.HIVEWIRE_HOME = x.base;
  await main(["who"], { home: x.base, bundled: x.bundled, publicKey: trusted.publicKey }); process.exitCode = 0; assert.equal(JSON.parse(readFileSync(stateFile)).pending, "9.9.9"); assert.equal(current, join(x.versionsDir, "2.0.0")); delete process.env.HIVEWIRE_HOME;
});
