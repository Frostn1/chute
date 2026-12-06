import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadMod } from "../lib/mods.mjs";

for (const name of ["claude", "codex", "generic-cli", "_template"]) test(`loads ${name} by name`, async () => {
  const mod = await loadMod(name, { adaptersDir: resolve("adapters") }); assert.equal(typeof mod.create, "function"); assert.equal(mod.manifest.version, "1.0.0");
});
test("loads template by path", async () => { assert.equal((await loadMod(resolve("adapters/_template.mjs"))).manifest.name, "template"); });
test("reports manifest validation errors", async () => {
  const dir = resolve("test/.tmp"); await mkdir(dir, { recursive: true }); const file = join(dir, "bad.mjs"); await writeFile(file, "export default () => ({})\n");
  try { await assert.rejects(loadMod(file), /missing manifest/); } finally { await rm(file, { force: true }); }
});
