import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startWatch } from "../lib/watch.mjs";
import { sleep, uniqueSocket, useHubEnv, waitFor } from "./hub-helpers.mjs";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pipe.mjs");

// A local room (up --no-watch, one invite) and a repo folder with a .git, as the agents would have.
async function room(t, env = {}) {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-unclaimed-")), socket = uniqueSocket(), restore = useHubEnv(home, socket, "off"), repo = path.join(home, "repo");
  mkdirSync(path.join(repo, ".git"), { recursive: true }); mkdirSync(path.join(repo, "lib"), { recursive: true });
  const base = { ...process.env, CHUTE_NO_MAIN: "", ...env };
  const hw = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env: base }).then(result => result.stdout);
  const tokenFile = name => path.join(home, "rooms", "crew", `${name}.token`), as = name => ["--space", "local:crew", "--token-file", tokenFile(name)];
  const hook = (name, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "hook"], { env: { ...base, CHUTE_SPACE: "local:crew", CHUTE_TOKEN_FILE: tokenFile(name), CHUTE_HOOK_THROTTLE_MS: "0", CHUTE_HOOK_ACK: "0", CHUTE_HOOK_CONFIG: "", CHUTE_PROJECT: "" }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; child.stdout.on("data", chunk => stdout += chunk); child.on("error", reject);
    child.on("close", () => resolve(stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : ""));
    child.stdin.end(JSON.stringify({ hook_event_name: "PostToolUse", cwd: repo, ...input }));
  });
  const edit = (name, file, tool = "Edit") => hook(name, { tool_name: tool, tool_input: { file_path: path.join(repo, file) } });
  const inbox = async name => JSON.parse(await hw("inbox", ...as(name), "--json")).messages;
  const claims = async () => JSON.parse(await hw("claim", ...as("you"))).claims;
  t.after(async () => { await hw("hub", "stop").catch(() => {}); restore(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  await hw("up", "--room", "crew", "--no-watch"); await hw("invite");
  return { home, repo, hw, as, hook, edit, inbox, claims, tokenFile };
}

test("an edit to a file another agent claimed tells the holder and warns the writer, once per claim", { timeout: 30000 }, async t => {
  const { hw, as, edit, inbox } = await room(t);
  const held = JSON.parse(await hw("claim", ...as("agent-1"), "--action", "claim", "--task", "api rework", "--files", "lib")).claim;
  const warning = await edit("agent-2", "lib/api.mjs");
  assert.match(warning, new RegExp(`^Chute: you edited lib/api\\.mjs without a claim, and it is claimed by agent-1 \\(#${held.id}: api rework\\)\\. agent-1 has been told\\.`));
  const told = (await inbox("agent-1")).filter(item => item.from === "agent-2");
  assert.deepEqual(told.map(item => item.text), [`agent-2 edited lib/api.mjs, which is in your claim #${held.id} (api rework), without claiming it. Re-read the file before you write it again, and sort it out with agent-2.`]);
  // The writer is warned on every edit; the holder hears about this writer and claim once.
  assert.match(await edit("agent-2", "lib/api.mjs", "Write"), /claimed by agent-1/);
  assert.equal((await inbox("agent-1")).filter(item => item.from === "agent-2").length, 1);
  // The holder's own edits bring no warning (only its unread messages, as after any tool call).
  assert.doesNotMatch(await edit("agent-1", "lib/api.mjs"), /you edited/);
});

test("an edit to a file nobody claimed claims it for the writer, quietly, until its final report", { timeout: 30000 }, async t => {
  const { hw, as, hook, edit, claims } = await room(t);
  assert.equal(await edit("agent-2", "lib/free.mjs", "Write"), "");
  assert.equal(await edit("agent-2", "lib/other.mjs", "MultiEdit"), "");
  assert.equal(await edit("agent-2", "lib/free.mjs"), "");
  const open = await claims();
  assert.deepEqual(open.map(claim => [claim.agent, claim.task, claim.files]), [["agent-2", "edits outside a claim", ["lib/free.mjs", "lib/other.mjs"]]]);
  // Not an edit tool, or a file outside the repo: nothing happens.
  assert.equal(await hook("agent-1", { tool_name: "Read", tool_input: { file_path: "lib/free.mjs" } }), "");
  assert.equal(await hook("agent-1", { tool_name: "Write", tool_input: { file_path: path.join(path.dirname(cli), "..", "elsewhere.txt") } }), "");
  assert.equal((await claims()).length, 1);
  // The auto claim refuses others like any claim, and ends with the agent's final report.
  assert.match(await edit("agent-1", "lib/free.mjs"), /claimed by agent-2 \(#\d+: edits outside a claim\)/);
  await hw("send", ...as("agent-2"), "--to", "agent-1", "--kind", "answer", "done");
  assert.deepEqual(await claims(), []);
});

test("a changed briefing interrupts the holder when the sender may, and says so when it may not", { timeout: 30000 }, async t => {
  const { hw, as, inbox } = await room(t);
  await hw("claim", ...as("agent-2"), "--action", "claim", "--task", "tests", "--files", "test/price.test.js,src/price.js");
  await hw("claim", ...as("agent-1"), "--action", "claim", "--task", "docs", "--files", "docs");
  // agent-1 leads the room ("up" made it), so its briefing to agent-2 is urgent.
  const lead = JSON.parse(await hw("claim", ...as("agent-1"), "--action", "changed", "--files", "src/price.js", "--note", "total(items, { taxRate })"));
  assert.deepEqual([lead.briefed, lead.urgent, lead.message], [["agent-2"], ["agent-2"], "briefed agent-2 (urgent)"]);
  assert.equal((await inbox("agent-2")).find(item => /^changed/.test(item.text)).urgent, true);
  // agent-2 may not interrupt agent-1: the briefing still goes out, as a normal message.
  const worker = JSON.parse(await hw("claim", ...as("agent-2"), "--action", "changed", "--files", "docs/api.md", "--note", "new section"));
  assert.deepEqual([worker.briefed, worker.urgent, worker.message], [["agent-1"], [], "briefed agent-1 (normal: you can't interrupt it)"]);
  assert.equal((await inbox("agent-1")).find(item => /^changed/.test(item.text)).urgent, false);
});

test("chute watch tells the room about a write to a claimed file that no hook reported", { timeout: 40000 }, async t => {
  const { repo, hw, as, edit, inbox } = await room(t);
  await hw("claim", ...as("agent-1"), "--action", "claim", "--task", "api", "--files", "lib/api.mjs");
  const child = spawn(process.execPath, [cli, "watch", "--room", "crew", "--dir", repo, "--debounce-ms", "300"], { env: { ...process.env, CHUTE_NO_MAIN: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", chunk => out += chunk); child.stderr.on("data", chunk => out += chunk);
  t.after(() => child.kill());
  await waitFor(() => /watching/.test(out), 10000, "watcher start");
  // An editor or a Codex agent writes the claimed file: no hook runs.
  writeFileSync(path.join(repo, "lib", "api.mjs"), "export const x = 1;\n");
  writeFileSync(path.join(repo, "lib", "free.mjs"), "unclaimed\n");
  mkdirSync(path.join(repo, "node_modules", "lib"), { recursive: true }); writeFileSync(path.join(repo, "node_modules", "lib", "api.mjs"), "ignored\n");
  const fromWatch = async () => (await inbox("agent-1")).filter(item => item.from === "watch");
  await waitFor(async () => (await fromWatch()).length, 10000, "watch report").catch(error => { throw new Error(`${error.message}; chute watch printed: ${out}`); }); await sleep(1000);
  const seen = await fromWatch();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, "status"); assert.equal(seen[0].to, "*");
  assert.match(seen[0].text, /^watch: changed on disk with no hook reporting the write, so the writer is unknown .*: lib\/api\.mjs \(claimed by agent-1 #\d+: api\)$/);
  // A write the hook reported (agent-2 via Claude Code) is not reported again by the watcher.
  await edit("agent-2", "lib/api.mjs"); writeFileSync(path.join(repo, "lib", "api.mjs"), "export const x = 2;\n");
  await sleep(1500);
  assert.equal((await fromWatch()).length, 1);
});

for (const native of [true, false]) test(`the watcher batches, skips folders, hook-reported writes and repeats (${native ? "native recursive watch" : "one watch per folder, as on Linux"})`, async t => {
  const dir = await mkdtemp(path.join(process.cwd(), ".tmp-watch-")), markers = path.join(dir, ".markers"); mkdirSync(path.join(dir, "src"), { recursive: true }); mkdirSync(markers);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const sent = [], claims = [{ id: 7, agent: "codex-1", task: "parser", files: ["src"] }];
  const checked = new Set(), marker = file => { checked.add(path.basename(file)); return path.join(markers, path.basename(file)); };
  // The gap that ends a batch: macOS runners can deliver two writes made together over 200 ms apart.
  const watcher = startWatch({ dir, native, writeMarker: marker, debounceMs: 700, api: { claims: async () => ({ claims }), send: async body => { sent.push(body); } } });
  t.after(() => watcher.close());
  // macOS starts delivering events some time after watch() returns: write an unclaimed file until the watcher sees one.
  for (let i = 0; i < 10 && !checked.has("probe.txt"); i++) { writeFileSync(path.join(dir, "probe.txt"), String(i)); await sleep(1000); }
  assert.ok(checked.has("probe.txt"), "watcher never saw a write");
  writeFileSync(path.join(dir, "src", "a.js"), "a"); writeFileSync(path.join(dir, "src", "b.js"), "b"); writeFileSync(path.join(dir, "README.md"), "r");
  await waitFor(() => sent.length, 5000, "report");
  await sleep(1000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /src\/a\.js \(claimed by codex-1 #7: parser\); src\/b\.js \(claimed by codex-1 #7: parser\)$/);
  assert.doesNotMatch(sent[0].text, /README|claimed by codex-1 #7: parser\); src \(/);
  // Same file again within a minute: quiet. A file whose hook marker is fresh: quiet.
  writeFileSync(path.join(dir, "src", "a.js"), "a2"); writeFileSync(marker("c.js"), ""); writeFileSync(path.join(dir, "src", "c.js"), "c");
  await sleep(1500);
  assert.equal(sent.length, 1);
  // A stale marker (an old hook write) does not hide a new write.
  writeFileSync(marker("d.js"), ""); const old = new Date(Date.now() - 60_000); utimesSync(marker("d.js"), old, old);
  writeFileSync(path.join(dir, "src", "d.js"), "d");
  await waitFor(() => sent.length === 2, 5000, "second report");
  assert.match(sent[1].text, /src\/d\.js \(claimed by codex-1 #7: parser\)$/);
  // A folder created after the start is watched too, and node_modules never is.
  mkdirSync(path.join(dir, "node_modules", "src"), { recursive: true }); writeFileSync(path.join(dir, "node_modules", "src", "x.js"), "x");
  mkdirSync(path.join(dir, "src", "deep")); writeFileSync(path.join(dir, "src", "deep", "e.js"), "e");
  await waitFor(() => sent.length === 3, 5000, "third report");
  assert.match(sent[2].text, /: src\/deep\/e\.js \(claimed by codex-1 #7: parser\)$/);
  writeFileSync(path.join(dir, "src", "deep", "f.js"), "f");
  await waitFor(() => sent.length === 4, 5000, "fourth report");
  assert.match(sent[3].text, /: src\/deep\/f\.js /);
  assert.ok(!sent.some(item => /node_modules/.test(item.text)));
});
