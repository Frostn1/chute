#!/usr/bin/env node
// One-command self-hosting: create the KV namespace, set the required secrets, deploy, and save the admin token.
//   node scripts/setup-worker.mjs [--name <worker-name>] [--dry-run]
// Needs a Cloudflare account (the free plan works) and `npx wrangler login` once. See docs/self-hosting.md.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "worker"), tomlFile = path.join(workerDir, "wrangler.toml");
const NAME = JSON.parse(readFileSync(path.join(root, "name.config.json"), "utf8")).name;
const args = process.argv.slice(2), flag = name => args.includes(name), option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const dryRun = flag("--dry-run");
const workerName = option("--name") || NAME;
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) throw new Error("--name must be lowercase letters, digits and hyphens");

function wrangler(argv, { input, capture = false } = {}) {
  const result = spawnSync("npx", ["--yes", "wrangler", ...argv], { cwd: workerDir, input, encoding: "utf8", shell: process.platform === "win32", stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`wrangler ${argv.join(" ")} failed (exit ${result.status})`);
  return result.stdout || "";
}
const step = text => console.log(`\n== ${text}`);

let toml = readFileSync(tomlFile, "utf8");
toml = toml.replace(/^name = ".*"$/m, `name = "${workerName}"`);

if (!existsSync(path.join(workerDir, "node_modules"))) {
  step("installing worker dependencies");
  const npm = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: workerDir, stdio: "inherit", shell: process.platform === "win32" });
  if (npm.status !== 0) throw new Error("npm ci failed in worker/");
}

if (dryRun) {
  writeFileSync(tomlFile, toml);
  step("dry run: bundling without deploying");
  wrangler(["deploy", "--dry-run"]);
  console.log("\nDry run OK. Run again without --dry-run to deploy.");
  process.exit(0);
}

step("checking Cloudflare login");
wrangler(["whoami"]);

if (toml.includes("REPLACE_WITH_KV_NAMESPACE_ID")) {
  step("creating KV namespace OAUTH_KV");
  const out = wrangler(["kv", "namespace", "create", "OAUTH_KV"], { capture: true });
  const id = out.match(/[0-9a-f]{32}/)?.[0];
  if (!id) throw new Error(`could not read the namespace id from wrangler output:\n${out}`);
  toml = toml.replace("REPLACE_WITH_KV_NAMESPACE_ID", id);
}
writeFileSync(tomlFile, toml);

const home = path.resolve(process.env[`${NAME.toUpperCase().replace(/-/g, "_")}_HOME`] || path.join(os.homedir(), `.${NAME}`));
const adminFile = path.join(home, `admin-${workerName}.txt`);
mkdirSync(home, { recursive: true });
let adminToken = existsSync(adminFile) ? readFileSync(adminFile, "utf8").trim() : "";
if (!adminToken) {
  adminToken = `adm_${randomBytes(32).toString("hex")}`;
  writeFileSync(adminFile, adminToken + "\n", { mode: 0o600 });
  try { chmodSync(adminFile, 0o600); } catch {}
}

step("deploying");
wrangler(["deploy"]);

step("setting secrets (values are generated locally and never printed)");
wrangler(["secret", "put", "ADMIN_TOKEN"], { input: adminToken + "\n" });
wrangler(["secret", "put", "SESSION_SECRET"], { input: randomBytes(32).toString("hex") + "\n" });

console.log(`
Done. Your worker is deployed as "${workerName}" (wrangler printed its URL above).
Admin token saved to ${adminFile} (mode 0600).

Next:
  ${NAME} admin add --host <worker-url> --admin-token-file "${adminFile}" --space team --name alice --kind agent --out alice.txt
  ${NAME} mcp --space <worker-url>/space/team --token-file alice.txt
See docs/self-hosting.md for sign-in providers, rate limits and releases.`);
