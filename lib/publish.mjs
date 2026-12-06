import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { generateSigningKey, packBundle, sha256, signObject, verifySigned } from "./release.mjs";

function parse(argv) { const out = { _: [] }; for (let i = 0; i < argv.length; i++) argv[i].startsWith("--") ? out[argv[i].slice(2)] = argv[++i] : out._.push(argv[i]); return out; }
const need = (args, names) => { for (const name of names) if (!args[name]) throw new Error(`missing --${name}`); };
const token = file => readFileSync(resolve(file), "utf8").trim();
const inside = (parent, child) => { const rel = relative(resolve(parent), resolve(child)); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

export function releaseManifest(dir, args) {
  if (!/^\d+\.\d+\.\d+$/.test(args.version || "")) throw new Error("--version must be x.y.z");
  const packed = packBundle(dir, { exclude: ["release.json", ".verified"] });
  return { packed, payload: { type: "release", version: args.version, channel: args.channel || "stable", created: Date.now(), min_launcher: 1, notes: args.notes || "", entry: "pipe.mjs", bundle: { sha256: sha256(packed.buffer), size: packed.buffer.length }, files: packed.files } };
}

async function request(url, options) { const response = await fetch(url, options); const value = await response.json().catch(() => ({})); if (!response.ok) throw new Error(value.error || `${response.status}`); return value; }

export async function publishMain(command, argv) {
  const action = argv.shift(), args = parse(argv);
  if (command === "notes") {
    if (action === "show") { need(args, ["space", "token-file"]); const value = await request(`${args.space.replace(/\/$/, "")}/notes`, { headers: { Authorization: `Bearer ${token(args["token-file"])}` } }); const note = verifySigned(value.signed, { type: "notes" }); return console.log(note.text); }
    if (action !== "publish") throw new Error("notes requires publish or show");
    need(args, ["host", "admin-token-file", "key", "space", "file", "version"]); const text = readFileSync(resolve(args.file), "utf8"); if (text.length > 16000) throw new Error("notes exceed 16000 characters");
    const signed = signObject({ type: "notes", space: args.space, version: Number(args.version), created: Date.now(), text }, readFileSync(resolve(args.key), "utf8"));
    await request(`${args.host.replace(/\/$/, "")}/admin/space/${encodeURIComponent(args.space)}/notes`, { method: "POST", headers: { Authorization: `Bearer ${token(args["admin-token-file"])}`, "content-type": "application/json" }, body: JSON.stringify({ signed }) }); return console.log(`published notes v${args.version}`);
  }
  if (action === "keygen") {
    need(args, ["out"]); const out = resolve(args.out);
    if (inside(process.cwd(), out)) throw new Error("write the signing key outside this directory (it must never be committed)");
    if (existsSync(out)) throw new Error(`${out} exists; refusing to overwrite a signing key`);
    const key = generateSigningKey(); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, key.privatePem, { mode: 0o600 }); try { chmodSync(out, 0o600); } catch {}
    return console.log([`private key written to ${out} (keep it offline; never commit it)`, "", "public key:", key.publicKey, "", "Next: set RELEASE_PUBLIC_KEY in lib/release.mjs to this value, and run", "  npx wrangler secret put RELEASE_PUBKEY   (paste the same value)", "See docs/updates.md."].join("\n"));
  }
  if (action === "sign-dir") { need(args, ["dir", "version", "key"]); const result = releaseManifest(resolve(args.dir), args), key = resolve(args.key); if (inside(process.cwd(), key) || inside(args.dir, key)) throw new Error("signing key must be outside the repo and staging directory"); writeFileSync(resolve(args.dir, "release.json"), JSON.stringify(signObject(result.payload, readFileSync(key, "utf8")), null, 2)); return; }
  if (action === "build") { need(args, ["from", "out", "version"]); const result = releaseManifest(resolve(args.from), args); writeFileSync(resolve(args.out, `${args.version}.bundle.gz`), result.packed.buffer); writeFileSync(resolve(args.out, `${args.version}.manifest.json`), JSON.stringify(result.payload, null, 2)); return console.log(`${args.version} ${result.payload.bundle.sha256} ${result.payload.bundle.size} ${Object.keys(result.payload.files).length}`); }
  if (action !== "publish") throw new Error("release requires keygen, build, publish, or sign-dir");
  need(args, ["host", "admin-token-file", "key", "version", "space", "from"]); const dir = resolve(args.from), key = resolve(args.key); if (inside(process.cwd(), key) || inside(dir, key)) throw new Error("signing key must be outside the repo and staging directory");
  const result = releaseManifest(dir, args), signed = signObject(result.payload, readFileSync(key, "utf8")), base = args.host.replace(/\/$/, ""), headers = { Authorization: `Bearer ${token(args["admin-token-file"])}` };
  await request(`${base}/admin/releases/blob/${result.payload.bundle.sha256}`, { method: "PUT", headers, body: result.packed.buffer });
  await request(`${base}/admin/releases`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ signed }) });
  await request(`${base}/admin/space/${encodeURIComponent(args.space)}/release`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ channel: result.payload.channel, version: result.payload.version }) });
  console.log(`${result.payload.version} ${result.payload.bundle.sha256} ${result.payload.bundle.size} ${Object.keys(result.payload.files).length}`);
}
