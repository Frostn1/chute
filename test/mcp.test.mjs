import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { start } from "./fake-space.mjs";
import { startFakeCloud } from "./fake-cloud.mjs";
import { http } from "../lib/bus.mjs";

const text = response => response.content.find(item => item.type === "text")?.text || "";

test("space-mode MCP server exposes the full tool set", async t => {
  const fake = await start();
  const temp = await mkdtemp(path.join(os.tmpdir(), "hivewire-mcp-"));
  const tokenFile = path.join(temp, "token.txt");
  await writeFile(tokenFile, fake.token);
  t.after(async () => { await fake.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("adapters/mcp/server.mjs"), "--space", fake.url, "--token-file", tokenFile],
    env: { ...process.env, HIVEWIRE_PRESENCE: "0" }, stderr: "pipe"
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ["pipe_claim", "pipe_inbox", "pipe_log", "pipe_send", "pipe_who"]);
  for (const tool of listed.tools) assert.deepEqual(Object.keys(tool.inputSchema).filter(key => ["$schema", "additionalProperties"].includes(key)), [], tool.name);
  const sent = await client.callTool({ name: "pipe_send", arguments: { to: "manager", text: "hello", kind: "question" } });
  assert.equal(text(sent), `sent #${fake.store.sent[0].id} to manager`);
  assert.equal(fake.store.sent[0].text, "hello");
  const seeded = fake.seed({ text: "please respond", kind: "question" });
  const inbox = await client.callTool({ name: "pipe_inbox", arguments: {} });
  assert.match(text(inbox), /please respond/);
  assert.deepEqual(fake.store.acked, [seeded.id]);
  fake.seed({ text: "later", acks: [{ agent: "tester", ts: 1 }] });
  const who = await client.callTool({ name: "pipe_who", arguments: {} });
  assert.equal(text(who), "tester (agent, offline)");
  assert.match(text(await client.callTool({ name: "pipe_log", arguments: { limit: 1 } })), /#\d+ manager → tester \[msg]: later ✓ tester$/);
});

test("pipe_inbox wait_seconds wakes on the room socket instead of polling", async t => {
  const cloud = await startFakeCloud(), temp = await mkdtemp(path.join(os.tmpdir(), "hivewire-wait-")), tokenFile = path.join(temp, "a.txt");
  await writeFile(tokenFile, "op_a");
  t.after(async () => { await cloud.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("adapters/mcp/server.mjs"), "--space", cloud.url("team"), "--token-file", tokenFile], env: { ...process.env, HIVEWIRE_PRESENCE: "0", HIVEWIRE_HUB: "off" }, stderr: "pipe" }));
  t.after(() => client.close());
  setTimeout(() => cloud.seed("team", "b", { to: "a", text: "woke you" }), 1500);
  const started = Date.now(), inbox = await client.callTool({ name: "pipe_inbox", arguments: { wait_seconds: 20 } });
  assert.match(text(inbox), /woke you/); assert.ok(Date.now() - started < 5000);
  assert.equal(cloud.store.requests.filter(item => item.route === "inbox").length, 2);
});

async function cloudClient(t, cloud, env) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "hivewire-mcp-"));
  for (const name of ["a", "b"]) await writeFile(path.join(temp, `${name}.txt`), `op_${name}`);
  t.after(async () => { await cloud.close(); await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("adapters/mcp/server.mjs"), "--space", cloud.url("team"), "--token-file", path.join(temp, "a.txt")], env: { ...process.env, HIVEWIRE_PRESENCE: "0", HIVEWIRE_HUB: "off", ...env(temp) }, stderr: "pipe" }));
  t.after(() => client.close());
  return client;
}

test("an agent is told once to claim, and each claim by another member rides once on the next pipe_* result", async t => {
  const cloud = await startFakeCloud(), client = await cloudClient(t, cloud, () => ({}));
  const who = async () => text(await client.callTool({ name: "pipe_who", arguments: {} }));
  const task = async body => { cloud.seed("team", "b", { to: "a", text: body }); return text(await client.callTool({ name: "pipe_inbox", arguments: {} })); };
  assert.match(await task("add slugify"), /\[Claim files with pipe_claim before you edit them/);
  assert.doesNotMatch(await task("add truncate"), /Claim files/);
  await http({ url: cloud.url("team"), token: "op_b", method: "POST", path: "claim", body: { action: "claim", task: "api", files: ["src/app.js"] } });
  assert.match(await who(), /\[CLAIMED: .*\]\n#\d+ b: api \[src\/app\.js\]/);
  assert.doesNotMatch(await who(), /CLAIMED/);
  await client.callTool({ name: "pipe_claim", arguments: { action: "claim", text: "docs", files: ["README.md"] } });
  assert.doesNotMatch(await who(), /CLAIMED/);
});

test("HIVEWIRE_TOKEN_FILE picks the member over a shared --token-file", async t => {
  const cloud = await startFakeCloud(), client = await cloudClient(t, cloud, temp => ({ HIVEWIRE_TOKEN_FILE: path.join(temp, "b.txt") }));
  await client.callTool({ name: "pipe_send", arguments: { to: "c", text: "hi" } });
  assert.equal(cloud.store.messages.at(-1).from, "b");
});
