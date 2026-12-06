#!/usr/bin/env node
// Rename the project everywhere from the single source of truth, name.config.json.
//   node scripts/rename.mjs <new-name> [--dry-run]
// The current name comes from name.config.json. Three forms are rewritten, all derived from it:
//   lower  hivewire   package, bin, MCP server name, worker name, ~/.hivewire, URLs
//   UPPER  HIVEWIRE   env var prefix (HIVEWIRE_HOME ...); hyphens become underscores
//   Title  Hivewire   prose ("Hivewire connects ..."); hyphens become spaces
// Only files git knows about (tracked or not ignored) are touched, so node_modules and build output are left alone.
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configFile = path.join(root, "name.config.json");

export const forms = name => ({
  lower: name,
  upper: name.toUpperCase().replace(/-/g, "_"),
  title: name.split("-").map(part => part[0].toUpperCase() + part.slice(1)).join(" ")
});

export function validName(name) { return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name || "") && name.length <= 50; }

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function rewrite(text, from, to) {
  const a = forms(from), b = forms(to);
  let count = 0;
  for (const key of ["title", "upper", "lower"]) {
    // Whole-token match: not glued to other letters or digits (so "hivewire-worker" and "HIVEWIRE_HOME" match, "pipenames" does not).
    // A preceding escape such as \n in a string literal also counts as a boundary.
    const pattern = new RegExp(`(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt]))${escape(a[key])}(?![A-Za-z0-9])`, "g");
    text = text.replace(pattern, () => { count++; return b[key]; });
  }
  return { text, count };
}

function projectFiles() {
  const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" });
  return out.split("\0").filter(Boolean).filter(file => !file.split("/").includes("node_modules"));
}
const isBinary = buffer => buffer.subarray(0, 8000).includes(0);

export function renameProject(next, { dryRun = false, log = console.log } = {}) {
  const current = JSON.parse(readFileSync(configFile, "utf8")).name;
  if (!validName(next)) throw new Error(`invalid name "${next}": use lowercase letters, digits and single hyphens (it is also the npm package and CLI name)`);
  if (next === current) { log(`name is already ${current}`); return { files: 0, replacements: 0 }; }
  let files = 0, replacements = 0;
  for (const file of projectFiles()) {
    const full = path.join(root, file), buffer = readFileSync(full);
    if (isBinary(buffer)) continue;
    const result = rewrite(buffer.toString("utf8"), current, next);
    if (result.count) { files++; replacements += result.count; log(`${dryRun ? "would edit" : "edit"} ${file} (${result.count})`); if (!dryRun) writeFileSync(full, result.text); }
    const moved = rewrite(file, current, next).text;
    if (moved !== file) { log(`${dryRun ? "would move" : "move"} ${file} -> ${moved}`); if (!dryRun) renameSync(full, path.join(root, moved)); }
  }
  log(`${dryRun ? "dry run: " : ""}${current} -> ${next}: ${replacements} replacements in ${files} files (${JSON.stringify(forms(current))} -> ${JSON.stringify(forms(next))})`);
  if (!dryRun) log("Now run: npm install (refreshes package-lock.json), npm run ci");
  return { files, replacements };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), next = args.find(arg => !arg.startsWith("--"));
  if (!next) { console.error("usage: node scripts/rename.mjs <new-name> [--dry-run]"); process.exit(2); }
  try { renameProject(next, { dryRun: args.includes("--dry-run") }); }
  catch (error) { console.error(error.message); process.exit(1); }
}
