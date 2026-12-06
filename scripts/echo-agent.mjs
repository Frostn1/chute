import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  let value;
  try { value = JSON.parse(line); } catch { continue; }
  if (value.type === "brief") console.log("@all status: echo-agent up");
  else if (value.kind === "question") console.log(JSON.stringify({ to: value.from, kind: "answer", reply_to: value.id, text: "echo: " + value.text }));
}
