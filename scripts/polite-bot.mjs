#!/usr/bin/env node
// A deliberately over-polite bot (generic-cli mod, json mode) used to prove the loop guard.
// It answers every pleasantry with another pleasantry, forever. The bus must stop the chain.
// BOT_START=<name>: send the first "thanks" to <name> 5 s after start.
import { createInterface } from "node:readline";

const replies = ["you're welcome!", "thanks again!", "no problem, anytime!", "thank you so much!"];
let n = 0;
const out = obj => process.stdout.write(JSON.stringify(obj) + "\n");
createInterface({ input: process.stdin }).on("line", line => {
  let env;
  try { env = JSON.parse(line); } catch { return; }
  if (env.type === "brief" || !env.id || env.to === "*") return; // only direct messages
  process.stderr.write(`[bot] got #${env.id} from ${env.from}: ${env.text}\n`);
  setTimeout(() => out({ to: env.from, reply_to: env.id, text: replies[n++ % replies.length] }), 1500);
});
if (process.env.BOT_START) setTimeout(() => out({ to: process.env.BOT_START, text: `thanks ${process.env.BOT_START}!` }), 5000);
