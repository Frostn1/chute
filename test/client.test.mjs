import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { startProjectFake } from "./fake-project.mjs";

function child(command, args, { env, input } = {}) {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args, { env: { ...globalThis.process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = ""; process.stdout.on("data", value => stdout += value); process.stderr.on("data", value => stderr += value);
    process.on("error", reject); process.on("close", code => resolve({ code, stdout, stderr })); process.stdin.end(input);
  });
}

test("credentials refresh and device login persist credentials", async t => {
  const fake = await startProjectFake(), home = await mkdtemp(path.join(os.tmpdir(), "pipe-client-")), before = process.env.HIVEWIRE_HOME;
  process.env.HIVEWIRE_HOME = home;
  t.after(async () => { before === undefined ? delete process.env.HIVEWIRE_HOME : process.env.HIVEWIRE_HOME = before; await fake.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const { getAccess, saveCredential } = await import("../lib/creds.mjs");
  const { deviceLogin } = await import("../lib/project.mjs");
  await saveCredential({ host: fake.url, project: "demo", as: "codex" }, { refresh_token: "prt_old", access_token: "pat_old", expires_at: 0, agent: "sam-codex", handle: "sam" });
  assert.equal((await getAccess({ host: fake.url, project: "demo", as: "codex" })).access_token, "pat_fresh");
  assert.equal(fake.state.refreshes, 1);
  let shown;
  const logged = await deviceLogin({ host: fake.url, project: "demo", as: "codex", onCode: code => shown = code.user_code });
  assert.equal(shown, "BCDF-GHJK"); assert.equal(logged.access_token, "pat_login"); assert.equal(fake.state.polls, 2);
  const saved = JSON.parse(await readFile(path.join(home, "credentials.json"), "utf8"));
  assert.equal(saved[fake.url].demo.codex.refresh_token, "prt_login");
});

test("shared tools format text and automatically acknowledge inbox", async () => {
  const handlers = {}, definitions = {};
  const server = { registerTool(name, definition, handler) { definitions[name] = definition; handlers[name] = handler; } };
  const { registerPipeTools } = await import("../lib/tools.mjs");
  const acked = [], claimed = [];
  registerPipeTools(server, {
    send: async body => ({ id: 9, ...body }), inbox: async () => ({ messages: [{ id: 3, from: "alice", to: "me", kind: "question", text: "Ready?" }] }),
    ack: async ids => acked.push(...ids), who: async () => ({ members: [] }), claims: async () => ({ claims: [] }), claim: async body => { claimed.push(body); return { claim: { id: 4, agent: "me", task: "ship", files: [], status: "done", last_hb: Date.now() } }; }, log: async () => ({ messages: [] })
  });
  assert.deepEqual(Object.keys(handlers).sort(), ["pipe_claim", "pipe_inbox", "pipe_log", "pipe_send", "pipe_who"]);
  assert.deepEqual(Object.keys(definitions.pipe_inbox.inputSchema), ["wait_seconds"]);
  assert.match((await handlers.pipe_send({ to: "alice", text: "Yes", kind: "answer", reply_to: 3 })).content[0].text, /sent #9 to alice/);
  assert.match((await handlers.pipe_inbox({})).content[0].text, /Ready\?/); assert.deepEqual(acked, [3]);
  assert.equal((await handlers.pipe_claim({ action: "done", id: 4, text: "shipped" })).content[0].text, "#4 me: ship (done just now)");
  await handlers.pipe_claim({ files: ["src/text.js"] });
  assert.deepEqual(claimed, [{ action: "done", id: 4, files: undefined, task: "shipped", note: "shipped" }, { action: "claim", id: undefined, files: ["src/text.js"], task: "src/text.js", note: undefined }]);
});

test("pipe_claim waits for held files instead of returning the refusal", async () => {
  const handlers = {}, attempts = [];
  const { registerPipeTools } = await import("../lib/tools.mjs");
  registerPipeTools({ registerTool(name, definition, handler) { handlers[name] = handler; } }, {
    claim: async body => { attempts.push(body); if (attempts.length === 1) throw new Error("POST claim failed: 409 files already claimed by agent-2"); return { claim: { id: 5, agent: "me", task: "truncate", files: ["src/text.js"], last_hb: Date.now() } }; }
  });
  assert.equal((await handlers.pipe_claim({ files: ["src/text.js"], text: "truncate" })).content[0].text, "#5 me: truncate [src/text.js] (just now)");
  assert.equal(attempts.length, 2);
});

test("hooks install merges idempotently and project hook injects and acks", async t => {
  const fake = await startProjectFake(), home = await mkdtemp(path.join(os.tmpdir(), "pipe-hooks-home-")), root = await mkdtemp(path.join(os.tmpdir(), "pipe-hooks-root-"));
  t.after(async () => { await fake.close(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  await mkdir(path.join(root, ".claude"), { recursive: true });
  await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "existing" }] }] }, keep: true }));
  const env = { HIVEWIRE_HOME: home, HIVEWIRE_HOST: fake.url, HIVEWIRE_NO_BROWSER: "1" };
  for (let i = 0; i < 2; i++) assert.equal((await child(process.execPath, [path.resolve("pipe.mjs"), "hooks", "install", "--project", "demo", "--as", "codex", "--dir", root], { env })).code, 0);
  const settings = JSON.parse(await readFile(path.join(root, ".claude", "settings.json"), "utf8"));
  assert.equal(settings.keep, true); assert.equal(settings.hooks.PreToolUse.length, 2); assert.equal(settings.hooks.SessionStart.length, 1);
  await writeFile(path.join(home, "credentials.json"), JSON.stringify({ [fake.url]: { demo: { codex: { access_token: "pat_hook", refresh_token: "prt_hook", expires_at: Date.now() + 3600000, agent: "sam-codex", handle: "sam" } } } }));
  fake.state.messages.push({ id: 12, from: "alice", to: "sam-codex", kind: "question", text: "Hook question" });
  const hooked = await child(process.execPath, [path.resolve("pipe.mjs"), "hook", "--project", "demo", "--as", "codex"], { env, input: JSON.stringify({ hook_event_name: "PreToolUse" }) });
  assert.equal(hooked.code, 0); assert.match(JSON.parse(hooked.stdout).hookSpecificOutput.additionalContext, /Hook question/); assert.deepEqual(fake.state.acked, [12]);
});
