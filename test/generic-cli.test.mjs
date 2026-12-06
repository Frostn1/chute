import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import create from "../adapters/generic-cli.mjs";

test("generic-cli writes envelopes and routes JSON replies and directives", async () => {
  const sends = [], emits = [];
  let wake; const got = new Promise(resolveValue => wake = resolveValue);
  const script = resolve("scripts/echo-agent.mjs");
  const mod = create({ brief: "test brief", cwd: resolve("."), options: { cmd: `"${process.execPath}" "${script}"` }, format: env => `[pipe #${env.id}] ${env.text}`, log() {}, emit(text) { emits.push(text); if (emits.length && sends.length) wake(); }, send(message) { sends.push(message); if (emits.length && sends.length) wake(); } });
  await mod.start(); await mod.deliver({ type: "msg", id: 7, from: "alice", to: "echo", kind: "question", text: "hi" });
  await Promise.race([got, new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 3000))]);
  assert.match(emits.join(""), /@all status: echo-agent up/);
  assert.deepEqual(sends[0], { to: "alice", kind: "answer", reply_to: 7, text: "echo: hi" });
  await mod.stop();
});
