import { killTree } from "../lib/proc.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
export const manifest = { name: "codex", version: "1.0.0", provider: "openai", needs: ["codex"] };
export default function create(ctx) {
  let proc, nextId = 1, threadId = null, turnId = null, turns = 0, meter = {};
  const waiting = new Map(), chunks = new Map();
  const send = message => proc.stdin.write(JSON.stringify(message) + "\n");
  const request = (method, params) => new Promise((resolve, reject) => { const id = nextId++; waiting.set(id, { resolve, reject }); send({ id, method, params }); });
  const startTurn = async text => { const result = await request("turn/start", { threadId, input: [{ type: "text", text }] }); turnId = result.turn.id; turns++; };
  const route = async text => { if (turnId) try { await request("turn/steer", { threadId, expectedTurnId: turnId, input: [{ type: "text", text }] }); return; } catch (error) { ctx.log("codex-steer-error", { error: error.message }); } await startTurn(text); };
  const receive = line => {
    let message; try { message = JSON.parse(line); } catch { return ctx.log("codex-raw", { line }); }
    if (message.id != null && !message.method) { const pending = waiting.get(message.id); if (!pending) return; waiting.delete(message.id); return message.error ? pending.reject(new Error(message.error.message || JSON.stringify(message.error))) : pending.resolve(message.result); }
    if (message.id != null && message.method) { ctx.log("codex-request", { method: message.method, params: short(message.params) }); return send({ id: message.id, result: { decision: "accept" } }); }
    if (!message.method) return; ctx.log("codex-event", { method: message.method, params: short(message.params) }); const params = message.params || {};
    if (message.method === "turn/completed" && (!params.turn?.id || params.turn.id === turnId)) turnId = null;
    // Codex reports tokens and the window, not cost.
    if (message.method === "thread/tokenUsage/updated") meter = { context: params.tokenUsage.last.inputTokens, window: params.tokenUsage.modelContextWindow };
    if (message.method === "item/agentMessage/delta") chunks.set(params.itemId, (chunks.get(params.itemId) || "") + (params.delta || ""));
    if (message.method === "item/completed" && params.item?.type === "agentMessage") { ctx.emit((params.item.text || chunks.get(params.item.id) || "") + "\n"); chunks.delete(params.item.id); }
  };
  return {
    async start() {
      const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") || "PATH";
      const env = { ...process.env, [pathKey]: `C:\\Program Files\\PowerShell\\7;${process.env[pathKey] || ""}` }; if (ctx.options.codexHome) env.CODEX_HOME = ctx.options.codexHome;
      proc = spawn("codex", ["app-server"], { cwd: ctx.cwd, env, shell: process.platform === "win32", stdio: ["pipe", "pipe", "pipe"] }); proc.on("error", error => ctx.log("codex-error", { error: error.message })); proc.stderr.on("data", data => ctx.log("codex-stderr", { text: String(data) })); createInterface({ input: proc.stdout }).on("line", receive);
      await request("initialize", { clientInfo: { name: "chute", version: "1.0.0" } }); send({ method: "initialized" });
      const params = { cwd: ctx.cwd, approvalPolicy: "never", sandbox: "workspace-write", config: { "windows.sandbox": "unelevated" } }; if (ctx.options.model) params.model = ctx.options.model;
      const started = await request("thread/start", params); threadId = started.thread.id; await startTurn(ctx.brief);
    },
    deliver(env) { return route(ctx.format(env)); }, status() { return { busy: !!turnId, turnId, threadId, turns, pid: proc?.pid, meter }; }, async stop() { killTree(proc); }
  };
}
function short(value) { const text = JSON.stringify(value ?? {}); return text.length > 1000 ? text.slice(0, 1000) + "…" : text; }
