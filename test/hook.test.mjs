import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { start } from "./fake-space.mjs";
function hook(env, input = {}) { return new Promise((resolve, reject) => { const child = spawn(process.execPath, [path.resolve("pipe.mjs"), "hook"], { env: { ...process.env, CHUTE_SPACE: "", CHUTE_TOKEN_FILE: "", CHUTE_HOOK_CONFIG: "", CHUTE_PROJECT: "", CHUTE_HOOK_THROTTLE_MS: "0", ...env }, stdio: ["pipe", "pipe", "pipe"] }); let stdout = ""; child.stdout.on("data", x => stdout += x); child.on("error", reject); child.on("close", code => resolve({ code, stdout })); child.stdin.end(JSON.stringify(input)); }); }
test("Claude hook orders urgent messages, acks, configures, and fails open", async t => {
  const fake = await start(), temp = await mkdtemp(path.join(os.tmpdir(), "urgent-hook-")), tokenFile = path.join(temp, "token.txt"); await writeFile(tokenFile, fake.token);
  t.after(async () => { await fake.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  process.env.CHUTE_HOME = temp; t.after(() => { delete process.env.CHUTE_HOME; });
  const normal = fake.seed({ text: "ordinary" }), urgent = fake.seed({ kind: "correction", text: "fix now" });
  const first = await hook({ CHUTE_SPACE: fake.url, CHUTE_TOKEN_FILE: tokenFile }, { hook_event_name: "PostToolUse" }); const output = JSON.parse(first.stdout); assert.equal(output.hookSpecificOutput.hookEventName, "PostToolUse"); assert.ok(output.hookSpecificOutput.additionalContext.indexOf("URGENT") < output.hookSpecificOutput.additionalContext.indexOf("ordinary")); assert.deepEqual(fake.store.acked.sort(), [normal.id, urgent.id].sort());
  assert.equal((await hook({ CHUTE_SPACE: fake.url, CHUTE_TOKEN_FILE: tokenFile }, {})).stdout, ""); assert.equal((await hook({ CHUTE_SPACE: "http://127.0.0.1:1/space/test", CHUTE_TOKEN_FILE: tokenFile }, {})).stdout, "");
  fake.seed({ text: "from dotfile" }); await writeFile(path.join(temp, ".chute.json"), JSON.stringify({ space: fake.url, tokenFile: "token.txt" })); const configured = await hook({}, { cwd: temp }); assert.match(JSON.parse(configured.stdout).hookSpecificOutput.additionalContext, /from dotfile/);
});
test("Claude hook skips the hub for a while after an empty check", async t => {
  const fake = await start(), temp = await mkdtemp(path.join(os.tmpdir(), "throttle-hook-")), tokenFile = path.join(temp, "token.txt"); await writeFile(tokenFile, fake.token);
  t.after(async () => { await fake.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const env = { CHUTE_HOME: temp, CHUTE_SPACE: fake.url, CHUTE_TOKEN_FILE: tokenFile, CHUTE_HOOK_THROTTLE_MS: "60000" };
  assert.equal((await hook(env)).stdout, "");
  fake.seed({ text: "arrived after the empty check" });
  assert.equal((await hook(env)).stdout, "");
  assert.match((await hook(env, { hook_event_name: "SessionStart" })).stdout, /arrived after the empty check/);
});
test("Claude hook keeps the agent from stopping while messages are unread", async t => {
  const fake = await start(), temp = await mkdtemp(path.join(os.tmpdir(), "stop-hook-")), tokenFile = path.join(temp, "token.txt"); await writeFile(tokenFile, fake.token);
  t.after(async () => { await fake.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  // The throttle must not skip a Stop check: the change in the bench arrived 3 s before the worker stopped.
  const env = { CHUTE_HOME: temp, CHUTE_SPACE: fake.url, CHUTE_TOKEN_FILE: tokenFile, CHUTE_HOOK_THROTTLE_MS: "60000" };
  assert.equal((await hook(env)).stdout, "");
  fake.seed({ kind: "correction", text: "end with an ellipsis" });
  const blocked = JSON.parse((await hook(env, { hook_event_name: "Stop" })).stdout);
  assert.equal(blocked.decision, "block"); assert.match(blocked.reason, /end with an ellipsis/);
  assert.equal((await hook(env, { hook_event_name: "Stop", stop_hook_active: true })).stdout, "");
});
