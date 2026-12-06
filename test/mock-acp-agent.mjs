import { createInterface } from "node:readline";

let nextSession = 1;
let nextRequest = 1000;
const turns = new Map();
const pendingPermissions = new Map();

function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function prompt(message) {
  const text = message.params?.prompt?.map(item => item.text || "").join("") || "";
  const turn = { cancelled: false };
  turns.set(message.params.sessionId, turn);
  let permissionText = "";
  if (text.includes("TOOL")) {
    const id = nextRequest++;
    const outcome = new Promise(resolve => pendingPermissions.set(id, resolve));
    send({ id, method: "session/request_permission", params: {
      sessionId: message.params.sessionId,
      toolCall: { toolCallId: "mock-tool", title: "Mock tool" },
      options: [
        { optionId: "deny", kind: "reject_once", name: "Deny" },
        { optionId: "allow", kind: "allow_once", name: "Allow" }
      ]
    } });
    permissionText = ` permission=${JSON.stringify(await outcome)}`;
  }
  const pipe = text.match(/\[pipe #(\d+) /);
  const pieces = ["mock ", `got${permissionText} `, pipe ? `${text}\n@manager answer #${pipe[1]}: mock got it` : text];
  const interval = text.includes("SLOW") ? 1000 : 100;
  for (const piece of pieces) {
    await Promise.race([delay(interval), new Promise(resolve => turn.wake = resolve)]);
    if (turn.cancelled) {
      turns.delete(message.params.sessionId);
      return send({ id: message.id, result: { stopReason: "cancelled" } });
    }
    send({ method: "session/update", params: { sessionId: message.params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece }
    } } });
  }
  turns.delete(message.params.sessionId);
  send({ id: message.id, result: { stopReason: "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id != null && !message.method) {
    const resolve = pendingPermissions.get(message.id);
    if (resolve) { pendingPermissions.delete(message.id); resolve(message.result?.outcome); }
    return;
  }
  if (message.method === "initialize") return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (message.method === "session/new") return send({ id: message.id, result: { sessionId: `mock-${nextSession++}` } });
  if (message.method === "session/prompt") return void prompt(message);
  if (message.method === "session/cancel") {
    const turn = turns.get(message.params?.sessionId);
    if (turn) { turn.cancelled = true; turn.wake?.(); }
  }
});
