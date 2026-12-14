import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
// Fake "codex app-server": every turn starts a command that runs until the turn is interrupted.
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
let turns = 0;
createInterface({ input: process.stdin }).on("line", raw => {
  const line = JSON.parse(raw); appendFileSync(process.env.FAKE_LOG, JSON.stringify(line) + "\n");
  const reply = result => send({ id: line.id, result });
  if (line.method === "initialize") reply({});
  if (line.method === "thread/start") reply({ thread: { id: "th" } });
  if (line.method === "turn/start") { const id = `turn-${++turns}`; reply({ turn: { id } }); send({ method: "item/started", params: { item: { type: "commandExecution", id: `cmd-${turns}` } } }); }
  if (line.method === "turn/steer") reply({});
  if (line.method === "turn/interrupt") { reply({}); send({ method: "turn/completed", params: { turn: { id: line.params.turnId } } }); }
});
