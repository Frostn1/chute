// One benchmark agent. The orchestrator forks it (with lib/instrument.mjs preloaded) and drives it over IPC.
// transport.kind: "poll" (fs.stat every N ms), "watch" (fs.watch) or "hub" (hivewire local hub via lib/bus.mjs).
import fs from "node:fs";
import path from "node:path";
import { digest } from "./messages.mjs";

const now = () => process.hrtime.bigint();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cfg, bus, stopReader = () => {};
const seen = new Set(), latUs = [];
const stats = { received: { w: 0, m: 0 }, dup: 0, partial: 0, tornTail: 0, wakeups: 0, emptyWakeups: 0, sendErrors: 0 };

function onPayload(obj) {
  if (!obj || typeof obj.x !== "string" || digest(obj.x) !== obj.h) { stats.partial++; return; }
  const key = `${obj.f}:${obj.p}:${obj.s}`;
  if (seen.has(key)) { stats.dup++; return; }
  seen.add(key); stats.received[obj.p]++;
  if (obj.p === "m") latUs.push(Number((now() - BigInt(obj.t)) / 1000n));
  if (obj.p === "w" && stats.received.w === cfg.expect.w) process.send({ ev: "warm-done" });
  if (obj.p === "m" && stats.received.m === cfg.expect.m) process.send({ ev: "recv-done" });
}

// ---- file transports ----
const inboxPath = name => path.join(cfg.dir, `${name}.inbox.jsonl`);
function startFileReader() {
  const file = inboxPath(cfg.name), fd = fs.openSync(file, "r");
  let offset = 0, carry = Buffer.alloc(0), timer = null, watcher = null, stopped = false;
  // A well-implemented reader: remember the byte offset, read only new bytes,
  // and consume complete lines only. A trailing partial line (a torn read) is kept for the next pass.
  const drain = () => {
    stats.wakeups++;
    const length = fs.statSync(file).size - offset;
    if (length <= 0) { stats.emptyWakeups++; return; }
    const buf = Buffer.allocUnsafe(length), n = fs.readSync(fd, buf, 0, length, offset); offset += n;
    let data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n), at;
    while ((at = data.indexOf(10)) >= 0) { const line = data.subarray(0, at).toString("utf8"); data = data.subarray(at + 1); let obj = null; try { obj = JSON.parse(line); } catch {} onPayload(obj); }
    carry = Buffer.from(data); if (carry.length) stats.tornTail++;
  };
  if (cfg.transport.kind === "poll") { const tick = () => { if (stopped) return; drain(); timer = setTimeout(tick, cfg.transport.intervalMs); }; tick(); }
  else { watcher = fs.watch(file, { persistent: true }, () => drain()); drain(); }
  stopReader = () => { stopped = true; clearTimeout(timer); watcher?.close(); fs.closeSync(fd); };
}
const fileSend = (m, phase) => {
  const line = JSON.stringify({ f: cfg.name, p: phase, s: m.seq, t: String(now()), h: digest(m.text), x: m.text }) + "\n";
  fs.appendFileSync(inboxPath(m.to), line); // one O_APPEND write per message, like `echo ... >> inbox`
};

// ---- hub transport ----
async function startHub() {
  const { connectSpace } = await import(cfg.busModule);
  bus = connectSpace({ url: cfg.space, token: cfg.token, agent: cfg.name, provider: "bench", onMsg: env => { let obj = null; try { obj = JSON.parse(env.text); } catch {} if (obj) obj.f = env.from; onPayload(obj); bus.ack([env.id]); } });
  const end = Date.now() + 10_000; while (bus.me !== cfg.name) { if (Date.now() > end) throw new Error(`hub attach timed out (me=${bus.me})`); await sleep(20); }
}
const pending = [];
const hubSend = (m, phase) => { pending.push(bus.send({ to: m.to, kind: "msg", text: JSON.stringify({ p: phase, s: m.seq, t: String(now()), h: digest(m.text), x: m.text }) }).catch(() => { stats.sendErrors++; })); };

const send = (m, phase) => cfg.transport.kind === "hub" ? hubSend(m, phase) : fileSend(m, phase);
async function sendList(list, phase, pattern) {
  if (pattern === "burst") { for (const m of list) send(m, phase); }
  else { const t0 = now(); for (const m of list) { const wait = m.at - Number(now() - t0) / 1e6; if (wait > 0) await sleep(wait); send(m, phase); } }
  await Promise.all(pending.splice(0));
}

process.on("message", async message => {
  try {
    if (message.cmd === "init") { cfg = message; if (cfg.transport.kind === "hub") await startHub(); else startFileReader(); process.send({ ev: "ready" }); }
    else if (message.cmd === "warmup") { if (cfg.expect.w === 0) process.send({ ev: "warm-done" }); await sendList(cfg.warm, "w", "seq"); process.send({ ev: "warm-sent" }); }
    else if (message.cmd === "start") { if (cfg.expect.m === 0) process.send({ ev: "recv-done" }); await sendList(cfg.main, "m", message.pattern); process.send({ ev: "sent" }); }
    else if (message.cmd === "report") { process.send({ ev: "report", name: cfg.name, latUs, stats, unique: seen.size }); }
    else if (message.cmd === "stop") { stopReader(); bus?.close(); setTimeout(() => process.exit(0), 50); }
  } catch (error) { process.send({ ev: "error", error: String(error?.stack || error) }); }
});
