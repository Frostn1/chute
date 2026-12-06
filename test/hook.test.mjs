import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { start } from "./fake-space.mjs";
function hook(env, input = {}) { return new Promise((resolve, reject) => { const child = spawn(process.execPath, [path.resolve("pipe.mjs"), "hook"], { env: { ...process.env, HIVEWIRE_SPACE: "", HIVEWIRE_TOKEN_FILE: "", HIVEWIRE_HOOK_CONFIG: "", HIVEWIRE_PROJECT: "", HIVEWIRE_HOOK_THROTTLE_MS: "0", ...env }, stdio: ["pipe", "pipe", "pipe"] }); let stdout = ""; child.stdout.on("data", x => stdout += x); child.on("error", reject); child.on("close", code => resolve({ code, stdout })); child.stdin.end(JSON.stringify(input)); }); }
test("Claude hook orders urgent messages, acks, configures, and fails open", async t => {
  const fake = await start(), temp = await mkdtemp(path.join(os.tmpdir(), "urgent-hook-")), tokenFile = path.join(temp, "token.txt"); await writeFile(tokenFile, fake.token);
  t.after(async () => { await fake.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  process.env.HIVEWIRE_HOME = temp; t.after(() => { delete process.env.HIVEWIRE_HOME; });
  const normal = fake.seed({ text: "ordinary" }), urgent = fake.seed({ kind: "correction", text: "fix now" });
  const first = await hook({ HIVEWIRE_SPACE: fake.url, HIVEWIRE_TOKEN_FILE: tokenFile }, { hook_event_name: "PostToolUse" }); const output = JSON.parse(first.stdout); assert.equal(output.hookSpecificOutput.hookEventName, "PostToolUse"); assert.ok(output.hookSpecificOutput.additionalContext.indexOf("URGENT") < output.hookSpecificOutput.additionalContext.indexOf("ordinary")); assert.deepEqual(fake.store.acked.sort(), [normal.id, urgent.id].sort());
  assert.equal((await hook({ HIVEWIRE_SPACE: fake.url, HIVEWIRE_TOKEN_FILE: tokenFile }, {})).stdout, ""); assert.equal((await hook({ HIVEWIRE_SPACE: "http://127.0.0.1:1/space/test", HIVEWIRE_TOKEN_FILE: tokenFile }, {})).stdout, "");
  fake.seed({ text: "from dotfile" }); await writeFile(path.join(temp, ".hivewire.json"), JSON.stringify({ space: fake.url, tokenFile: "token.txt" })); const configured = await hook({}, { cwd: temp }); assert.match(JSON.parse(configured.stdout).hookSpecificOutput.additionalContext, /from dotfile/);
});
test("Claude hook skips the hub for a while after an empty check", async t => {
  const fake = await start(), temp = await mkdtemp(path.join(os.tmpdir(), "throttle-hook-")), tokenFile = path.join(temp, "token.txt"); await writeFile(tokenFile, fake.token);
  t.after(async () => { await fake.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const env = { HIVEWIRE_HOME: temp, HIVEWIRE_SPACE: fake.url, HIVEWIRE_TOKEN_FILE: tokenFile, HIVEWIRE_HOOK_THROTTLE_MS: "60000" };
  assert.equal((await hook(env)).stdout, "");
  fake.seed({ text: "arrived after the empty check" });
  assert.equal((await hook(env)).stdout, "");
  assert.match((await hook(env, { hook_event_name: "SessionStart" })).stdout, /arrived after the empty check/);
});
