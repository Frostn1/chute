import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = value => appendFileSync(process.env.FAKE_LOG, JSON.stringify(value) + "\n");
log({ argv: process.argv.slice(2) });
let timer = null, queued = [];
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
function turn(line) { send({ type: "user", message: line.message }); send({ type: "assistant", message: { usage: { input_tokens: 2, cache_read_input_tokens: 49287, cache_creation_input_tokens: 25900, output_tokens: 6 }, content: [{ type: "tool_use", name: "Bash", input: { command: "slow" } }] } }); send({ type: "assistant", parent_tool_use_id: "toolu_sub", message: { usage: { input_tokens: 9000, output_tokens: 1 }, content: [] } }); timer = setTimeout(done, Number(process.env.FAKE_TOOL_MS || 120000)); }
function done() { timer = null; send({ type: "result", subtype: "success", total_cost_usd: 0.0159, modelUsage: { "claude-haiku-5-5": { contextWindow: 1000000 } } }); const next = queued.shift(); if (next) turn(next); }
createInterface({ input: process.stdin }).on("line", raw => {
  const line = JSON.parse(raw); log({ ts: Date.now(), line });
  if (line.type === "control_request" && timer) { clearTimeout(timer); timer = null; send({ type: "control_response", response: { subtype: "success", request_id: line.request_id, response: { still_queued: [] } } }); send({ type: "result", subtype: "error_during_execution" }); const next = queued.shift(); if (next) turn(next); return; }
  if (line.type === "user") { if (timer) queued.push(line); else turn(line); }
});
