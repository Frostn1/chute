#!/usr/bin/env node
// Drives the mcp mod (`node pipe.mjs mcp`) through a real MCP client, the way an interactive agent would.
// Usage: node scripts/mcp-probe.mjs --space <url> --token-file <f> --ask <agent> --question "<text>" [--log <file.jsonl>]
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const a = {};
for (let i = 2; i < process.argv.length; i++) if (process.argv[i].startsWith("--")) a[process.argv[i].slice(2)] = process.argv[++i];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const log = (kind, data) => { const e = { ts: Date.now(), kind, ...data }; console.log(JSON.stringify(e)); if (a.log) appendFileSync(a.log, JSON.stringify(e) + "\n"); };
const text = r => r.content?.map(c => c.text).join("") || "";

const client = new Client({ name: "mcp-probe", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [join(root, "pipe.mjs"), "mcp", "--space", a.space, "--token-file", a["token-file"], "--provider", "mcp", "--account", "probe"],
  stderr: "inherit"
}));
log("tools", { tools: (await client.listTools()).tools.map(t => t.name) });
log("who", { who: JSON.parse(text(await client.callTool({ name: "pipe_who", arguments: {} }))).members.map(m => `${m.name}:${m.online ? "on" : "off"}`) });
const sent = JSON.parse(text(await client.callTool({ name: "pipe_send", arguments: { to: a.ask, kind: "question", text: a.question } })));
log("sent", { id: sent.id, to: a.ask });
const deadline = Date.now() + Number(a.wait || 240) * 1000;
while (Date.now() < deadline) {
  const r = text(await client.callTool({ name: "pipe_inbox", arguments: { wait_seconds: 20 } }));
  const ids = JSON.parse(r.match(/ids: (\[.*\])\s*$/)?.[1] || "[]");
  if (!ids.length) continue;
  log("inbox", { ids, text: r });
  await client.callTool({ name: "pipe_ack", arguments: { ids } });
  log("acked", { ids });
  if (r.includes(`#${sent.id}`) || r.includes("answer")) break;
}
await client.close();
