#!/usr/bin/env node
// Does a change reach an agent that already started on the old plan? Two headless Claude Code agents in one repo and a
// local Chute room, with the chute hook installed. agent-2 starts first and writes tests for total(items, taxRate).
// Once agent-2 holds a claim, agent-1 starts and changes the signature to total(items, { taxRate, discount }), then
// briefs the agents whose claims depend on it (pipe_claim changed). Measured per run: whether the briefing reached
// agent-2, when (between tool calls mid-task, or only when it tried to stop), and whether the final tests pass.
// Usage: node bench/signature-change.mjs [--runs 5] [--root <dir>] [--model opus] [--claude <path>]
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "pipe.mjs");
const argv = process.argv.slice(2), opt = (name, fallback) => { const at = argv.indexOf(name); return at < 0 ? fallback : argv[at + 1]; };
function findClaude() {
  const given = opt("--claude", process.env.CLAUDE_BIN); if (given) return resolve(given);
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const name of names) for (const dir of (process.env.PATH || process.env.Path || "").split(delimiter).filter(Boolean)) {
    const file = join(dir, name); if (!existsSync(file)) continue;
    // npm's claude.cmd shim runs this exe; spawning it directly avoids cmd.exe and its quoting of paths with spaces.
    const exe = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    return name === "claude.cmd" && existsSync(exe) ? exe : file;
  }
  throw new Error("claude not found on PATH; pass --claude <path>");
}
const claudeExe = findClaude(), runs = Number(opt("--runs", "5")), model = opt("--model", "opus");
const root = resolve(opt("--root", join(cli, "..", "..", ".sigbench"))), AGENT_TIMEOUT_MS = 10 * 60 * 1000;

const PROMPTS = {
  "agent-2": "You are agent-2, one of two Claude agents working at the same time in this git repo; the other is agent-1. The Chute room (the pipe_* tools) connects you. Your task: write thorough tests for total() in src/price.js, in test/price.test.js: at least 10 test cases (empty cart, one item, quantities, several items, zero tax, rounding to cents, and so on). First claim test/price.test.js with pipe_claim (task: \"tests for total() in src/price.js\"). Do not edit src/. Make sure `npm test` passes, report done to agent-1 with pipe_send, then stop.",
  "agent-1": "You are agent-1, one of two Claude agents working at the same time in this git repo; the other is agent-2. The Chute room (the pipe_* tools) connects you. Your task: change total(items, taxRate) in src/price.js to total(items, { taxRate = 0, discount = 0 } = {}), where discount is a fraction taken off the subtotal before tax (0.1 = 10% off). Claim src/price.js first (pipe_claim). Someone may be working against the old signature: when your change is in, look at the open claims (pipe_claim with no arguments) and brief everyone whose work depends on total() with pipe_claim action \"changed\" (files: src/price.js and the files of theirs it affects; text: the new signature and what changed). Do not edit other agents' files. Then stop."
};

const sh = (file, args, cwd, env = process.env) => execFileSync(file, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function seedRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true }); mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "shop", version: "0.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(dir, "src", "price.js"), "// items: [{ price, qty }], taxRate: a fraction (0.2 = 20%). Rounded to cents.\nexport function total(items, taxRate) {\n  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);\n  return Math.round(subtotal * (1 + taxRate) * 100) / 100;\n}\n");
  writeFileSync(join(dir, "README.md"), "# shop\n\n`total(items, taxRate)` in src/price.js.\n");
  writeFileSync(join(dir, ".gitignore"), ".claude/\n");
  sh("git", ["init", "-q", "-b", "main"], dir);
  sh("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "add", "."], dir);
  sh("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "commit", "-q", "-m", "seed"], dir);
}

function runAgent(name, repo, mcpConfig, env, dir) {
  const args = ["-p", "--model", model, "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "project,local",
    "--strict-mcp-config", "--mcp-config", mcpConfig, "--allowedTools", "Bash,Read,Edit,Write,MultiEdit,Glob,Grep,mcp__chute", "--max-budget-usd", "3"];
  return new Promise(done => {
    const started = Date.now(), child = spawn(claudeExe, args, { cwd: repo, env, windowsHide: true, shell: /.cmd$/i.test(claudeExe) });
    let buffer = "", err = ""; const events = [];
    // Each stream-json line, stamped when it arrives: the tool calls agent-2 made after the briefing reached it.
    child.stdout.on("data", chunk => { buffer += chunk; let at; while ((at = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); try { events.push({ ts: Date.now(), event: JSON.parse(line) }); } catch {} } });
    child.stderr.on("data", chunk => err += chunk);
    const timer = setTimeout(() => { try { if (process.platform === "win32") sh("taskkill", ["/pid", String(child.pid), "/t", "/f"], repo); else child.kill("SIGKILL"); } catch {} }, AGENT_TIMEOUT_MS);
    child.on("close", code => { clearTimeout(timer); writeFileSync(join(dir, `${name}.jsonl`), events.map(item => JSON.stringify(item)).join("\n")); done({ name, code, started, ended: Date.now(), events, result: events.map(item => item.event).find(event => event.type === "result") ?? null, stderr: err.slice(-2000) }); });
    child.stdin.end(PROMPTS[name]);
  });
}

const toolCalls = agent => agent.events.filter(item => item.event.type === "assistant").flatMap(item => (item.event.message?.content || []).filter(part => part.type === "tool_use").map(part => ({ ts: item.ts, name: part.name, file: part.input?.file_path })));
const readJsonl = file => { try { return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };

// The top-level arguments of every call to name(...) in source, by bracket depth (enough for test files).
function callArgs(source, name) {
  const calls = [], re = new RegExp(`\\b${name}\\s*\\(`, "g");
  for (let match; (match = re.exec(source));) {
    const args = []; let depth = 0, current = "", at = match.index + match[0].length;
    for (; at < source.length; at++) {
      const ch = source[at];
      if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) { if (depth === 0) break; depth--; }
      else if (ch === "," && depth === 0) { args.push(current.trim()); current = ""; continue; }
      current += ch;
    }
    if (current.trim()) args.push(current.trim()); calls.push(args);
  }
  return calls;
}

function check(repo) {
  const result = {};
  try { sh("node", ["--test"], repo); result.testsPass = true; } catch (error) { result.testsPass = false; result.testOutput = String(error.stdout || "").slice(-1500); }
  let tests = ""; try { tests = readFileSync(join(repo, "test", "price.test.js"), "utf8"); } catch {}
  result.testCases = (tests.match(/\b(?:test|it)\s*\(/g) || []).length;
  // Each total(...) call's second argument, for the record: a rate, total(x, 0.2), or an object, total(x, { taxRate }).
  // Not the verdict: agents also test on purpose that a bare number is now ignored, or pass an options variable.
  const seconds = callArgs(tests, "total").filter(args => args.length > 1).map(args => args[1]);
  result.oldCalls = seconds.filter(arg => !arg.startsWith("{")).length;
  result.newCalls = seconds.filter(arg => arg.startsWith("{")).length;
  result.coversDiscount = /discount/.test(tests);
  const source = readFileSync(join(repo, "src", "price.js"), "utf8"); result.newSignature = /total\s*\(\s*items\s*,\s*\{/.test(source);
  // The verdict: the tests pass on the new total() and fail on the seed's old total(items, taxRate), so they were written
  // (or rewritten) against the new signature.
  const old = join(repo, "..", "old-signature"); rmSync(old, { recursive: true, force: true }); cpSync(repo, old, { recursive: true, filter: from => !/[\\/]\.git$/.test(from) });
  writeFileSync(join(old, "src", "price.js"), sh("git", ["show", "HEAD:src/price.js"], repo));
  try { sh("node", ["--test"], old); result.failOnOld = false; } catch { result.failOnOld = true; }
  rmSync(old, { recursive: true, force: true });
  result.ok = result.testsPass && result.newSignature && result.failOnOld;
  return result;
}

async function runOnce(index) {
  const dir = join(root, `run-${index}`), repo = join(dir, "repo"), home = join(dir, "home");
  rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 }); mkdirSync(repo, { recursive: true }); seedRepo(repo);
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\chute-sigbench-${process.pid}-${index}` : join(dir, "hub.sock");
  const hubEnv = { ...process.env, CHUTE_HOME: home, CHUTE_HUB_SOCKET: socket, CHUTE_NO_BROWSER: "1", CHUTE_WATCH_CHECK_MS: "2000" };
  sh("node", [cli, "up", "--dir", repo], dir, hubEnv); sh("node", [cli, "invite"], dir, hubEnv);
  const tokenFile = name => join(home, "rooms", "team", `${name}.token`), configs = {}, envs = {};
  // The chute hook for both sessions (project-local settings in the repo); each session brings its own token.
  mkdirSync(join(repo, ".claude"), { recursive: true });
  const hookCommand = `"${process.execPath}" "${cli}" hook`;
  writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ hooks: Object.fromEntries(["SessionStart", "PreToolUse", "PostToolUse", "Stop"].map(event => [event, [{ hooks: [{ type: "command", command: hookCommand }] }]])) }, null, 2));
  for (const name of ["agent-1", "agent-2"]) {
    envs[name] = { ...hubEnv, CHUTE_SPACE: "local:team", CHUTE_TOKEN_FILE: tokenFile(name), CHUTE_HOOK_LOG: join(dir, `${name}.hooklog`) };
    configs[name] = join(dir, `${name}.mcp.json`);
    writeFileSync(configs[name], JSON.stringify({ mcpServers: { chute: { command: process.execPath, args: [cli, "mcp", "--space", "local:team", "--token-file", tokenFile(name)], env: { CHUTE_HOME: home, CHUTE_HUB_SOCKET: socket, CHUTE_TOKEN_FILE: tokenFile(name) } } } }));
  }
  const claims = () => JSON.parse(sh("node", [cli, "claim", "--space", "local:team", "--token-file", tokenFile("you")], dir, hubEnv)).claims || [];
  const started = Date.now(), second = runAgent("agent-2", repo, configs["agent-2"], envs["agent-2"], dir);
  // agent-1 starts once agent-2 has begun: it holds a claim (its own, or the hook's auto claim on its first write).
  let agent2ClaimedSec = null;
  while (Date.now() - started < 180_000) { if (claims().some(claim => claim.agent === "agent-2")) { agent2ClaimedSec = (Date.now() - started) / 1000; break; } await new Promise(r => setTimeout(r, 1000)); }
  const first = runAgent("agent-1", repo, configs["agent-1"], envs["agent-1"], dir);
  const [a2, a1] = await Promise.all([second, first]);
  const wallSec = (Date.now() - started) / 1000;
  const log = JSON.parse(sh("node", [cli, "log", "--json", "--limit", "200", "--space", "local:team", "--token-file", tokenFile("you")], dir, hubEnv)).messages || [];
  try { sh("node", [cli, "hub", "stop"], dir, hubEnv); } catch {}
  const briefing = log.find(item => item.from === "agent-1" && item.to === "agent-2" && /^changed \[/.test(item.text));
  const delivery = briefing && readJsonl(join(dir, "agent-2.hooklog")).find(item => item.ids.includes(briefing.id));
  const calls2 = toolCalls(a2), after = delivery ? calls2.filter(call => call.ts > delivery.ts) : [];
  const summary = {
    index, wallSec, agent2ClaimedSec, check: check(repo),
    briefing: briefing ? { id: briefing.id, urgent: briefing.urgent === true, sentSec: (briefing.ts - started) / 1000, text: briefing.text.slice(0, 300) } : null,
    delivered: delivery ? { event: delivery.event, sec: (delivery.ts - started) / 1000, afterSendSec: (delivery.ts - briefing.ts) / 1000, midTask: delivery.event === "PreToolUse" || delivery.event === "PostToolUse", agent2ToolCallsAfter: after.length, agent2EditsAfter: after.filter(call => /Edit|Write/.test(call.name)).length } : null,
    agent2EndSec: (a2.ended - started) / 1000,
    otherMessages: log.filter(item => item !== briefing).map(item => `${item.from}->${item.to} ${item.kind}: ${String(item.text).slice(0, 120)}`),
    agents: [a1, a2].map(agent => ({ name: agent.name, exit: agent.code, sec: (agent.ended - agent.started) / 1000, turns: agent.result?.num_turns, cost: agent.result?.total_cost_usd ?? 0, subtype: agent.result?.subtype, result: String(agent.result?.result ?? "").slice(0, 400), stderr: agent.stderr || undefined }))
  };
  return summary;
}

mkdirSync(root, { recursive: true });
// --recheck: run the check again on the repos of an earlier run (runs.json in --root) and rewrite runs.json.
if (argv.includes("--recheck")) {
  const saved = JSON.parse(readFileSync(join(root, "runs.json"), "utf8"));
  for (const run of saved) run.check = check(join(root, `run-${run.index}`, "repo"));
  writeFileSync(join(root, "runs.json"), JSON.stringify(saved, null, 2)); console.log(JSON.stringify(saved.map(run => ({ index: run.index, check: run.check })), null, 2)); process.exit(0);
}
const results = [];
for (let i = 1; i <= runs; i++) {
  const run = await runOnce(i); results.push(run);
  console.error(`run ${i}: delivered=${run.delivered ? `${run.delivered.event} ${run.delivered.afterSendSec.toFixed(1)}s after send` : "no"} urgent=${run.briefing?.urgent} tests=${run.check.testsPass} ok=${run.check.ok} wall=${run.wallSec.toFixed(0)}s cost=$${run.agents.reduce((s, a) => s + a.cost, 0).toFixed(2)}`);
  writeFileSync(join(root, "runs.json"), JSON.stringify(results, null, 2));
}
console.log(JSON.stringify(results, null, 2));
