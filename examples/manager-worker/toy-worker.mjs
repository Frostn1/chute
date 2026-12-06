#!/usr/bin/env node
// A stand-in "agent" for the generic-cli mod (json mode), so you can try manager steering without an LLM.
// It counts up, posting progress to the manager every 5 s, and obeys corrections of the form "count by N" or "stop".
// Run it with:  hivewire run --mod generic-cli --opt cmd="node toy-worker.mjs" --agent worker --space ... --token-file worker.txt --brief brief.txt
import { createInterface } from "node:readline";

const manager = process.env.MANAGER || "manager";
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
let step = 1, value = 0, timer = null;

const tick = () => { value += step; out({ to: manager, kind: "progress", text: `count is ${value} (step ${step})` }); };

createInterface({ input: process.stdin }).on("line", line => {
  let env; try { env = JSON.parse(line); } catch { return; }
  if (env.type === "brief") { timer = setInterval(tick, 5000); return; }
  if (env.kind === "question") return out({ to: env.from, kind: "answer", reply_to: env.id, text: `I am at ${value}, counting by ${step}.` });
  if (env.kind !== "correction") return;
  const by = /count by (\d+)/i.exec(env.text || "");
  if (by) { step = Number(by[1]); return out({ to: env.from, kind: "ack", reply_to: env.id, text: `ok, counting by ${step} from now on` }); }
  if (/\bstop\b/i.test(env.text || "")) { clearInterval(timer); out({ to: env.from, kind: "answer", reply_to: env.id, text: `stopped at ${value}` }); setTimeout(() => process.exit(0), 200); }
});
