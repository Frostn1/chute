#!/usr/bin/env node
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectSpace, http, admin } from "./lib/bus.mjs";
import { digest, formatForAgent, isHeld, parseDirectives, ROOM_RULES } from "./lib/format.mjs";
import { checkNeeds, loadMod } from "./lib/mods.mjs";
import { DEFAULT_HOST, getAccess, pipeHome, readConfig, readCredentials, requireHost, writeConfig } from "./lib/creds.mjs";
import { deviceLogin, jsonRequest, projectApi } from "./lib/project.mjs";
import { age, formatEnvelope, formatInbox, formatWho, oneLine } from "./lib/cli-format.mjs";
import { bearerProtocols, wsUrl } from "./lib/bus.mjs";

export async function main(argv) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error(`Node 22.13 or newer is required (the local hub uses node:sqlite); this is Node ${process.versions.node}`);
  const hubAt = argv.indexOf("--hub");
  if (hubAt >= 0) { const mode = argv[hubAt + 1]; if (!mode) throw new Error("--hub requires off, auto, or on"); process.env.CHUTE_HUB = mode; argv.splice(hubAt, 2); }
  const command = argv.shift();
  if (!command || command === "help" || command === "--help" || command === "-h") return printHelp();
  if (argv.includes("--help") || argv.includes("-h")) return printCommandHelp(command === "hooks" || command === "token" || command === "subs" || command === "admin" ? `${command} ${argv.find(item => !item.startsWith("-")) || ""}`.trim() : command);
  if (command === "--version" || command === "-v") return console.log(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version);
  if (command === "demo") { const { runDemo } = await import("./lib/demo.mjs"); await runDemo({ keep: argv.includes("--keep") }); return; }
  if (command === "run") return run(parse(argv));
  if (command === "send") return sendCommand(await roomDefaults(parse(argv)));
  if (command === "ask") return askCommand(await roomDefaults(parse(argv)));
  if (command === "log") return logCommand(await roomDefaults(parse(argv)));
  if (command === "tail") return tailCommand(await roomDefaults(parse(argv)));
  if (command === "view") { const args = await roomDefaults(parse(argv)); requireArgs(args, ["space", "token-file"]); const result = await http({ url: args.space, token: tokenFrom(spaceTokenFile(args)), method: "POST", path: "view" }); return console.log(`${new URL(args.space).origin}${result.path}  (works once, within ${result.expires_in / 60} minutes)`); }
  if (command === "inbox") return inboxCommand(await roomDefaults(parse(argv)));
  if (command === "who") return whoCommand(await roomDefaults(parse(argv)));
  if (command === "subs") { const action = argv.shift(); return subsCommand(action, await roomDefaults(parse(argv))); }
  if (command === "worker") return workerCommand(parse(argv));
  if (command === "claim") return claimCommand(await roomDefaults(parse(argv)));
  if (command === "login") return loginCommand(parse(argv));
  if (command === "join") return joinCommand(parse(argv));
  if (command === "up") return upCommand(parse(argv));
  if (command === "watch") return watchCommand(parse(argv));
  if (command === "invite") { const args = parse(argv); return args._[0] || args.project ? inviteCommand(args) : roomInviteCommand(args); }
  if (command === "projects") return projectsCommand(parse(argv));
  if (command === "members") return membersCommand(parse(argv));
  if (command === "revoke") return revokeCommand(parse(argv));
  if (command === "leave") return leaveCommand(parse(argv));
  if (command === "share") return shareCommand(parse(argv));
  if (command === "token" && argv.shift() === "create") return tokenCreateCommand(parse(argv));
  if (command === "hook") { const { runHook } = await import("./hooks/pipe-hook.mjs"); return runHook(parse(argv)); }
  if (command === "hooks" && argv.shift() === "install") return hooksInstallCommand(parse(argv));
  if (command === "admin") return adminCommand(argv.shift(), parse(argv));
  if (command === "mcp") { const module = await import("./adapters/mcp/server.mjs"); return module.main(argv); }
  if (command === "hub") return hubCommand(argv);
  if (command === "selftest") return selftestCommand(parse(argv));
  if (command === "release" || command === "notes") { const module = await import("./lib/publish.mjs"); return module.publishMain(command, argv); }
  throw new Error(`unknown command ${command}; run "chute help"`);
}

async function run(args) {
  requireArgs(args, ["mod", "agent", "space", "token-file", "brief"]);
  const token = tokenFrom(args["token-file"]), cwd = resolve(args.cwd || process.cwd());
  const briefText = readFileSync(resolve(args.brief), "utf8");
  const transcript = args.transcript ? resolve(args.transcript) : null;
  if (transcript) mkdirSync(dirname(transcript), { recursive: true });
  const log = (kind, data = {}) => { if (transcript) appendFileSync(transcript, JSON.stringify({ ts: Date.now(), kind, ...data }) + "\n"); };
  const loaded = await loadMod(args.mod, { adaptersDir: resolve(dirname(fileURLToPath(import.meta.url)), "adapters") });
  const missing = await checkNeeds(loaded.manifest); if (missing.length) console.error(`warning: missing executables: ${missing.join(", ")}`);
  const initial = await http({ url: args.space, token, path: "who" });
  let members = initial.members || [], started = false, stopping = false, statusText = "", lastPresenceStatus, idleSince = null;
  log("presence", { members });
  const options = Object.fromEntries((args.opt || []).map(value => { const at = value.indexOf("="); if (at < 1) throw new Error(`invalid --opt ${value}; expected k=v`); return [value.slice(0, at), value.slice(at + 1)]; }));
  const provider = options.provider || loaded.manifest.provider;
  if (args.fresh) { const inbox = await http({ url: args.space, token, path: "inbox" }); const ids = (inbox.messages || []).map(message => message.id); if (ids.length) { await http({ url: args.space, token, method: "POST", path: "ack", body: { ids } }); log("ack-sent", { ids, fresh: true }); } }
  const outbound = async message => {
    log("send", { message });
    try { const envelope = await bus.send(message); if (envelope.status === "dropped") console.log(`[rejected] ${envelope.reason}`); else console.log(`[send] #${envelope.id} ${envelope.kind} ${args.agent}->${envelope.to}`); log("sent", { envelope }); return envelope; }
    catch (error) { console.log(`[rejected] ${error.reason || error.message}`); log("rejected", { reason: error.reason || error.message, detail: error.detail }); throw error; }
  };
  const directiveStream = createDirectiveStream(message => void outbound(message).catch(() => {}));
  const rules = ROOM_RULES(args.agent, members);
  // space/tokenFile/pipeCli let a mod attach the pipe's own MCP server (pipe.mjs mcp) to its agent.
  const ctx = { agent: args.agent, brief: briefText + "\n\n" + rules, task: briefText, rules, space: args.space, tokenFile: resolve(args["token-file"]), pipeCli: process.env.CHUTE_LAUNCHER || fileURLToPath(import.meta.url), cwd, options, log: (kind, data = {}) => log("mod-event", { event: kind, data }), emit(text) { text = String(text); log("output", { text }); if (args["print-output"]) for (const line of text.split(/\r?\n/)) console.log(`[out] ${line}`); directiveStream(text); }, send: message => { const sent = outbound(message); sent.catch(() => {}); return sent; }, format: formatForAgent, setStatus(text) { statusText = String(text); } };
  const mod = loaded.create(ctx);
  if (!mod || typeof mod.start !== "function" || typeof mod.deliver !== "function") throw new Error(`Mod ${args.mod} create(ctx) must return start() and deliver()`);
  const deliveryQueue = [], failedDeliveries = new Map(), held = []; let delivering = false, deliveryInFlight = 0, connectedOnce = false;
  // Unanswered-question reminder: busy agents sometimes read a question and carry on with their task.
  // If no reply (reply_to = the question id, sent by any path: text line or MCP tool) arrives within
  // --opt remindAfterMs (default 40000, 0 = off), the runner re-delivers the question once, marked as a reminder.
  const openQuestions = new Map(), remindAfterMs = Number(options.remindAfterMs ?? 40000);
  const remindTimer = setInterval(() => { if (!remindAfterMs || !started || stopping) return; for (const [id, item] of openQuestions) if (Date.now() - item.at > remindAfterMs) { openQuestions.delete(id); const env = { ...item.env, reminder: true, text: `REMINDER: you have not answered this question yet. Answer it now (reply_to ${id}), then continue.\n${item.env.text}` }; console.log(`[remind] #${id}`); log("reminder", { id }); deliveryInFlight++; Promise.resolve().then(() => mod.deliver(env)).catch(error => log("error", { where: "remind", id, error: error.message })).finally(() => { deliveryInFlight--; }); } }, 5000);
  const pump = async () => {
    if (!started || delivering || stopping) return; delivering = true;
    try { while (deliveryQueue.length && !stopping) { deliveryQueue.sort((a, b) => a.id - b.id); const env = deliveryQueue.shift(); idleSince = null; if (isHeld(env) && mod.status?.().busy) { held.push(env); continue; } console.log(args["print-output"] ? `[deliver] #${env.id} ${env.kind} ${env.from}->${args.agent}: ${oneLine(env.text, 200)}` : `[deliver] #${env.id} ${env.kind} ${env.from}->${args.agent}`); log("delivery", { envelope: env }); // Hand every message to the mod right away, in id order; ack each one when its own deliver() resolves.
      deliveryInFlight++; Promise.resolve().then(() => mod.deliver(env)).then(() => { failedDeliveries.delete(env.id); log("delivered", { id: env.id }); console.log(`[delivered] #${env.id}`); bus.ack([env.id]); log("ack-sent", { ids: [env.id] }); if (env.kind === "question" && !env.reminder) openQuestions.set(env.id, { env, at: Date.now() }); }, error => { failedDeliveries.set(env.id, env); log("error", { where: "deliver", id: env.id, error: error.message }); }).finally(() => { deliveryInFlight--; }); } }
    finally { delivering = false; }
  };
  let noteId = -1, updater;
  const bus = connectSpace({ url: args.space, token, agent: args.agent, tokenFile: resolve(args["token-file"]), provider, account: args.account || "", onOpen() { if (connectedOnce) { deliveryQueue.push(...failedDeliveries.values()); void pump(); } connectedOnce = true; }, onMsg(env) { deliveryQueue.push(env); void pump(); }, onFrame(frame) { updater?.onFrame(frame); if (frame.type === "notes") import("./lib/release.mjs").then(({ verifySigned }) => { const note = verifySigned(frame.signed, { type: "notes" }); if (new URL(args.space).pathname.split("/").filter(Boolean).at(-1) === note.space) void mod.deliver({ type: "msg", id: noteId--, from: "pipe", to: args.agent, kind: "correction", text: `Room notes v${note.version} changed:\n${note.text}` }); }).catch(() => {}); }, onEnvelope(env) { if (env.from === args.agent && env.reply_to != null && openQuestions.delete(env.reply_to)) log("answered", { id: env.reply_to, by: env.id }); }, onPresence(value) { members = value; log("presence", { members: value }); }, onRejected(frame) { log("rejected", frame); }, onAck(frame) { log("mod-event", { event: "ack", data: frame }); } });
  updater = await import("./lib/updater.mjs").then(module => module.startUpdater({ space: args.space, token, tokenFile: args["token-file"], bus }));
  await waitFor(() => bus.me, 10000, "space hello");
  if (bus.me !== args.agent) { bus.close(); throw new Error(`--agent ${args.agent} does not match token member ${bus.me}`); }
  await mod.start(); started = true; void pump();
  const updatePresence = () => { const state = mod.status?.() || {}; const busy = state.exited === true ? false : state.busy === true; const value = statusText || `${busy ? "busy" : "idle"}${state.note ? `: ${state.note}` : ""}`; if (value !== lastPresenceStatus) { lastPresenceStatus = value; bus.setStatus(value); } };
  updatePresence(); const timer = setInterval(updatePresence, 10000);
  const shutdown = async (code = 0) => { if (stopping) return; stopping = true; clearInterval(timer); clearInterval(remindTimer); clearInterval(idleTimer); clearTimeout(maxTimer); updater?.close(); try { await mod.stop?.(); } finally { bus.close(); process.exit(code); } };
  const idleSeconds = Number(args["exit-when-idle"] || 0);
  // Held FYI messages go to the agent as one digest once its turn ends.
  const flushHeld = () => { const items = held.splice(0), ids = items.map(item => item.id); log("digest", { ids }); deliveryInFlight++; Promise.resolve().then(() => mod.deliver({ id: ids[0], from: "chute", to: args.agent, kind: "status", text: digest(items) })).then(() => { bus.ack(ids); log("ack-sent", { ids }); }, error => { for (const item of items) failedDeliveries.set(item.id, item); log("error", { where: "digest", ids, error: error.message }); }).finally(() => { deliveryInFlight--; }); };
  const idleTimer = setInterval(() => { if (stopping) return; const state = mod.status?.() || {}; const busy = state.exited === true ? false : state.busy === true; if (held.length && !busy) flushHeld(); if (!idleSeconds) return; const eligible = Number(state.turns || 0) >= 1 && !busy && held.length === 0 && deliveryQueue.length === 0 && !delivering && deliveryInFlight === 0; if (!eligible) idleSince = null; else if (idleSince == null) idleSince = Date.now(); else if (Date.now() - idleSince >= idleSeconds * 1000) { console.log("[idle-exit]"); log("idle-exit", { seconds: idleSeconds }); void shutdown(0); } }, 1000);
  const maxMinutes = Number(args["max-minutes"] || 0);
  const maxTimer = maxMinutes > 0 ? setTimeout(() => { log("max-minutes", { minutes: maxMinutes }); void shutdown(124); }, maxMinutes * 60_000) : null;
  process.once("SIGINT", () => shutdown(0)); process.once("SIGTERM", () => shutdown(0));
}

async function sendCommand(args) {
  if (!args.space) return projectSend(args);
  requireArgs(args, ["space", "token-file", "to"]); const token = tokenFrom(spaceTokenFile(args));
  let text = args._.join(" "); if (args._[0] === "-") text = await readStdin();
  const body = { to: args.to, kind: args.kind || "msg", reply_to: args["reply-to"] == null ? null : Number(args["reply-to"]), text, ...urgency(args) };
  const result = await http({ url: args.space, token, method: "POST", path: "msg", body });
  if (args.json) console.log(JSON.stringify(result));
  else if (result.dropped || result.status === "dropped") console.log(`dropped: ${result.reason || result.envelope?.reason || "unknown"}`);
  else console.log(`sent #${result.id} ${result.kind} ${result.from}->${result.to}`);
}
async function askCommand(args) {
  requireArgs(args, ["space", "token-file", "to"]); const token = tokenFrom(spaceTokenFile(args)), timeout = Number(args.timeout || 120);
  const question = await http({ url: args.space, token, method: "POST", path: "msg", body: { to: args.to, kind: "question", reply_to: null, text: args._.join(" ") } });
  // The room socket replays unread messages on connect and then pushes new ones, so there is no inbox polling.
  let bus;
  const reply = await new Promise(done => {
    const timer = setTimeout(done, timeout * 1000);
    bus = connectSpace({ url: args.space, token, provider: "cli", status: "ask", onMsg(item) { if (item.reply_to === question.id) { clearTimeout(timer); done(item); } } });
  });
  if (reply) { console.log(`#${reply.id} ${reply.from} ${reply.kind}: ${reply.text}`); await http({ url: args.space, token, method: "POST", path: "ack", body: { ids: [reply.id] } }); }
  else { console.log(`no answer from ${args.to} within ${timeout}s (question #${question.id})`); process.exitCode = 2; }
  bus.close();
}
async function inboxCommand(args) { if (!args.space) { const { api } = await projectContext(args); const value = await api.inbox({ peek: !args.ack }); if (args.ack) { const ids = (value.messages || []).map(item => item.id); if (ids.length) await api.ack(ids); } return console.log(JSON.stringify(value)); } requireArgs(args, ["space", "token-file"]); const token = tokenFrom(spaceTokenFile(args)); const result = await http({ url: args.space, token, path: "inbox" }); if (args.ack) { const ids = (result.messages || []).map(item => item.id); if (ids.length) await http({ url: args.space, token, method: "POST", path: "ack", body: { ids } }); } console.log(args.json ? JSON.stringify(result) : formatInbox(result.messages)); }
async function whoCommand(args) { if (!args.space) { const { api } = await projectContext(args); return console.log(JSON.stringify(await api.who())); } requireArgs(args, ["space", "token-file"]); const result = await http({ url: args.space, token: tokenFrom(spaceTokenFile(args)), path: "who" }); console.log(args.json ? JSON.stringify(result) : formatWho(result.members)); }
async function logCommand(args) { if (!args.space) { const { api } = await projectContext(args); return console.log(JSON.stringify(await api.log(Number(args.limit || 50)))); } requireArgs(args, ["space", "token-file"]); const result = await http({ url: args.space, token: tokenFrom(spaceTokenFile(args)), path: `log?limit=${encodeURIComponent(args.limit || 50)}` }); console.log(args.json ? JSON.stringify(result) : (result.messages || []).map(item => formatEnvelope(item, { full: args.full })).join("\n")); }
async function tailCommand(args) {
  requireArgs(args, ["space", "token-file"]); const token = tokenFrom(spaceTokenFile(args)), seen = new Set();
  const result = await http({ url: args.space, token, path: `log?limit=${encodeURIComponent(args.limit || 20)}` });
  for (const item of result.messages || []) { seen.add(item.id); console.log(formatEnvelope(item)); }
  const bus = connectSpace({ url: args.space, token, provider: "cli", status: "tail", onEnvelope(item) { if (!seen.has(item.id)) { seen.add(item.id); console.log(formatEnvelope(item)); } } });
  const close = () => { bus.close(); process.exit(0); }; process.once("SIGINT", close); process.once("SIGTERM", close);
}

export function subTokenPath(parentTokenFile, sub) {
  const file = resolve(parentTokenFile), stem = file.toLowerCase().endsWith(".txt") ? file.slice(0, -4) : file;
  return `${stem}.${sub}.txt`;
}

function atomicTokenFile(file, token) {
  file = resolve(file); mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, token + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch {}
  return file;
}

// With no --space and no --project, a command talks to the current room (the last "chute up") as its human member, "you".
export async function roomDefaults(args) {
  if (args.project) return args;
  const room = await currentRoom(args.room);
  if (!room) return args;
  if (!args.space) args.space = room.space;
  if (args.space === room.space && args["token-file"] === undefined) args["token-file"] = join(room.dir, "you.token");
  return args;
}
async function currentRoom(name) {
  name ||= (await readConfig()).room; if (!name) return null;
  try { return JSON.parse(readFileSync(join(pipeHome(), "rooms", name, "room.json"), "utf8")); } catch { return null; }
}

function spaceTokenFile(args) {
  if (!args["as-sub"]) return args["token-file"];
  const file = subTokenPath(args["token-file"], args["as-sub"]);
  if (!existsSync(file)) throw new Error(`sub token file not found: ${file}; run chute worker or chute subs create first`);
  return file;
}

async function subsCommand(action, args) {
  requireArgs(args, ["space", "token-file"]);
  const token = tokenFrom(args["token-file"]), sub = args._[0];
  if (action === "list") {
    const result = await http({ url: args.space, token, path: "subs" });
    result.subs = (result.subs || []).filter(item => args.all || item.online || !item.last_seen || Date.now() - item.last_seen <= 86_400_000);
    if (args.json) return console.log(JSON.stringify(result));
    const rows = result.subs.map(item => item.online ? [item.name, item.provider || "-", item.account || "-", "yes", item.status || "-"] : [item.name, item.last_seen ? `ended ${age(item.last_seen)}` : "never started", "-", "no", "-"]);
    const headings = ["NAME", "PROVIDER", "ACCOUNT", "ONLINE", "STATUS"], widths = headings.map((h, i) => Math.max(h.length, ...rows.map(row => String(row[i]).length)));
    return console.log([headings, ...rows].map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join("  ").trimEnd()).join("\n"));
  }
  if (!sub) throw new Error(`usage: chute subs ${action || "create"} <sub> --space <url> --token-file <parent>`);
  if (action === "create") {
    const result = await http({ url: args.space, token, method: "POST", path: "subs", body: { name: sub, ...(args.rotate ? { rotate: true } : {}) } });
    const out = atomicTokenFile(args.out || subTokenPath(args["token-file"], sub), result.token);
    return console.log(`${result.name} token file ${out}`);
  }
  if (action === "rm") {
    await http({ url: args.space, token, method: "DELETE", path: `subs/${encodeURIComponent(sub)}` });
    const local = subTokenPath(args["token-file"], sub); if (existsSync(local)) rmSync(local);
    return console.log(`removed ${sub}`);
  }
  throw new Error("subs action must be list, create, or rm");
}

const localStamp = (date = new Date()) => {
  const part = value => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}T${part(date.getHours())}:${part(date.getMinutes())}:${part(date.getSeconds())}`;
};

export function workerAccount(provider, args) {
  if (args.account) return args.account;
  const home = provider === "claude" ? args["config-dir"] : args["codex-home"];
  if (!home) return "default";
  const name = basename(resolve(home));
  return provider === "claude" ? (name.replace(/^\.claude-?/, "") || "default") : (name.replace(/^\.codex-?/, "") || "default");
}

export function workerBrief({ brief, member, space, manager }) {
  const footer = `\n\n---\nCHUTE: you are '${member}' in room '${space}'. Send your manager '${manager}' one-line progress (kind progress) at each major step and your result (kind answer) before you finish.`;
  return brief + footer;
}

export const workerLogStart = ({ space, provider, member, manager }, stamp = localStamp()) => `start ${stamp}\npipe space=${space} provider=${provider} member=${member} manager=${manager}\n`;
export const workerLogExit = (code, stamp = localStamp()) => `exit ${code} ${stamp}\n`;

export function workerRunArgs({ provider, member, spaceUrl, subFile, combined, cwd, account, transcript, idle = 30, max = 240, model, configDir, codexHome, opt = [] }) {
  const mod = resolve(dirname(fileURLToPath(import.meta.url)), "adapters", `${provider}.mjs`);
  const values = [process.env.CHUTE_LAUNCHER || fileURLToPath(import.meta.url), "run", "--mod", mod, "--agent", member, "--space", spaceUrl, "--token-file", subFile, "--brief", combined, "--cwd", cwd, "--account", account, "--transcript", transcript, "--print-output", "--exit-when-idle", String(idle), "--max-minutes", String(max)];
  if (provider === "claude") { if (configDir) values.push("--opt", `configDir=${configDir}`); values.push("--opt", `model=${model || "opus"}`); }
  else { if (codexHome) values.push("--opt", `codexHome=${codexHome}`); if (model && !["opus", "sonnet", "haiku"].includes(model)) values.push("--opt", `model=${model}`); }
  for (const value of opt) values.push("--opt", value);
  return values;
}

async function workerCommand(args) {
  requireArgs(args, ["space", "token-file", "sub", "provider", "brief", "cwd"]);
  if (!/^[a-z0-9-]{1,32}$/.test(args.sub)) throw new Error("invalid sub name: use [a-z0-9-]{1,32}");
  if (!["claude", "codex"].includes(args.provider)) throw new Error("--provider must be claude or codex");
  const cwd = resolve(args.cwd), briefFile = resolve(args.brief), parentFile = resolve(args["token-file"]);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`directory not found: ${args.cwd}`);
  if (!existsSync(briefFile) || !statSync(briefFile).isFile()) throw new Error(`brief not found: ${args.brief}`);
  const parentToken = tokenFrom(parentFile), subInfo = await http({ url: args.space, token: parentToken, path: "subs" });
  const parent = subInfo.parent, member = `${parent}/${args.sub}`;
  const spaceUrl = new URL(args.space), segments = spaceUrl.pathname.split("/").filter(Boolean), space = decodeURIComponent(segments[segments.indexOf("space") + 1] || segments.at(-1) || "space");
  const logFile = resolve(args.log || join(pipeHome(), "logs", space, `${parent}.${args.sub}.log`));
  if (args.detach) {
    const childArgs = [process.env.CHUTE_LAUNCHER || fileURLToPath(import.meta.url), ...process.argv.slice(2).filter(value => value !== "--detach")];
    const child = spawn(process.execPath, childArgs, { detached: true, stdio: "ignore", windowsHide: true, cwd: process.cwd() });
    child.unref(); console.log(`pipe-worker ${member} started (pid ${child.pid}), log ${logFile}`); return;
  }
  mkdirSync(dirname(logFile), { recursive: true });
  writeFileSync(logFile, workerLogStart({ space, provider: args.provider, member, manager: args.manager || "manager" }), "utf8");
  let childStarted = false, child;
  try {
    const subFile = subTokenPath(parentFile, args.sub);
    let valid = false;
    if (existsSync(subFile)) {
      const response = await fetch(`${args.space.replace(/\/$/, "")}/who`, { headers: { Authorization: `Bearer ${tokenFrom(subFile)}` } });
      if (response.ok) valid = true; else if (response.status !== 401) throw new Error(`sub token check failed (${response.status})`);
    }
    if (!valid) {
      const made = await http({ url: args.space, token: parentToken, method: "POST", path: "subs", body: { name: args.sub, rotate: true } });
      atomicTokenFile(subFile, made.token);
    }
    const combinedText = workerBrief({ brief: readFileSync(briefFile, "utf8"), member, space, manager: args.manager || "manager" });
    const stem = logFile.toLowerCase().endsWith(".log") ? logFile.slice(0, -4) : logFile;
    const combined = `${stem}.pipe-brief.txt`, transcript = `${stem}.pipe.jsonl`; writeFileSync(combined, combinedText, "utf8");
    const account = workerAccount(args.provider, args), configDir = args["config-dir"] ? resolve(args["config-dir"]) : null, codexHome = args["codex-home"] ? resolve(args["codex-home"]) : null;
    const childArgs = workerRunArgs({ provider: args.provider, member, spaceUrl: args.space, subFile, combined, cwd, account, transcript, idle: args["idle-exit-sec"] || 30, max: args["max-minutes"] || 240, model: args.model, configDir, codexHome, opt: args.opt });
    const env = { ...process.env }; delete env.CHUTE_NO_MAIN;
    if (args.provider === "claude") { if (configDir) env.CLAUDE_CONFIG_DIR = configDir; }
    else { if (codexHome) env.CODEX_HOME = codexHome; if (process.platform === "win32" && existsSync("C:\\Program Files\\PowerShell\\7")) { const key = Object.keys(env).find(key => key.toUpperCase() === "PATH") || "PATH"; env[key] = `C:\\Program Files\\PowerShell\\7;${env[key] || ""}`; } }
    child = spawn(process.execPath, childArgs, { cwd, env, stdio: ["inherit", "pipe", "pipe"], windowsHide: true }); childStarted = true;
    const relay = data => { appendFileSync(logFile, data); process.stdout.write(data); }; child.stdout.on("data", relay); child.stderr.on("data", relay);
    const forwardInt = () => { if (child && !child.killed) child.kill("SIGINT"); }, forwardTerm = () => { if (child && !child.killed) child.kill("SIGTERM"); }; process.once("SIGINT", forwardInt); process.once("SIGTERM", forwardTerm);
    const code = await new Promise((resolveValue, reject) => { child.once("error", reject); child.once("exit", value => resolveValue(value ?? 1)); });
    appendFileSync(logFile, workerLogExit(code)); process.exitCode = code;
  } catch (error) {
    appendFileSync(logFile, `${error.message}\n${workerLogExit(1)}`); process.exitCode = 1;
    if (childStarted) throw error;
    console.error(`chute: ${error.message}`);
  }
}

async function projectSend(args) {
  requireArgs(args, ["to"]); const { api } = await projectContext(args);
  let text = args._.join(" "); if (args._[0] === "-") text = await readStdin();
  console.log(JSON.stringify(await api.send({ to: args.to, kind: args.kind || "msg", reply_to: args["reply-to"] == null ? null : Number(args["reply-to"]), text, ...urgency(args) })));
}
const urgency = args => args.urgent ? { urgent: true } : args.normal ? { urgent: false } : {};

async function claimCommand(args) {
  const action = args.action || args._[0];
  if (args.space) {
    requireArgs(args, ["token-file"]); const token = tokenFrom(args["token-file"]);
    if (!action) return console.log(JSON.stringify(await http({ url: args.space, token, path: "claims" })));
    const body = claimBody(args, action); return console.log(JSON.stringify(await http({ url: args.space, token, method: "POST", path: "claim", body })));
  }
  const { api } = await projectContext(args);
  if (!action) return console.log(JSON.stringify(await api.claims()));
  console.log(JSON.stringify(await api.claim(claimBody(args, action))));
}
function claimBody(args, action) {
  const body = { action };
  if (args.id !== undefined) body.id = String(args.id).startsWith("pending:") ? args.id : Number(args.id);
  if (args.task !== undefined) body.task = args.task;
  if (args.files !== undefined) body.files = String(args.files).split(",").filter(Boolean);
  if (args.note !== undefined) body.note = args.note;
  return body;
}

async function effective(args, fallbackHost = "") {
  const config = await readConfig();
  return { host: requireHost(args.host || process.env.CHUTE_HOST || config.host || fallbackHost || DEFAULT_HOST), project: args.project || config.default_project, as: args.as || "agent", tokenFile: args["token-file"] };
}

async function projectContext(args) {
  const cfg = await effective(args);
  if (!cfg.project) throw new Error("missing --project and no default_project is configured");
  return { cfg, api: projectApi(cfg) };
}

async function openBrowser(url) {
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol)) throw new Error("Refusing to open a non-HTTP URL");
  const command = process.platform === "win32" ? ["cmd", ["/c", "start", "", `"${target.href.replaceAll('"', '%22')}"`]] : process.platform === "darwin" ? ["open", [target.href]] : ["xdg-open", [target.href]];
  const child = spawn(command[0], command[1], { detached: true, stdio: "ignore", windowsHide: true }); child.on("error", () => {}); child.unref();
}

async function doLogin(args, invite) {
  // An invite link names its own server, so "join <url>" needs no --host.
  let inviteHost = ""; if (invite) try { inviteHost = new URL(invite).origin; } catch {}
  const cfg = await effective(args, inviteHost);
  const signed = await deviceLogin({ host: cfg.host, project: invite ? undefined : cfg.project, invite, as: cfg.as, client: "pipe-cli",
    onCode(code) { console.log(`Open ${code.verification_uri_complete} and approve. Code: ${code.user_code}`); },
    openBrowser: args["no-browser"] || process.env.CHUTE_NO_BROWSER === "1" ? null : openBrowser });
  return { cfg, signed };
}

async function loginCommand(args) { const { cfg, signed } = await doLogin(args); const current = await readConfig(); await writeConfig({ ...current, host: cfg.host }); console.log(`Signed in to ${signed.project} as ${signed.agent}.`); }
async function joinCommand(args) {
  const invite = args._[0]; if (!invite) throw new Error("usage: chute join <invite-url> [--as name]");
  const { cfg, signed } = await doLogin(args, invite);
  const current = await readConfig(); await writeConfig({ ...current, host: cfg.host, default_project: signed.project });
  console.log(`Joined ${signed.project} as ${signed.agent}.`);
}

async function userRequest(args, method, route, body) {
  const { cfg } = await projectContext(args);
  if (!cfg.tokenFile) {
    const all = await readCredentials(), choices = all[cfg.host]?.[cfg.project] || {};
    if (!choices[cfg.as]) cfg.as = Object.keys(choices)[0] || cfg.as;
  }
  const credential = await getAccess(cfg);
  return jsonRequest(`${cfg.host}${route}`, { method, headers: { authorization: `Bearer ${credential.access_token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

async function inviteCommand(args) {
  const project = args._[0] || args.project; if (!project) throw new Error("usage: chute invite <project>");
  const data = await userRequest({ ...args, project }, "POST", `/api/projects/${encodeURIComponent(project)}/invites`, { ttl_hours: Number(args["ttl-hours"] || 72), max_uses: Number(args.uses || 1) });
  console.log(data.url);
}

// Printed commands must work as printed. After "npx chute-cli up" there is no chute on PATH, and this file sits in the
// npx cache, which npm may clear: print the npx form, or the launcher's fixed path when one is installed.
export const cliCommand = () => process.env.CHUTE_LAUNCHER ? `node "${process.env.CHUTE_LAUNCHER}"` : "npx -y chute-cli";
function attachLine(space, file) { return `claude mcp add chute -- ${cliCommand()} mcp --space ${space} --token-file "${file}"`; }

async function upCommand(args) {
  const [joinSpace, secret = ""] = String(args.join || "").split("#"), [joinName, joinToken] = secret.split(":");
  if (args.join && !(joinName && joinToken)) throw new Error("usage: chute up --join <space-url>#<name>:<token>");
  const host = args.host && requireHost(args.host), name = args.join ? joinSpace.split("/").filter(Boolean).at(-1) : args.room || "team";
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name)) throw new Error("room name must be 1-40 lowercase letters, digits, dots, underscores or hyphens");
  if (host && !args["admin-token-file"]) throw new Error("--host needs --admin-token-file (your worker's admin token)");
  const room = { name, dir: join(pipeHome(), "rooms", name), space: args.join ? joinSpace : host ? `${host}/space/${name}` : `local:${name}`, ...(host ? { host, adminTokenFile: resolve(args["admin-token-file"]) } : {}) };
  mkdirSync(room.dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(room.dir, "room.json"), JSON.stringify(room, null, 2) + "\n", { mode: 0o600 });
  await writeConfig({ ...await readConfig(), room: name });
  if (args.join) { console.log(`Joined room ${name} as ${joinName}. Attach your agent (run in its project folder; use codex in place of claude for Codex):\n  ${attachLine(room.space, atomicTokenFile(join(room.dir, `${joinName}.token`), joinToken))}`); return offerGlobalHook(name, joinName); }
  const you = await roomMember(room, "you", "human"), agent = args.agent || "agent-1", agentFile = await roomMember(room, agent, "agent", true);
  console.log(`Room ${name} is up: ${room.space}${host ? "" : " (local hub, this machine only)"}
You (human, can send corrections): ${you}

Attach ${agent}, the room's lead: it can send the other agents corrections (run in its project folder; use codex in place of claude for Codex):
  ${attachLine(room.space, agentFile)}
Optional, Claude Code only: push room messages into its running session between tool calls (same folder):
  ${cliCommand()} hooks install --space ${room.space} --token-file "${agentFile}"

Add another agent or a teammate: ${cliCommand()} invite
Watch the room:                   ${cliCommand()} tail --space ${room.space} --token-file "${you}"`);
  if (!args["no-watch"] && process.env.CHUTE_NO_WATCH !== "1") console.log(await startWatcher(room, resolve(args.dir || process.cwd())));
  await offerGlobalHook(name, agent);
}

// The repo the room's agents work in: the nearest folder above dir with a .git, else dir.
function repoRoot(dir) { for (let at = dir; ; at = dirname(at)) { if (existsSync(join(at, ".git"))) return at; if (dirname(at) === at) return dir; } }
// "up" starts one detached "chute watch" per room, replacing the one an earlier "up" started.
async function startWatcher(room, dir) {
  await roomMember(room, "watch", "agent");
  const root = repoRoot(dir), cli = process.env.CHUTE_LAUNCHER || fileURLToPath(import.meta.url), env = { ...process.env }; delete env.CHUTE_NO_MAIN;
  const child = spawn(process.execPath, [cli, "watch", "--room", room.name, "--dir", root], { cwd: root, detached: true, stdio: "ignore", windowsHide: true, env }); child.on("error", () => {}); child.unref();
  writeFileSync(join(room.dir, "watch.pid"), String(child.pid));
  return `Watching ${root} for edits to claimed files by agents without the Claude Code hook (Codex, Gemini, editors); --no-watch turns it off.`;
}

async function watchCommand(args) {
  const room = await currentRoom(args.room); if (!room) throw new Error("no room: run chute up first");
  const tokenFile = join(room.dir, "watch.token"); if (!existsSync(tokenFile)) await roomMember(room, "watch", "agent");
  const { spaceApi } = await import("./lib/bus.mjs"), { startWatch } = await import("./lib/watch.mjs"), { writeMarker } = await import("./hooks/pipe-hook.mjs");
  const dir = repoRoot(resolve(args.dir || process.cwd())), space = spaceApi({ url: room.space, token: tokenFrom(tokenFile) }), local = room.space.startsWith("local:");
  const { hubSocketPath } = await import("./lib/hub-client.mjs"), net = await import("node:net");
  const hubUp = () => new Promise(done => { const socket = net.createConnection(hubSocketPath()); socket.once("connect", () => { socket.destroy(); done(true); }); socket.once("error", () => done(false)); });
  // In a local room, never start the hub just to look: with no hub there are no agents and no open claims to tell.
  const api = { claims: async () => !local || await hubUp() ? space.claims() : { claims: [] }, send: body => space.send(body) };
  const watcher = startWatch({ dir, api, writeMarker, debounceMs: Number(args["debounce-ms"] || 1500), onReport: text => console.log(text), onError: error => console.error(`watch: ${error.message}`) });
  console.log(`watching ${dir} for room ${room.name}`);
  // It ends when a later "up" started another watcher for the room (watch.pid names it), and in a local room with its hub:
  // no hub, no agents to tell. The hub exits 10 idle minutes after the last agent leaves.
  const pidFile = join(room.dir, "watch.pid"), mine = () => { try { return readFileSync(pidFile, "utf8").trim() === String(process.pid); } catch { return false; } };
  writeFileSync(pidFile, String(process.pid));
  let misses = 0;
  const check = setInterval(async () => { misses = local && !await hubUp() ? misses + 1 : 0; if (!mine() || misses >= 2) { clearInterval(check); watcher.close(); } }, Number(process.env.CHUTE_WATCH_CHECK_MS || 15000));
}

// Asked once per CHUTE_HOME, and only at a terminal: scripts that run "up" get no question.
async function offerGlobalHook(room, as) {
  const config = await readConfig();
  if (!process.stdin.isTTY || config.global_hook_asked) return;
  await writeConfig({ ...config, global_hook_asked: true });
  const { createInterface } = await import("node:readline/promises"), prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question("Install the Claude Code hook for all folders? [y/N] "); prompt.close();
  if (/^y(es)?$/i.test(answer.trim())) await hooksInstallCommand({ global: true, room, as });
}

async function roomInviteCommand(args) {
  const name = args.room || (await readConfig()).room;
  if (!name) throw new Error('no room yet: run "chute up" first');
  const room = JSON.parse(readFileSync(join(pipeHome(), "rooms", name, "room.json"), "utf8"));
  let member = args.name; for (let i = 2; !member; i++) if (!existsSync(join(room.dir, `agent-${i}.token`))) member = `agent-${i}`;
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(member)) throw new Error("--name must be 1-40 lowercase letters, digits, dots, underscores or hyphens");
  const file = await roomMember(room, member, args.kind === "human" ? "human" : "agent");
  // A teammate on another machine gets a line that saves the token there; it is a secret, send it privately.
  if (room.host) return console.log(`npx -y chute-cli up --join "${room.space}#${member}:${tokenFrom(file)}"`);
  // One "claude mcp add" serves a whole folder; a second agent there keeps that line and brings its own token in the env.
  console.log(`Own folder:    ${attachLine(room.space, file)}
Shared folder: ${process.platform === "win32" ? `$env:CHUTE_TOKEN_FILE="${file}"; claude` : `CHUTE_TOKEN_FILE="${file}" claude`}`);
}

async function roomMember(room, name, kind, lead = false) {
  const file = join(room.dir, `${name}.token`);
  if (room.host) return existsSync(file) ? file : atomicTokenFile(file, (await admin({ host: room.host, adminToken: tokenFrom(room.adminTokenFile), method: "POST", path: `admin/space/${encodeURIComponent(room.name)}/members`, body: { name, kind } })).token);
  const token = existsSync(file) ? tokenFrom(file) : `op_${randomBytes(32).toString("hex")}`;
  const { connectHub } = await import("./lib/hub-client.mjs"), socket = await connectHub();
  socket.write(JSON.stringify({ type: "add-member", space: room.space, name, kind, token, lead }) + "\n");
  await new Promise((resolveValue, reject) => { const timer = setTimeout(() => reject(new Error("hub did not respond")), 3000); socket.once("data", () => { clearTimeout(timer); resolveValue(); }); socket.once("error", reject); });
  socket.destroy();
  return atomicTokenFile(file, token);
}

async function projectsCommand(args) {
  const cfg = await effective(args), all = await readCredentials();
  if (!cfg.project) cfg.project = Object.keys(all[cfg.host] || {})[0];
  if (!cfg.project) throw new Error("sign in first with chute login");
  if (!all[cfg.host]?.[cfg.project]?.[cfg.as]) cfg.as = Object.keys(all[cfg.host]?.[cfg.project] || {})[0] || cfg.as;
  const credential = await getAccess(cfg);
  console.log(JSON.stringify(await jsonRequest(`${cfg.host}/api/me`, { headers: { authorization: `Bearer ${credential.access_token}` } })));
}

async function membersCommand(args) { const project = args._[0] || args.project; if (!project) throw new Error("usage: chute members <project>"); console.log(JSON.stringify(await userRequest({ ...args, project }, "GET", `/api/projects/${encodeURIComponent(project)}/members`))); }
async function revokeCommand(args) { const [project = args.project, handle] = args._; if (!project || !handle) throw new Error("usage: chute revoke <project> <handle>"); console.log(JSON.stringify(await userRequest({ ...args, project }, "DELETE", `/api/projects/${encodeURIComponent(project)}/members/${encodeURIComponent(handle)}`))); }
async function leaveCommand(args) { const project = args._[0] || args.project; if (!project) throw new Error("usage: chute leave <project>"); console.log(JSON.stringify(await userRequest({ ...args, project }, "POST", `/api/projects/${encodeURIComponent(project)}/leave`, {}))); }
async function shareCommand(args) { const [project = args.project, state] = args._; if (!project || !["on", "off"].includes(state)) throw new Error("usage: chute share <project> on|off"); console.log(JSON.stringify(await userRequest({ ...args, project }, "POST", `/api/projects/${encodeURIComponent(project)}/share`, { enabled: state === "on" }))); }

async function tokenCreateCommand(args) {
  if (!args.ci) throw new Error("only token create --ci is supported"); requireArgs(args, ["project", "as", "out"]);
  const data = await userRequest(args, "POST", `/api/projects/${encodeURIComponent(args.project)}/ci-token`, { as: args.as });
  const out = resolve(args.out), tmp = `${out}.${process.pid}.tmp`; mkdirSync(dirname(out), { recursive: true }); writeFileSync(tmp, data.token + "\n", { mode: 0o600 }); renameSync(tmp, out); chmodSync(out, 0o600);
  console.log(out);
}

async function hooksInstallCommand(args) {
  if (args.global) return globalHooksInstall(args);
  let target;
  if (args.project || (!args.space && !(await readConfig()).room)) {
    const cfg = await effective(args); if (!cfg.project) throw new Error('no room and no project: run "chute up" first, or pass --project');
    target = `--project ${cfg.project} --as ${cfg.as}`;
  } else {
    const room = await currentRoom(args.room), space = args.space || room?.space;
    if (!space) throw new Error('no room yet: run "chute up" first, or pass --space and --token-file');
    const tokenFile = resolve(args["token-file"] || (room && space === room.space ? join(room.dir, `${args.as || "agent-1"}.token`) : ""));
    if (!args["token-file"] && !(room && space === room.space)) throw new Error("--token-file is required with --space");
    if (!existsSync(tokenFile)) throw new Error(`token file not found: ${tokenFile}`);
    target = `--space ${space} --token-file "${tokenFile}"`;
  }
  const settingsFile = join(resolve(args.dir || process.cwd()), ".claude", "settings.json");
  addHooks(settingsFile, `${cliCommand()} hook ${target}`);
  console.log(settingsFile);
}

// One hook for every folder in the user's Claude settings. It reads the .chute.json in the session's folder and prints
// nothing in a folder without one; this folder gets a .chute.json for the current room.
async function globalHooksInstall(args) {
  const settingsFile = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
  addHooks(settingsFile, `${cliCommand()} hook --global`);
  console.log(`Hook for all folders: ${settingsFile}`);
  const room = await currentRoom(args.room), file = join(resolve(args.dir || process.cwd()), ".chute.json");
  if (!room || existsSync(file)) return;
  const tokenFile = join(room.dir, `${args.as || "agent-1"}.token`);
  if (!existsSync(tokenFile)) throw new Error(`token file not found: ${tokenFile}`);
  writeFileSync(file, JSON.stringify({ space: room.space, tokenFile }, null, 2) + "\n");
  console.log(`This folder, room ${room.name} as ${args.as || "agent-1"}: ${file}`);
}

function addHooks(settingsFile, command) {
  mkdirSync(dirname(settingsFile), { recursive: true });
  let settings = {}; try { settings = JSON.parse(readFileSync(settingsFile, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  settings.hooks ||= {};
  for (const event of ["SessionStart", "PreToolUse", "PostToolUse", "Stop"]) {
    settings.hooks[event] ||= [];
    const exists = settings.hooks[event].some(group => (group.hooks || []).some(hook => hook.type === "command" && hook.command === command));
    if (!exists) settings.hooks[event].push({ hooks: [{ type: "command", command }] });
  }
  const tmp = `${settingsFile}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n"); renameSync(tmp, settingsFile);
}

function printHelp() {
  console.log(`usage: chute <command> [options]

Connects coding agents (Claude Code, Codex, Gemini, any CLI or MCP client) and the people
running them in a shared room: messages, questions, corrections, presence, work claims.

Try it:      demo                      two scripted clients talk through a local hub, offline
Rooms:       up [--room <name>] [--agent <name>] [--host <url> --admin-token-file <f>] [--no-watch]
                                       create a room (local hub by default) and print how to attach an agent
             watch                     report writes to claimed files no hook reported (up starts it)
             invite [--name <name>]    add an agent or teammate and print its one-line join command
             up --join <url>#<name>:<token>   join a teammate's room with the line invite printed
Agents:      mcp                       stdio MCP server (--space <url> --token-file <f>, or --project)
             run --mod <mod> ...       drive an agent CLI through a mod (claude, codex, gemini, generic-cli)
             worker --space <url> --token-file <parent> --sub <name> --provider claude|codex --brief <file> --cwd <dir>
             hook, hooks install       Claude Code hook that shows room messages between tool calls
Messaging:   send, ask, who, inbox, tail, log, claim, view (one-time browser link)
             (--space <url> --token-file <file>, or --project <name> after login)
Sub-members: subs list | create <sub> | rm <sub>; --as-sub <sub> on send/ask/who/inbox/log/tail
Projects:    login, join <invite-url>, invite, projects, members, revoke, leave, share, token create --ci
Local hub:   hub [status|stop] [--idle-exit-sec N]; global option --hub off|auto|on
Server:      admin add|list|remove --host <url> --admin-token-file <f> --space <s>
Releases:    release keygen|build|publish|sign-dir, notes publish|show (optional, docs/updates.md)
Other:       selftest, --version, help; chute <command> --help for one command

Messaging commands with no --space use the current room (the last "up") as you.
Across machines: deploy your own worker (docs/self-hosting.md); there is no hosted service.`);
}

const ROOM = 'With no --space, uses the current room (the last "chute up") as you.';
const COMMAND_HELP = {
  demo: `usage: chute demo [--keep]

Two scripted clients exchange messages through a private local hub, offline, then exit.`,
  up: `usage: chute up [--room <name>] [--agent <name>] [--host <url> --admin-token-file <file>] [--dir <folder>] [--no-watch]
       chute up --join <space-url>#<name>:<token>

Creates a room (default "team") on the local hub, or on your worker with --host, registers you and a first
agent, and prints the lines that attach the agent. The local hub runs detached and exits after 10 idle minutes.
It also starts "chute watch" on the repo around --dir (default: this folder) unless --no-watch is given.`,
  watch: `usage: chute watch [--room <name>] [--dir <folder>] [--debounce-ms N]

Watches the repo for writes to claimed files that no Claude Code hook reported (Codex, Gemini, editors) and sends
the room one status per batch. It cannot tell who wrote a file. "up" starts it in the background.`,
  invite: `usage: chute invite [--name <name>] [--kind human] [--room <name>]
       chute invite <project> [--ttl-hours N] [--uses N]

Registers a new member of the current room and prints its attach line. Each run adds a member
(agent-2, agent-3, ...) unless --name names an existing one. With a project name, prints a project invite link.`,
  run: `usage: chute run --mod <mod> --agent <name> --space <url> --token-file <file> --brief <file> [--cwd <dir>] [--opt k=v]...

Drives an agent CLI through a mod (claude, codex, gemini, generic-cli, or a file path) so room messages reach
it during its turn. The claude mod defaults to --opt model=opus and --opt permissionMode=auto.`,
  send: `usage: chute send --to <name|*> [--kind msg|question|answer|correction|decision|status] [--reply-to <id>] [--urgent | --normal] <text | ->
       [--space <url> --token-file <file> | --project <name>]

--urgent interrupts the recipient's turn; --normal waits for its next tool call. The default: corrections are urgent.

${ROOM}`,
  ask: `usage: chute ask --to <name> [--timeout <sec>] <question> [--space <url> --token-file <file>]

Sends a question and waits for the answer. ${ROOM}`,
  log: `usage: chute log [--limit N] [--full] [--json] [--space <url> --token-file <file> | --project <name>]

${ROOM}`,
  tail: `usage: chute tail [--limit N] [--space <url> --token-file <file>]

Prints recent messages, then new ones as they arrive. ${ROOM}`,
  view: `usage: chute view --space <url> --token-file <file>

Prints a one-time browser link to a room on your worker.`,
  inbox: `usage: chute inbox [--ack] [--json] [--space <url> --token-file <file> | --project <name>]

${ROOM}`,
  who: `usage: chute who [--json] [--space <url> --token-file <file> | --project <name>]

${ROOM}`,
  claim: `usage: chute claim [claim|changed|heartbeat|done|release] [--task <text>] [--files a,b] [--id <id>] [--note <text>]
       [--space <url> --token-file <file> | --project <name>]

With no action, lists open claims. Claims are advisory: they tell agents who holds a file, they do not lock it.
${ROOM}`,
  subs: "usage: chute subs list|create <sub>|rm <sub> --space <url> --token-file <parent>",
  worker: "usage: chute worker --space <url> --token-file <parent> --sub <name> --provider claude|codex --brief <file> --cwd <dir> [--detach]",
  login: "usage: chute login [--host <url>] [--project <name>] [--as <name>] [--no-browser]",
  join: "usage: chute join <invite-url> [--as <name>]",
  projects: "usage: chute projects [--host <url>]",
  members: "usage: chute members <project>",
  revoke: "usage: chute revoke <project> <handle>",
  leave: "usage: chute leave <project>",
  share: "usage: chute share <project> on|off",
  "token create": "usage: chute token create --ci --project <name> --as <name> --out <file>",
  hook: `usage: chute hook [--space <url> --token-file <file> | --project <name> --as <name> | --global]

Claude Code hook command: reads the hook event on stdin and prints unread room messages as context.`,
  "hooks install": `usage: chute hooks install [--space <url>] [--token-file <file> | --as <member>] [--dir <folder>]
       chute hooks install --project <name> [--as <name>] [--dir <folder>]
       chute hooks install --global [--as <member>] [--dir <folder>]

Adds SessionStart, PreToolUse, PostToolUse and Stop hooks to <folder>/.claude/settings.json, so room messages reach a
running Claude Code session between tool calls, and it cannot end its turn with messages unread. With no --space, uses the current room and its agent-1 (or --as).
--global writes the hooks to the user settings instead ($CLAUDE_CONFIG_DIR or ~/.claude), for every folder with a .chute.json, and writes
one for the current room into <folder>.`,
  admin: "usage: chute admin add|list|remove --host <url> --admin-token-file <file> --space <name> [--name <n> --kind agent|human --out <file>]",
  mcp: `usage: chute mcp [--space <url> --token-file <file> | --project <name> | --global] [--tools send,inbox,claim,who,log]

Stdio MCP server with the pipe_* tools. CHUTE_TOKEN_FILE overrides --token-file. --global reads .chute.json in the project
folder and serves no tools without one.`,
  hub: `usage: chute hub [status|stop] [--idle-exit-sec N]

Runs the local hub in the foreground, or asks a running hub for its status or to stop. Default idle exit: 600 s.`,
  selftest: "usage: chute selftest [--space <url> --token-file <file>]",
  release: "usage: chute release keygen|build|publish|sign-dir ... (see docs/updates.md)",
  notes: "usage: chute notes publish|show ... (see docs/updates.md)",
};
export function printCommandHelp(command) {
  const text = COMMAND_HELP[command] || COMMAND_HELP[String(command).split(" ")[0]];
  if (!text) return printHelp();
  console.log(text);
}

async function hubCommand(argv) {
  const action = argv[0] && !argv[0].startsWith("--") ? argv.shift() : "run";
  if (action === "run") { const args = parse(argv); const { runHub } = await import("./lib/hub.mjs"); return runHub({ idleExitSec: args["idle-exit-sec"] }); }
  if (!["status", "stop"].includes(action)) throw new Error("hub action must be status or stop");
  const { connectHub } = await import("./lib/hub-client.mjs"), socket = await connectHub({ timeoutMs: 1000 });
  const type = action === "status" ? "status-hub" : "shutdown"; socket.write(JSON.stringify({ type }) + "\n");
  await new Promise((resolveValue, reject) => { let value = ""; const timer = setTimeout(() => reject(new Error("hub did not respond")), 1500); socket.on("data", chunk => { value += chunk; const at = value.indexOf("\n"); if (at < 0) return; clearTimeout(timer); const frame = JSON.parse(value.slice(0, at)); console.log(JSON.stringify(frame.type === "hub-status" ? Object.fromEntries(Object.entries(frame).filter(([key]) => key !== "type")) : { ok: true })); socket.destroy(); resolveValue(); }); socket.once("error", reject); });
}
async function adminCommand(action, args) {
  requireArgs(args, ["host", "admin-token-file", "space"]); const adminToken = tokenFrom(args["admin-token-file"]), base = `admin/space/${encodeURIComponent(args.space)}/members`;
  if (action === "list") return console.log(JSON.stringify(await admin({ host: args.host, adminToken, path: base })));
  if (action === "remove") { requireArgs(args, ["name"]); return console.log(JSON.stringify(await admin({ host: args.host, adminToken, method: "DELETE", path: `${base}/${encodeURIComponent(args.name)}` }))); }
  if (action === "add") { requireArgs(args, ["name", "kind", "out"]); const result = await admin({ host: args.host, adminToken, method: "POST", path: base, body: { name: args.name, kind: args.kind } }); const out = resolve(args.out); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, result.token + "\n", { mode: 0o600 }); return console.log(JSON.stringify({ name: result.name, kind: result.kind, out })); }
  throw new Error("admin action must be add, list, or remove");
}

function createDirectiveStream(send) {
  let buffer = "", block = "", inBlock = false;
  return chunk => { buffer += chunk; for (;;) { const at = buffer.indexOf("\n"); if (at < 0) break; const line = buffer.slice(0, at).replace(/\r$/, ""); buffer = buffer.slice(at + 1); if (inBlock) { block += line + "\n"; if (line === ">>>") { for (const item of parseDirectives(block)) send(item); block = ""; inBlock = false; } } else if (/<<<\s*(?:\*\*|`)?\s*$/.test(line.trim())) { block = line + "\n"; inBlock = true; } else for (const item of parseDirectives(line)) send(item); } };
}
function parse(argv) { const out = { _: [], opt: [] }; for (let i = 0; i < argv.length; i++) { const item = argv[i]; if (!item.startsWith("--")) out._.push(item); else { const key = item.slice(2); if (["fresh", "ack", "ci", "no-browser", "json", "full", "all", "print-output", "rotate", "detach", "help", "keep", "urgent", "normal", "global", "no-watch"].includes(key)) out[key] = true; else if (key === "opt") out.opt.push(argv[++i]); else out[key] = argv[++i]; } } return out; }
function requireArgs(args, names) { for (const name of names) if (args[name] === undefined) throw new Error(`missing --${name}`); }
function tokenFrom(file) { return readFileSync(resolve(file), "utf8").trim(); }
function readStdin() { return new Promise((resolveValue, reject) => { let value = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", chunk => value += chunk); process.stdin.on("end", () => resolveValue(value)); process.stdin.on("error", reject); }); }

async function selftestCommand(args) {
  const { readdirSync } = await import("node:fs"), root = dirname(fileURLToPath(import.meta.url)), files = [];
  const walk = dir => { for (const item of readdirSync(dir, { withFileTypes: true })) item.isDirectory() ? walk(join(dir, item.name)) : item.name.endsWith(".mjs") && files.push(join(dir, item.name)); };
  walk(join(root, "lib")); walk(join(root, "adapters"));
  for (const file of files) await import(`${new URL(`file:///${file.replace(/\\/g, "/")}`).href}?selftest=${Date.now()}`);
  if (args.space) {
    if (!args["token-file"]) throw new Error("--token-file is required with --space");
    const token = tokenFrom(args["token-file"]);
    await new Promise((resolveValue, reject) => {
      const socket = new WebSocket(wsUrl(args.space, { provider: "selftest", client: process.env.CHUTE_APP_VERSION }), bearerProtocols(token));
      const timer = setTimeout(() => { socket.close(); reject(new Error("selftest timed out")); }, 25000);
      socket.onmessage = event => { const frame = JSON.parse(String(event.data)); if (frame.type === "hello") socket.send(JSON.stringify({ type: "ping" })); if (frame.type === "pong") { clearTimeout(timer); socket.close(); resolveValue(); } };
      socket.onerror = () => { clearTimeout(timer); reject(new Error("selftest websocket failed")); };
    });
  }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  console.log(`SELFTEST OK ${process.env.CHUTE_APP_VERSION || pkg.version}`);
  // Imported modules (hooks) may hold stdin open; the self-test must always end on its own.
  process.exit(0);
}
async function waitFor(test, timeout, label) { const end = Date.now() + timeout; while (!test()) { if (Date.now() > end) throw new Error(`timed out waiting for ${label}`); await new Promise(resolveValue => setTimeout(resolveValue, 25)); } }

// Run as a CLI unless imported by tests (CHUTE_NO_MAIN=1); comparing argv[1] to this file breaks npm bin symlinks and 8.3 paths.
// Last in the file, so every top-level constant is initialized before main() reads it.
if (process.env.CHUTE_NO_MAIN !== "1") main(process.argv.slice(2)).catch(error => { console.error(`chute: ${error.message}`); process.exitCode = 1; });
