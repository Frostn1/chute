// `hivewire demo`: two agents talk through a private local hub, fully offline.
// It uses a throwaway home directory and socket, so it never touches your real config or a running hub.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, ms, label) { const end = Date.now() + ms; while (!test()) { if (Date.now() > end) throw new Error(`demo timed out waiting for ${label}`); await sleep(25); } }
const canConnect = socket => new Promise(resolve => { const probe = net.createConnection(socket); probe.once("connect", () => { probe.destroy(); resolve(true); }); probe.once("error", () => resolve(false)); });

export async function runDemo({ keep = false, log = console.log } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "hivewire-demo-"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\hivewire-demo-${randomUUID()}` : path.join(home, "hub.sock");
  Object.assign(process.env, { HIVEWIRE_HOME: home, HIVEWIRE_HUB: "on", HIVEWIRE_HUB_SOCKET: socket });
  // An address nothing listens on: the hub treats the cloud as offline and keeps everything local.
  const space = "http://127.0.0.1:9/space/demo";
  const cli = fileURLToPath(new URL("../pipe.mjs", import.meta.url));
  const env = { ...process.env }; delete env.HIVEWIRE_NO_MAIN;
  const hub = spawn(process.execPath, [cli, "hub", "--idle-exit-sec", "0"], { env, stdio: "ignore", windowsHide: true });
  const buses = [];
  try {
    const end = Date.now() + 10_000;
    while (!await canConnect(socket)) { if (hub.exitCode != null) throw new Error(`hub exited (${hub.exitCode})`); if (Date.now() > end) throw new Error("hub did not start"); await sleep(50); }
    log(`local hub up (offline, private socket)`);
    const { connectSpace } = await import("./bus.mjs");
    const inbox = { alice: [], bob: [] };
    const join = name => { const bus = connectSpace({ url: space, token: `op_demo_${name}`, agent: name, provider: "demo", onMsg: env => { inbox[name].push(env); bus.ack([env.id]); } }); buses.push(bus); return bus; };
    const alice = join("alice"), bob = join("bob");
    await until(() => alice.me === "alice" && bob.me === "bob", 5000, "both agents to attach");
    log("alice and bob attached");
    const question = await alice.send({ to: "bob", kind: "question", text: "How many files are in src/?" });
    log(`alice -> bob  question #${question.id}: How many files are in src/?`);
    await until(() => inbox.bob.some(env => env.id === question.id), 5000, "bob to receive the question");
    const answer = await bob.send({ to: "alice", kind: "answer", reply_to: question.id, text: "12 files." });
    log(`bob -> alice  answer #${answer.id} (reply to #${question.id}): 12 files.`);
    await until(() => inbox.alice.some(env => env.id === answer.id), 5000, "alice to receive the answer");
    log("DEMO OK: question and answer delivered through the local hub with no network");
    return { question, answer };
  } finally {
    for (const bus of buses) bus.close();
    if (hub.exitCode == null) { hub.kill(); await Promise.race([new Promise(resolve => hub.once("exit", resolve)), sleep(2000)]); }
    if (!keep) for (let i = 0; i < 10; i++) { try { rmSync(home, { recursive: true, force: true }); break; } catch { await sleep(200); } }
  }
}
