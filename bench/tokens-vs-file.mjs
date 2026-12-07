#!/usr/bin/env node
// Tokens spent by 3 headless Claude agents (manager + 2 workers) doing the same small repo task, coordinating either
// through a shared STATUS.md (arm A, no MCP) or through a local Chute room (arm B, chute MCP only).
// Prompts are identical except the one coordination sentence. Both arms run with --strict-mcp-config and
// --setting-sources project,local so user MCP servers and hooks add nothing to either side.
// Usage: node bench/tokens-vs-file.mjs [--order ABBAAB] [--root <dir>] [--budget 8] [--claude <path to claude>]
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "pipe.mjs");
const argv = process.argv.slice(2), opt = (name, fallback) => { const at = argv.indexOf(name); return at < 0 ? fallback : argv[at + 1]; };
// The claude CLI from --claude, else the first one on PATH (claude.exe, then claude.cmd on Windows; claude elsewhere).
function findClaude() {
  const given = opt("--claude", process.env.CLAUDE_BIN); if (given) return resolve(given);
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const name of names) for (const dir of (process.env.PATH || process.env.Path || "").split(delimiter).filter(Boolean)) { const file = join(dir, name); if (existsSync(file)) return file; }
  throw new Error("claude not found on PATH; pass --claude <path>");
}
const claudeExe = findClaude();
const order = opt("--order", "ABBAAB"), root = resolve(opt("--root", join(cli, "..", "..", ".tokbench"))), budget = Number(opt("--budget", "8"));
const AGENT_TIMEOUT_MS = 10 * 60 * 1000;

const COORD = {
  A: "Coordinate through STATUS.md in the repo root: write your plan/claims/status there and read it to see others'.",
  B: "Coordinate through the Chute room (the pipe_* tools): post your plan/claims/status there and read it to see others'."
};
const TEAM = "a 3-agent team working at the same time in this git repo (agent-1 = manager, agent-2 and agent-3 = workers, each a separate Claude session in this same folder)";
const TASK = "add two functions to src/text.js, slugify(str) and truncate(str, max), each with tests in test/text.test.js, plus a README section describing both, then one git commit with all of it";
const prompt = (name, arm) => name === "agent-1"
  ? `You are agent-1, the manager of ${TEAM}. Team task: ${TASK}. Your job: assign slugify to agent-2 and truncate to agent-3, wait until both report done, then run \`npm test\`, fix anything broken, write the README section and make the commit. Do not write the functions yourself unless a worker fails. ${COORD[arm]} Stop when the commit is made.`
  : `You are ${name}, a worker in ${TEAM}. Team task: ${TASK}. The manager assigns each worker one function. Wait for your assignment, do only your part (the function and its tests; do not commit), make sure \`npm test\` passes, report done to the manager, then stop. Both workers edit the same two files, so claim before you edit and do not overwrite the other worker's changes. ${COORD[arm]}`;

const sh = (file, args, cwd, env = process.env) => execFileSync(file, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function seedRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true }); mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "textkit", version: "0.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(dir, "src", "text.js"), "export function capitalize(str) {\n  return str.charAt(0).toUpperCase() + str.slice(1);\n}\n");
  writeFileSync(join(dir, "test", "text.test.js"), "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { capitalize } from \"../src/text.js\";\n\ntest(\"capitalize\", () => {\n  assert.equal(capitalize(\"hello\"), \"Hello\");\n});\n");
  writeFileSync(join(dir, "README.md"), "# textkit\n\nSmall text helpers.\n\n## capitalize(str)\n\nUpper-cases the first character.\n");
  sh("git", ["init", "-q", "-b", "main"], dir);
  sh("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "add", "."], dir);
  sh("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "commit", "-q", "-m", "seed"], dir);
  sh("git", ["config", "user.name", "bench"], dir); sh("git", ["config", "user.email", "bench@example.invalid"], dir);
}

function runAgent(name, arm, repo, mcpConfig, env, dir) {
  const args = ["-p", "--model", "sonnet", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "project,local",
    "--strict-mcp-config", "--mcp-config", mcpConfig, "--allowedTools", "Bash,Read,Edit,Write,Glob,Grep,mcp__chute", "--max-budget-usd", "1.5"];
  return new Promise(done => {
    const started = Date.now(), child = spawn(claudeExe, args, { cwd: repo, env, windowsHide: true, shell: /.cmd$/i.test(claudeExe) });
    let out = "", err = "";
    child.stdout.on("data", chunk => out += chunk); child.stderr.on("data", chunk => err += chunk);
    const timer = setTimeout(() => { try { if (process.platform === "win32") sh("taskkill", ["/pid", String(child.pid), "/t", "/f"], repo); else child.kill("SIGKILL"); } catch {} }, AGENT_TIMEOUT_MS);
    child.on("close", code => { clearTimeout(timer); writeFileSync(join(dir, `${name}.jsonl`), out); let json = null; try { json = out.trim().split("\n").map(line => JSON.parse(line)).find(event => event.type === "result") ?? null; } catch {} done({ name, code, ms: Date.now() - started, json, stderr: err.slice(-2000), stdoutTail: json ? undefined : out.slice(-2000) }); });
    child.stdin.end(prompt(name, arm));
  });
}

function tokens(json) {
  const sum = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 };
  for (const model of Object.values(json?.modelUsage || {})) {
    sum.input += model.inputTokens || 0; sum.cacheRead += model.cacheReadInputTokens || 0;
    sum.cacheCreation += model.cacheCreationInputTokens || 0; sum.output += model.outputTokens || 0;
  }
  return { ...sum, total: sum.input + sum.cacheRead + sum.cacheCreation + sum.output };
}

function check(repo) {
  const result = {};
  try { sh("node", ["--test"], repo); result.testsPass = true; } catch { result.testsPass = false; }
  const probe = "const m = await import(process.argv[1]); console.log(JSON.stringify({ slugify: typeof m.slugify, truncate: typeof m.truncate, capitalize: typeof m.capitalize, slug: typeof m.slugify === 'function' ? m.slugify('Hello World!') : null }));";
  try { Object.assign(result, JSON.parse(sh("node", ["--input-type=module", "-e", probe, "file:///" + join(repo, "src", "text.js").replace(/\\/g, "/")], repo))); } catch (error) { result.importError = String(error.message).slice(0, 300); }
  const testFile = readFileSync(join(repo, "test", "text.test.js"), "utf8"), readme = readFileSync(join(repo, "README.md"), "utf8");
  result.testsCoverBoth = /slugify/.test(testFile) && /truncate/.test(testFile) && /capitalize/.test(testFile);
  result.readmeCoversBoth = /slugify/.test(readme) && /truncate/.test(readme);
  result.commits = Number(sh("git", ["rev-list", "--count", "HEAD"], repo).trim()) - 1;
  const committed = result.commits > 0 ? sh("git", ["show", "HEAD:src/text.js"], repo) : "";
  result.commitHasBoth = /function\s+slugify|slugify\s*=/.test(committed) && /function\s+truncate|truncate\s*=/.test(committed) && /capitalize/.test(committed);
  result.dirty = sh("git", ["status", "--porcelain"], repo).trim().split("\n").filter(Boolean);
  result.ok = result.testsPass && result.slugify === "function" && result.truncate === "function" && result.capitalize === "function"
    && result.testsCoverBoth && result.readmeCoversBoth && result.commits >= 1 && result.commitHasBoth;
  return result;
}

async function runOnce(index, arm) {
  const dir = join(root, `run-${index}-${arm}`), repo = join(dir, "repo"), home = join(dir, "home");
  rmSync(dir, { recursive: true, force: true }); mkdirSync(repo, { recursive: true }); seedRepo(repo);
  const socket = "\\\\.\\pipe\\chute-tokbench-" + process.pid + "-" + index;
  const hubEnv = { ...process.env, CHUTE_HOME: home, CHUTE_HUB_SOCKET: socket, CHUTE_NO_BROWSER: "1" };
  const names = ["agent-1", "agent-2", "agent-3"], configs = {};
  if (arm === "B") {
    sh("node", [cli, "up"], dir, hubEnv); sh("node", [cli, "invite"], dir, hubEnv); sh("node", [cli, "invite"], dir, hubEnv);
    for (const name of names) {
      const tokenFile = join(home, "rooms", "team", `${name}.token`);
      configs[name] = join(dir, `${name}.mcp.json`);
      writeFileSync(configs[name], JSON.stringify({ mcpServers: { chute: { command: process.execPath, args: [cli, "mcp", "--space", "local:team", "--token-file", tokenFile], env: { CHUTE_HOME: home, CHUTE_HUB_SOCKET: socket, CHUTE_TOKEN_FILE: tokenFile } } } }));
    }
  } else {
    for (const name of names) { configs[name] = join(dir, "empty.mcp.json"); writeFileSync(configs[name], JSON.stringify({ mcpServers: {} })); }
  }
  const started = Date.now();
  const agents = await Promise.all(names.map(name => runAgent(name, arm, repo, configs[name], arm === "B" ? hubEnv : process.env, dir)));
  const wallSec = (Date.now() - started) / 1000;
  if (arm === "B") { try { sh("node", [cli, "hub", "stop"], dir, hubEnv); } catch {} }
  const perAgent = agents.map(agent => ({ name: agent.name, exit: agent.code, sec: agent.ms / 1000, cost: agent.json?.total_cost_usd ?? 0, turns: agent.json?.num_turns, isError: agent.json?.is_error, subtype: agent.json?.subtype, tokens: tokens(agent.json), result: String(agent.json?.result ?? "").slice(0, 600), stderr: agent.stderr || undefined, stdoutTail: agent.stdoutTail }));
  const total = perAgent.reduce((acc, agent) => { for (const key of Object.keys(acc.tokens)) acc.tokens[key] += agent.tokens[key]; acc.cost += agent.cost; return acc; }, { tokens: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0, total: 0 }, cost: 0 });
  let statusMd = null; try { statusMd = readFileSync(join(repo, "STATUS.md"), "utf8"); } catch {}
  return { index, arm, wallSec, totalTokens: total.tokens, costUsd: Number(total.cost.toFixed(4)), check: check(repo), perAgent, statusMdChars: statusMd?.length ?? 0 };
}

mkdirSync(root, { recursive: true });
const runs = []; let spent = 0;
for (const [i, arm] of [...order].entries()) {
  if (spent > budget - 1.5) { console.error(`stopping: spent $${spent.toFixed(2)} of $${budget}`); break; }
  const run = await runOnce(i + 1, arm); runs.push(run); spent += run.costUsd;
  console.error(`run ${run.index} ${arm}: ${run.totalTokens.total} tokens, $${run.costUsd}, ${run.wallSec.toFixed(0)} s, ok=${run.check.ok}`);
  writeFileSync(join(root, "runs.json"), JSON.stringify(runs, null, 2));
}
console.log(JSON.stringify(runs, null, 2));
