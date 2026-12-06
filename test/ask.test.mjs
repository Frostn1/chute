import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startFakeCloud } from "./fake-cloud.mjs";

test("ask waits for the reply on the room socket, without polling the inbox", async t => {
  const cloud = await startFakeCloud(), temp = await mkdtemp(path.join(os.tmpdir(), "hivewire-ask-")), tokenFile = path.join(temp, "a.txt");
  await writeFile(tokenFile, "op_a");
  t.after(async () => { await cloud.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const child = spawn(process.execPath, [path.resolve("pipe.mjs"), "ask", "--space", cloud.url("team"), "--token-file", tokenFile, "--to", "b", "--timeout", "20", "status?"], { env: { ...process.env, HIVEWIRE_HUB: "off" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; child.stdout.on("data", chunk => stdout += chunk);
  const exited = new Promise(resolve => child.on("close", resolve));
  for (const end = Date.now() + 10000; !cloud.store.messages.some(env => env.kind === "question") && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50));
  const question = cloud.store.messages.find(env => env.kind === "question");
  await new Promise(resolve => setTimeout(resolve, 1500));
  cloud.seed("team", "b", { to: "a", kind: "answer", reply_to: question.id, text: "on step 3" });
  assert.equal(await exited, 0);
  assert.match(stdout, /b answer: on step 3/);
  assert.equal(cloud.store.requests.filter(item => item.route === "inbox").length, 0);
});
