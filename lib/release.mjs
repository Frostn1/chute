import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { join, relative, resolve, sep } from "node:path";

// Trust root for signed releases and room notes. Ship YOUR OWN public key here (hivewire release keygen);
// while it is the placeholder, signed updates and room notes are disabled. Never commit the private key.
export const RELEASE_PUBLIC_KEY = "REPLACE_WITH_YOUR_PUBLIC_KEY";
const keyBody = key => String(key || "").replace(/-----[^-]+-----|\s/g, "");
export const releaseSigningConfigured = key => /^[A-Za-z0-9+/=]{40,}$/.test(keyBody(key));
const toPem = key => `-----BEGIN PUBLIC KEY-----\n${keyBody(key)}\n-----END PUBLIC KEY-----\n`;
export const RELEASE_PUBKEY_PEM = releaseSigningConfigured(RELEASE_PUBLIC_KEY) ? toPem(RELEASE_PUBLIC_KEY) : null;

// Fresh Ed25519 key pair: private PEM for the publisher, public key body for RELEASE_PUBLIC_KEY / the worker's RELEASE_PUBKEY.
export function generateSigningKey() {
  const pair = generateKeyPairSync("ed25519");
  const publicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  return { privatePem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicPem, publicKey: keyBody(publicPem) };
}

export const sha256 = value => createHash("sha256").update(value).digest("hex");

export function signObject(payloadObj, privateKeyPem) {
  const payload = JSON.stringify(payloadObj);
  return { payload, sig: sign(null, Buffer.from(payload), privateKeyPem).toString("base64") };
}

export function verifySigned(signed, { publicKey = RELEASE_PUBKEY_PEM, type } = {}) {
  if (!publicKey) throw new Error("release signing is not configured (no public key)");
  if (!signed || typeof signed.payload !== "string" || typeof signed.sig !== "string") throw new Error("invalid signed object");
  let signature;
  try { signature = Buffer.from(signed.sig, "base64"); } catch { throw new Error("invalid signature"); }
  if (!verify(null, Buffer.from(signed.payload), publicKey, signature)) throw new Error("bad signature");
  let payload;
  try { payload = JSON.parse(signed.payload); } catch { throw new Error("invalid signed payload"); }
  if (!payload || payload.type !== type) throw new Error(`expected ${type} payload`);
  return payload;
}

export function compareVersions(a, b) {
  const parse = value => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value));
    if (!match) throw new Error(`invalid version: ${value}`);
    return match.slice(1).map(Number);
  };
  const aa = parse(a), bb = parse(b);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] < bb[i] ? -1 : 1;
  return 0;
}

function safePath(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("\\") && !value.split("/").some(part => part === ".." || part === "." || part === "") && !value.startsWith("/") && !/^[A-Za-z]:/.test(value);
}

export function packBundle(dir, { exclude = [] } = {}) {
  const root = resolve(dir), skipped = new Set(exclude.map(String)), files = {}, encoded = {};
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name), rel = relative(root, full).split(sep).join("/");
      if (skipped.has(rel) || [...skipped].some(item => item.endsWith("/") && rel.startsWith(item))) continue;
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (info.isFile()) { const data = readFileSync(full); files[rel] = sha256(data); encoded[rel] = data.toString("base64"); }
    }
  };
  walk(root);
  return { buffer: gzipSync(Buffer.from(JSON.stringify({ files: encoded }))), files };
}

export function unpackBundle(buffer, manifest) {
  const input = Buffer.from(buffer);
  if (input.length !== manifest?.bundle?.size) throw new Error("bundle size mismatch");
  if (sha256(input) !== manifest?.bundle?.sha256) throw new Error("bundle sha mismatch");
  let value;
  try { value = JSON.parse(gunzipSync(input, { maxOutputLength: 200 * 1024 * 1024 })); } catch (error) { throw new Error(`invalid bundle: ${error.message}`); }
  if (!value?.files || typeof value.files !== "object" || Array.isArray(value.files)) throw new Error("invalid bundle files");
  const expected = manifest.files || {}, output = new Map();
  for (const [path, encoded] of Object.entries(value.files)) {
    if (!safePath(path)) throw new Error(`unsafe path: ${path}`);
    if (!Object.hasOwn(expected, path)) throw new Error(`extra file: ${path}`);
    if (typeof encoded !== "string") throw new Error(`invalid file: ${path}`);
    const data = Buffer.from(encoded, "base64");
    if (sha256(data) !== expected[path]) throw new Error(`hash mismatch: ${path}`);
    output.set(path, data);
  }
  for (const path of Object.keys(expected)) {
    if (!safePath(path)) throw new Error(`unsafe path: ${path}`);
    if (!output.has(path)) throw new Error(`missing file: ${path}`);
  }
  return output;
}
