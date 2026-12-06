#!/usr/bin/env node
// Local hub vs file-based handoff. See bench/README.md.
//   node bench/run.mjs                 full run (5 runs per config, ~45 min)
//   node bench/run.mjs --quick         smoke run (1 run, 200 messages, ~3 min)
// Options: --runs N --messages N --agents 2,4 --patterns seq,burst --transports poll250,poll1000,poll2000,watch,hub
//          --before-root DIR --idle-sec N --warm N --gap-ms N --seed N --out DIR
import { fork, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { plan } from "./lib/messages.mjs";
import { calibrate, osCounters, stopCounters } from "./lib/oscounters.mjs";
import { renderMarkdown, summarize } from "./lib/report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..");
const instrument = pathToFileURL(path.join(here, "lib", "instrument.mjs")).href;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const argv = process.argv.slice(2), flag = name => argv.includes(`--${name}`);
const opt = (name, fallback) => { const at = argv.indexOf(`--${name}`); return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith("--") ? argv[at + 1] : fallback; };
const quick = flag("quick");
const beforeRootArg = opt("before-root", null), beforeRoot = beforeRootArg ? path.resolve(beforeRootArg) : null;
const defaultTransports = quick
  ? "poll250,poll1000,watch,hub,hub-full"
  : `poll250,poll1000,poll2000,watch,hub,hub-full${beforeRoot ? ",hub-before,hub-normal" : ""}`;
const redactPath = value => {
  if (!value) return value;
  const replace = (text, part, placeholder) => part ? text.replace(new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"), placeholder) : text;
  return replace(replace(value, os.tmpdir(), "<tmp>"), os.userInfo().username, "<user>");
};
const gitCommit = codeRoot => {
  try { return execFileSync("git", ["-C", codeRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8", windowsHide: true }).trim(); } catch {
    const file = path.join(codeRoot, ".bench-commit");
    if (codeRoot === beforeRoot && existsSync(file)) return readFileSync(file, "utf8").trim() || null;
    return null;
  }
};
const settings = {
  runs: Number(opt("runs", quick ? 1 : 5)),
  messages: Number(opt("messages", quick ? 200 : 1000)),
  agents: opt("agents", "2,4").split(",").map(Number),
  patterns: opt("patterns", "seq,burst").split(","),
  transports: opt("transports", defaultTransports).split(","),
  idleSec: Number(opt("idle-sec", quick ? 3 : 10)),
  warm: Number(opt("warm", 20)),
  gapMs: Number(opt("gap-ms", 20)),
  seed: Number(opt("seed", 42)),
  beforeRoot: redactPath(beforeRootArg),
};
if (!beforeRoot && settings.transports.some(name => name === "hub-before" || name === "hub-normal")) throw new Error("hub-before and hub-normal require --before-root DIR");
settings.hubCommits = Object.fromEntries([...new Set(settings.transports.filter(name => name.startsWith("hub")))].flatMap(name => {
  const commit = gitCommit(name === "hub-before" || name === "hub-normal" ? beforeRoot : root);
  return commit ? [[name, commit]] : [];
}));
const outDir = path.resolve(opt("out", path.join(here, "results")));
const partialFile = path.join(os.tmpdir(), "hivewire-bench-partial.json");
console.log(`partial results: ${partialFile}`);

function transportSpec(name) {
  if (name === "hub") return { kind: "hub", label: "hub (default: synchronous=NORMAL, batched, deliver-first)" };
  if (name === "hub-full") return { kind: "hub", full: true, label: "hub, durability=full (synchronous=FULL, batched, deliver-first)" };
  if (name === "hub-before") return { kind: "hub", before: true, label: "before the fix: hub (synchronous=FULL, ~4 commits per message)" };
  if (name === "hub-normal") return { kind: "hub", before: true, whatIf: "sync-normal", label: "before the fix: what-if hub with synchronous=NORMAL" };
  if (name === "watch") return { kind: "watch", label: "file + fs.watch" };
  const m = /^poll(\d+)$/.exec(name); if (!m) throw new Error(`unknown transport ${name}`);
  return { kind: "poll", intervalMs: Number(m[1]), label: `file + poll ${m[1]} ms` };
}

function machine() {
  const info = { platform: process.platform, arch: process.arch, os: `${os.type()} ${os.release()} (${os.version()})`, cpu: os.cpus()[0]?.model?.trim(), logicalCores: os.cpus().length, memGB: Math.round(os.totalmem() / 2 ** 30), node: process.version };
  if (process.platform === "win32") {
    const ps = cmd => { try { return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, encoding: "utf8", timeout: 20_000 }).trim(); } catch { return null; } };
    info.disk = ps("(Get-PhysicalDisk | ForEach-Object { $_.FriendlyName + ' ' + $_.BusType + ' ' + $_.MediaType }) -join '; '");
    info.defenderRealtime = ps("(Get-MpComputerStatus).RealTimeProtectionEnabled");
    info.powerPlan = ps("(powercfg /getactivescheme) -replace '^.*\\((.*)\\).*$','$1'");
  }
  return info;
}

const canConnect = socket => new Promise(resolve => { const c = net.createConnection(socket); c.once("connect", () => { c.destroy(); resolve(true); }); c.once("error", () => resolve(false)); });

function waitEvent(children, ev, timeoutMs, label) {
  return Promise.all(children.map(child => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.off("message", on); reject(new Error(`${label}: timed out waiting for ${ev} from pid ${child.pid}`)); }, timeoutMs);
    const on = m => { if (m?.ev === "error") { clearTimeout(timer); child.off("message", on); reject(new Error(m.error)); } else if (m?.ev === ev) { clearTimeout(timer); child.off("message", on); resolve(m); } };
    child.on("message", on);
  })));
}
const mark = (procs, label) => Promise.all(procs.map(p => new Promise(resolve => { const on = m => { if (m?.bench === "marked" && m.label === label) { p.off("message", on); resolve(); } }; p.on("message", on); p.send({ bench: "mark", label }); })));
const counters = procs => Promise.all(procs.map(p => new Promise(resolve => { const on = m => { if (m?.bench === "counters") { p.off("message", on); resolve(m.marks); } }; p.on("message", on); p.send({ bench: "report-counters" }); })));
const kill = async child => { if (child.exitCode != null || child.signalCode) return; child.kill(); await Promise.race([new Promise(r => child.once("exit", r)), sleep(3000)]); };

async function runOne({ transport, agents, pattern, idle, run }) {
  const spec = transportSpec(transport), dir = mkdtempSync(path.join(os.tmpdir(), "hivewire-bench-"));
  const msgs = plan({ agents, messages: settings.messages, seed: settings.seed, gapMs: settings.gapMs }), warm = plan({ agents, messages: settings.warm * agents, seed: settings.seed + 1, gapMs: 5 });
  const env = { ...process.env }; delete env.HIVEWIRE_NO_MAIN; delete env.HIVEWIRE_HUB_SYNC;
  let hub = null; const children = [], stderr = new Map();
  const capture = child => { let s = ""; child.stderr?.on("data", d => { s += d; if (s.length > 20_000) s = s.slice(-20_000); }); stderr.set(child, () => s); };
  const space = "http://127.0.0.1:9/space/bench"; // nothing listens on port 9: the hub runs offline, all traffic stays local
  try {
    if (spec.kind === "hub") {
      const codeRoot = spec.before ? beforeRoot : root;
      const home = path.join(dir, "home"), socket = process.platform === "win32" ? `\\\\.\\pipe\\hivewire-bench-${randomUUID()}` : path.join(dir, "hub.sock");
      mkdirSync(home, { recursive: true });
      Object.assign(env, { HIVEWIRE_HOME: home, HIVEWIRE_HUB: "on", HIVEWIRE_HUB_SOCKET: socket });
      const hubArgs = ["--import", instrument, ...(spec.whatIf ? ["--import", pathToFileURL(path.join(here, "lib", "whatif-sync-normal.mjs")).href] : [])];
      const hubEnv = { ...env }; if (spec.full) hubEnv.HIVEWIRE_HUB_SYNC = "full";
      hub = fork(path.join(codeRoot, "pipe.mjs"), ["hub", "--idle-exit-sec", "0"], { cwd: codeRoot, env: hubEnv, execArgv: hubArgs, stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true }); hub.on("error", () => {}); capture(hub);
      const end = Date.now() + 10_000; while (!await canConnect(socket)) { if (hub.exitCode != null) throw new Error(`hub exited: ${stderr.get(hub)()}`); if (Date.now() > end) throw new Error("hub did not start"); await sleep(50); }
      // Register the members directly as verified (no cloud to verify against) and as non-agent kind,
      // so the hub's per-agent rate guard (6 msgs / 10 s) does not reject bench traffic. Same code path otherwise.
      const { DatabaseSync } = await import("node:sqlite");
      // The hub listens before it creates its tables. It writes hub.pid right after the schema exists, so wait
      // for that file and never open the database early (an early open can make the hub's WAL switch fail as "locked").
      const dbFile = path.join(home, "hub", "hub.db"), pidFile = path.join(home, "hub", "hub.pid");
      for (const end = Date.now() + 20_000; !existsSync(pidFile); await sleep(25)) { if (hub.exitCode != null) throw new Error(`hub exited: ${stderr.get(hub)()}`); if (Date.now() > end) throw new Error(`hub schema not created: ${stderr.get(hub)()}`); }
      const db = new DatabaseSync(dbFile); db.exec("PRAGMA busy_timeout=5000");
      for (const name of msgs.names) { const token = `bench_${name}`; db.prepare("INSERT INTO members(space,token_hash,token,name,kind,verified,last_attach) VALUES(?,?,?,?,?,1,?)").run(space, createHash("sha256").update(token).digest("hex"), token, name, "human", Date.now()); }
      db.close();
    } else for (const name of msgs.names) writeFileSync(path.join(dir, `${name}.inbox.jsonl`), "");
    for (const name of msgs.names) {
      const child = fork(path.join(here, "lib", "agent.mjs"), [], { cwd: root, env, execArgv: ["--import", instrument], stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true }); capture(child);
      children.push(child); child.on("error", () => {});
      const busRoot = spec.before ? beforeRoot : root;
      child.send({ cmd: "init", name, names: msgs.names, transport: spec, dir, space, token: `bench_${name}`, busModule: pathToFileURL(path.join(busRoot, "lib", "bus.mjs")).href,
        warm: warm.list.filter(m => m.from === name), main: msgs.list.filter(m => m.from === name),
        expect: { w: warm.list.filter(m => m.to === name).length, m: msgs.list.filter(m => m.to === name).length } });
    }
    const procs = hub ? [hub, ...children] : children;
    await waitEvent(children, "ready", 20_000, "init");
    const warmDone = waitEvent(children, "warm-done", 30_000, "warmup"); for (const c of children) c.send({ cmd: "warmup" }); await warmDone; await sleep(300);
    const os0 = {}, os1 = {}, pids = procs.map(p => p.pid);
    if (idle) { await mark(procs, "idle0"); os0.idle = await osCounters(pids); await sleep(settings.idleSec * 1000); await mark(procs, "idle1"); os1.idle = await osCounters(pids); }
    await mark(procs, "a0"); os0.active = await osCounters(pids);
    const t0 = process.hrtime.bigint();
    const sentAll = waitEvent(children, "sent", 600_000, "send");
    const doneAll = waitEvent(children, "recv-done", 600_000, "receive").then(() => "done", error => `error: ${error.message}`);
    for (const c of children) c.send({ cmd: "start", pattern });
    await sentAll; const tSent = process.hrtime.bigint();
    const drainMs = Math.max(10_000, 5 * (spec.intervalMs || 0));
    const outcome = await Promise.race([doneAll, sleep(drainMs).then(() => "timeout")]);
    const t1 = process.hrtime.bigint();
    await mark(procs, "a1"); os1.active = await osCounters(pids);
    const marks = await counters(procs);
    const reports = await Promise.all(children.map(c => new Promise(resolve => { const on = m => { if (m?.ev === "report") { c.off("message", on); resolve(m); } }; c.on("message", on); c.send({ cmd: "report" }); })));
    const roles = procs.map((p, i) => ({ role: p === hub ? "hub" : "agent", pid: p.pid, marks: marks[i] }));
    return { transport, label: spec.label, agents, pattern, run, outcome, activeMs: Number(t1 - t0) / 1e6, sendMs: Number(tSent - t0) / 1e6, expected: settings.messages, reports, roles, os0, os1 };
  } catch (error) {
    const logs = [...stderr.values()].map(f => f()).filter(Boolean).join("\n---\n");
    throw new Error(`${transport} agents=${agents} ${pattern} run ${run}: ${error.message}\n${logs}`);
  } finally {
    for (const c of children) { if (c.connected) c.send({ cmd: "stop" }, () => {}); }
    await sleep(150);
    await Promise.all([...children, ...(hub ? [hub] : [])].map(kill));
    for (let i = 0; i < 20; i++) { try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(250); } }
  }
}

const configs = [];
for (const transport of settings.transports) for (const agents of settings.agents) for (const pattern of settings.patterns) configs.push({ transport, agents, pattern, idle: pattern === "seq" });
const info = machine(); info.cycleCalibration = await calibrate(); const started = new Date().toISOString(), results = [];
console.log(`hivewire bench: ${configs.length} configs x ${settings.runs} runs, ${settings.messages} messages each`);
console.log(JSON.stringify(info));
for (let run = 1; run <= settings.runs; run++) {
  // Shuffle the config order per run (seeded) so slow drift on the machine does not favour one transport.
  let s = settings.seed + run; const rand = () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const order = configs.map(c => [rand(), c]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  for (const config of order) {
    // A setup failure (before anything is measured) is retried once with a fresh directory; a second failure stops the bench.
    let r; try { r = await runOne({ ...config, run }); } catch (error) { console.error(`retrying after setup error: ${error.message.split("\n")[0]}`); r = await runOne({ ...config, run }); r.retried = true; }
    results.push(r);
    writeFileSync(partialFile, JSON.stringify({ started, machine: info, settings, results }) + "\n");
    const one = summarize([r])[0];
    console.log(`run ${run} ${config.transport.padEnd(8)} agents=${config.agents} ${config.pattern.padEnd(5)} p50=${one.p50.median.toFixed(2)}ms p95=${one.p95.median.toFixed(2)}ms p99=${one.p99.median.toFixed(2)}ms lost=${one.lost.max} dup=${one.dup.max} partial=${one.partial.max} ${r.outcome}`);
  }
}
stopCounters();
mkdirSync(outDir, { recursive: true });
const stamp = started.replace(/[:.]/g, "-").slice(0, 19), base = path.join(outDir, `${stamp}-${process.platform}-node${process.versions.node.split(".")[0]}${quick ? "-quick" : ""}`);
const raw = { started, finished: new Date().toISOString(), machine: info, settings, results };
writeFileSync(base + ".json", JSON.stringify(raw) + "\n");
writeFileSync(base + ".md", renderMarkdown(raw));
console.log(`\nwrote ${path.relative(root, base)}.json and .md\n`);
console.log(renderMarkdown(raw));
