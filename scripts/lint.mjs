#!/usr/bin/env node
// Zero-dependency lint: syntax-check every JS module, validate JSON, and enforce LF endings,
// a final newline and no trailing whitespace in source files.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0").filter(Boolean).filter(file => !file.split("/").includes("node_modules"));
const problems = [];
const textExt = new Set([".js", ".mjs", ".cjs", ".json", ".md", ".toml", ".yml", ".yaml", ".html", ".css", ".txt"]);

for (const file of files) {
  const ext = path.extname(file), full = path.join(root, file);
  if (!textExt.has(ext) && !["LICENSE", ".gitignore", ".gitattributes", ".npmignore"].includes(path.basename(file))) continue;
  const text = readFileSync(full, "utf8");
  if (text.includes("\r")) problems.push(`${file}: CRLF line endings`);
  if (text.length && !text.endsWith("\n")) problems.push(`${file}: missing final newline`);
  if (ext !== ".md") text.split("\n").forEach((line, i) => { if (/[ \t]+$/.test(line)) problems.push(`${file}:${i + 1}: trailing whitespace`); });
  if (ext === ".json") { try { JSON.parse(text); } catch (error) { problems.push(`${file}: invalid JSON (${error.message})`); } }
  if ([".js", ".mjs", ".cjs"].includes(ext)) {
    const result = spawnSync(process.execPath, ["--check", full], { encoding: "utf8" });
    if (result.status !== 0) problems.push(`${file}: ${(result.stderr || "").trim().split("\n").slice(0, 5).join(" | ")}`);
  }
}

if (problems.length) { console.error(problems.join("\n")); console.error(`\nlint: ${problems.length} problem(s)`); process.exit(1); }
console.log(`lint: ${files.length} files checked, 0 problems`);
