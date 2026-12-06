import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { RELEASE_PUBKEY_PEM, RELEASE_PUBLIC_KEY, generateSigningKey, packBundle, releaseSigningConfigured, sha256, signObject, unpackBundle, verifySigned } from "../lib/release.mjs";

const keys = () => { const pair = generateKeyPairSync("ed25519"); return { publicKey: pair.publicKey.export({ type: "spki", format: "pem" }), privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }) }; };
const fixture = () => { const base = join(process.cwd(), ".test-tmp"); mkdirSync(base, { recursive: true }); const dir = mkdtempSync(join(base, "pipe-release-")); mkdirSync(join(dir, "lib")); writeFileSync(join(dir, "pipe.mjs"), "ok\n"); writeFileSync(join(dir, "lib", "x.mjs"), "x\n"); const packed = packBundle(dir); return { dir, packed, manifest: { type: "release", version: "1.2.3", channel: "stable", created: 1, min_launcher: 1, notes: "", entry: "pipe.mjs", bundle: { sha256: sha256(packed.buffer), size: packed.buffer.length }, files: packed.files } }; };

test("signed objects verify exact payload and type", () => { const a = keys(), b = keys(), signed = signObject({ type: "release", version: "1.2.3" }, a.privateKey); assert.equal(verifySigned(signed, { publicKey: a.publicKey, type: "release" }).version, "1.2.3"); assert.throws(() => verifySigned(signed, { publicKey: b.publicKey, type: "release" }), /signature/); assert.throws(() => verifySigned({ ...signed, payload: signed.payload + " " }, { publicKey: a.publicKey, type: "release" }), /signature/); assert.throws(() => verifySigned(signed, { publicKey: a.publicKey, type: "notes" }), /expected notes/); });
test("bundle roundtrip", () => { const x = fixture(); assert.deepEqual([...unpackBundle(x.packed.buffer, x.manifest).keys()], ["lib/x.mjs", "pipe.mjs"]); });
test("bundle and file hashes are enforced", () => { const x = fixture(); assert.throws(() => unpackBundle(Buffer.concat([x.packed.buffer, Buffer.from("x")]), x.manifest), /size/); const bad = { ...x.manifest, files: { ...x.manifest.files, "pipe.mjs": "0".repeat(64) } }; assert.throws(() => unpackBundle(x.packed.buffer, bad), /hash mismatch/); });
test("extra, missing, and unsafe paths are rejected", () => { const x = fixture(), make = files => { const buffer = gzipSync(Buffer.from(JSON.stringify({ files }))); return { buffer, manifest: { ...x.manifest, bundle: { sha256: sha256(buffer), size: buffer.length } } }; }, base = { "pipe.mjs": Buffer.from("ok\n").toString("base64"), "lib/x.mjs": Buffer.from("x\n").toString("base64") };
  let y = make({ ...base, "extra": "" }); assert.throws(() => unpackBundle(y.buffer, y.manifest), /extra/);
  y = make({ "pipe.mjs": base["pipe.mjs"] }); assert.throws(() => unpackBundle(y.buffer, y.manifest), /missing/);
  for (const path of ["../x", "/x", "C:/x"]) { const files = { ...base, [path]: "" }, manifest = { ...x.manifest, files: { ...x.manifest.files, [path]: sha256(Buffer.alloc(0)) } }; y = make(files); y.manifest.files = manifest.files; assert.throws(() => unpackBundle(y.buffer, y.manifest), /unsafe/); }
});

test("the shipped trust root is a placeholder and keygen makes a usable pair", () => {
  assert.equal(RELEASE_PUBLIC_KEY, "REPLACE_WITH_YOUR_PUBLIC_KEY");
  assert.equal(RELEASE_PUBKEY_PEM, null);
  assert.throws(() => verifySigned({ payload: "{}", sig: "" }, { type: "release" }), /not configured/);
  const key = generateSigningKey();
  assert.ok(releaseSigningConfigured(key.publicKey));
  const signed = signObject({ type: "release", version: "1.0.0" }, key.privatePem);
  assert.equal(verifySigned(signed, { publicKey: key.publicPem, type: "release" }).version, "1.0.0");
});
