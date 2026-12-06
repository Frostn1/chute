#!/usr/bin/env node
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RELEASE_PUBKEY_PEM, sha256, verifySigned } from "./release.mjs";

export const LAUNCHER_VERSION = 1;
const here = dirname(fileURLToPath(import.meta.url));
const bundledDir = resolve(here, "..", "app");
const rootPipe = resolve(here, "..", "pipe.mjs");

const readJson = (file, fallback = {}) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; } };
const atomicJson = (file, value) => { mkdirSync(dirname(file), { recursive: true }); const temp = `${file}.${process.pid}.tmp`; writeFileSync(temp, JSON.stringify(value, null, 2)); renameSync(temp, file); };
export const defaultState = channel => ({ current: null, previous: null, pending: null, channel, bad: {}, crashes: {}, reports: [] });

export function verifyDir(dir, { publicKey = RELEASE_PUBKEY_PEM, requireMarker = true, version } = {}) {
  if (requireMarker && !existsSync(join(dir, ".verified"))) throw new Error("missing .verified");
  const signed = readJson(join(dir, "release.json"), null), manifest = verifySigned(signed, { publicKey, type: "release" });
  if (version && manifest.version !== version) throw new Error("release version mismatch");
  const entry = join(dir, manifest.entry || "pipe.mjs");
  if (!existsSync(entry) || sha256(readFileSync(entry)) !== manifest.files?.[manifest.entry || "pipe.mjs"]) throw new Error("entry hash mismatch");
  return { manifest, entry };
}

export async function healthCheck(dir, version, args, { timeoutMs = 30000, spawnFn = spawn, health = null } = {}) {
  const keep = [];
  for (let i = 0; i < args.length; i++) if (["--space", "--token-file"].includes(args[i]) && args[i + 1]) keep.push(args[i], args[++i]);
  // No space on this command line (e.g. "pipe version"): use the space the app last connected to, so the check still covers connect + self-ping.
  if (!keep.includes("--space") && health?.space && health?.tokenFile && existsSync(health.tokenFile)) keep.splice(0, keep.length, "--space", health.space, "--token-file", health.tokenFile);
  return new Promise(resolveValue => {
    let stderr = "", stdout = "", done = false;
    const child = spawnFn(process.execPath, [join(dir, "pipe.mjs"), "selftest", ...keep], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HIVEWIRE_APP_VERSION: version } });
    child.stdout?.on("data", chunk => stdout = (stdout + chunk).slice(-4096));
    child.stderr?.on("data", chunk => stderr = (stderr + chunk).slice(-2048));
    const finish = result => { if (done) return; done = true; clearTimeout(timer); resolveValue(result); };
    child.once("error", error => finish({ ok: false, reason: error.message }));
    child.once("exit", code => finish(code === 0 && stdout.split(/\r?\n/).includes(`SELFTEST OK ${version}`) ? { ok: true } : { ok: false, reason: (stderr.split(/\r?\n/).find(line => /^\w*Error\b/.test(line.trim())) || stderr.trim().split(/\r?\n/).at(-1) || `selftest exited ${code}`).trim() }));
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, reason: "health check timed out" }); }, timeoutMs);
  });
}

function lock(file) {
  mkdirSync(dirname(file), { recursive: true });
  try { const fd = openSync(file, "wx"); writeFileSync(fd, `${process.pid} ${Date.now()}\n`); return () => { closeSync(fd); try { rmSync(file); } catch {} }; }
  catch { try { if (Date.now() - statSync(file).mtimeMs > 60000) { rmSync(file); return lock(file); } } catch {} return null; }
}

export async function chooseApp({ versionsDir, bundled = bundledDir, state, config, argv, publicKey = RELEASE_PUBKEY_PEM, healthTimeoutMs = 30000, spawnFn = spawn }) {
  let bundledRelease;
  try { bundledRelease = verifyDir(bundled, { publicKey, requireMarker: false }); } catch (error) { throw new Error(`bundled app verification failed: ${error.message}`); }
  const bundledVersion = bundledRelease.manifest.version, dirFor = version => version === bundledVersion ? bundled : join(versionsDir, version);
  const good = version => { try { return version === bundledVersion ? bundledRelease : verifyDir(dirFor(version), { publicKey, version }); } catch (error) { state.bad[version] = error.message; return null; } };
  if (config.updates !== "off" && !config.pin && state.pending && !state.bad[state.pending]) {
    const release = good(state.pending), unlock = release && lock(join(versionsDir, ".lock"));
    if (release && unlock) try {
      const from = state.current || bundledRelease.manifest.version, checked = await healthCheck(join(versionsDir, state.pending), state.pending, argv, { timeoutMs: healthTimeoutMs, spawnFn, health: state.health });
      if (checked.ok) { state.previous = state.current || bundledVersion; state.current = state.pending; state.pending = null; state.reports.push({ ts: Date.now(), kind: "updated", from, to: state.current, reason: "", reported: false }); }
      else { const failed = state.pending; state.bad[failed] = checked.reason; state.pending = null; state.reports.push({ ts: Date.now(), kind: "rollback", from: failed, to: state.current || bundledRelease.manifest.version, reason: checked.reason, reported: false }); }
    } finally { unlock(); }
  }
  if (config.pin) { const found = good(config.pin); if (found) return { dir: dirFor(config.pin), version: config.pin, ...found }; }
  if (config.updates !== "off" && state.current) { const found = good(state.current); if (found) return { dir: dirFor(state.current), version: state.current, ...found }; }
  if (config.updates !== "off" && state.previous) { const found = good(state.previous); if (found) return { dir: dirFor(state.previous), version: state.previous, ...found }; }
  return { dir: bundled, version: bundledRelease.manifest.version, ...bundledRelease };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const home = resolve(options.home || process.env.HIVEWIRE_HOME || join(process.env.USERPROFILE || process.env.HOME, ".hivewire")), versionsDir = join(home, "versions"), stateFile = join(versionsDir, "state.json");
  mkdirSync(versionsDir, { recursive: true });
  const fileConfig = readJson(join(home, "config.json")), config = { updates: process.env.HIVEWIRE_UPDATES || fileConfig.updates || "on", pin: process.env.HIVEWIRE_PIN || fileConfig.pin || null, channel: process.env.HIVEWIRE_CHANNEL || fileConfig.channel || "stable" };
  for (let i = 0; i < argv.length;) { if (argv[i] === "--no-update") { config.updates = "off"; argv.splice(i, 1); } else if (argv[i] === "--pin") { config.pin = argv[i + 1]; argv.splice(i, 2); } else i++; }
  const state = { ...defaultState(config.channel), ...readJson(stateFile), bad: readJson(stateFile).bad || {}, crashes: readJson(stateFile).crashes || {}, reports: readJson(stateFile).reports || [] }; state.channel = config.channel;
  const app = await chooseApp({ versionsDir, bundled: options.bundled || bundledDir, state, config, argv, publicKey: options.publicKey, healthTimeoutMs: options.healthTimeoutMs, spawnFn: options.spawnFn });
  atomicJson(stateFile, state);
  const bundledVersion = verifyDir(options.bundled || bundledDir, { publicKey: options.publicKey, requireMarker: false }).manifest.version;
  if (["version", "--version"].includes(argv[0])) { const value = { current: state.current, previous: state.previous, pending: state.pending, channel: state.channel, pin: config.pin, updates: config.updates, bundled: verifyDir(options.bundled || bundledDir, { publicKey: options.publicKey, requireMarker: false }).manifest.version, launcher: LAUNCHER_VERSION, report: state.reports.at(-1) || null }; return console.log(argv.includes("--json") ? JSON.stringify(value) : Object.entries(value).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("\n")); }
  const started = Date.now(), child = (options.spawnFn || spawn)(process.execPath, [app.entry, ...argv], { stdio: "inherit", env: { ...process.env, HIVEWIRE_LAUNCHER: rootPipe, HIVEWIRE_APP_VERSION: app.version, HIVEWIRE_APP_DIR: app.dir, HIVEWIRE_LAUNCHER_DIR: here } });
  let forwarded = null; for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { forwarded = signal; try { child.kill(signal); } catch {} });
  const result = await new Promise((resolveValue, reject) => { child.once("error", reject); child.once("exit", (code, signal) => resolveValue({ code, signal })); });
  // Re-read: the app's updater may have set `pending` while it ran; never write back a stale copy.
  const after = { ...defaultState(config.channel), ...readJson(stateFile) }; after.bad ||= {}; after.crashes ||= {}; after.reports ||= [];
  // Only long-lived commands count as crashes; "pipe who" with a bad flag exiting 1 is not a broken version.
  const longLived = ["mcp", "run", "hub", "worker"].includes(argv[0]);
  const quickBad = longLived && Date.now() - started < 20000 && (result.code !== 0 || (result.signal && result.signal !== forwarded));
  if (longLived) after.crashes[app.version] = quickBad ? (after.crashes[app.version] || 0) + 1 : 0;
  if (after.crashes[app.version] >= 3 && after.current === app.version) { after.bad[app.version] = "three quick crashes"; const from = after.current; after.current = after.previous; after.previous = null; after.crashes[app.version] = 0; after.reports.push({ ts: Date.now(), kind: "rollback", from, to: after.current || bundledVersion, reason: after.bad[from], reported: false }); }
  atomicJson(stateFile, after); process.exitCode = result.code ?? (result.signal ? 1 : 0);
}

if (pathToFileURL(process.argv[1] || "").href === import.meta.url) main().catch(error => { console.error(`pipe launcher: ${error.message}`); process.exitCode = 1; });
