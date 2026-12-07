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

test("claude mod passes the user's auth and endpoint vars and strips only a parent session's markers", { timeout: 20000 }, async () => {
  const dir = resolve(".tmp-claude-env"), out = join(dir, "env.json"), bin = join(dir, "fake-claude.mjs"); await mkdir(dir, { recursive: true });
  await writeFile(bin, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`);
  const keep = { ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: "oat", CLAUDE_CONFIG_DIR: "/cfg" };
  const strip = { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SSE_PORT: "1234" };
  const saved = { ...process.env }; Object.assign(process.env, keep, strip);
  let mod;
  try {
    const { default: create } = await import("../adapters/claude.mjs");
    mod = create({ task: "hi", cwd: dir, options: { claudeBin: bin, tools: "text", bgPrompt: "off" }, log() {}, emit() {}, format: env => env.text });
    await mod.start();
    const { readFile } = await import("node:fs/promises"); let env;
    for (let i = 0; i < 100 && !env; i++) { try { env = JSON.parse(await readFile(out, "utf8")); } catch { await new Promise(r => setTimeout(r, 50)); } }
    for (const [key, value] of Object.entries(keep)) assert.equal(env[key], value, key);
    for (const key of Object.keys(strip)) assert.equal(env[key], undefined, key);
  } finally { await mod?.stop(); for (const key of [...Object.keys(keep), ...Object.keys(strip)]) delete process.env[key]; Object.assign(process.env, saved); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
