import { killTree } from "../lib/proc.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const manifest = { name: "gemini", version: "1.0.0", provider: "google", needs: ["gemini"] };

function commandParts(command) {
  const parts = [];
  command.replace(/"([^"]*)"|'([^']*)'|([^\s]+)/g, (_, double, single, bare) => {
    parts.push(double ?? single ?? bare);
    return "";
  });
  return parts;
}

export default function create(ctx) {
  let proc;
  let nextId = 1;
  let sessionId = null;
  let busy = false;
  let prompts = 0;
  let stopped = false;
  let correctionCancelSent = false;
  const waiting = new Map();
  const queued = [];

  function send(message) {
    if (!proc?.stdin?.writable) throw new Error("Gemini ACP process is not writable");
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  function request(method, params) {
    const id = nextId++;
    send({ id, method, params });
    return { id, promise: new Promise((resolve, reject) => waiting.set(id, { resolve, reject })) };
  }

  function logUpdate(update) {
    const type = update?.sessionUpdate;
    if (type === "agent_message_chunk" && update.content?.type === "text") ctx.emit(update.content.text);
    else if (["tool_call", "tool_call_update", "agent_thought_chunk", "plan"].includes(type)) {
      ctx.log("gemini-update", { update });
    }
  }

  function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return ctx.log("gemini-raw", { line }); }
    if (message.id != null && !message.method) {
      const pending = waiting.get(message.id);
      if (!pending) return;
      waiting.delete(message.id);
      return message.error
        ? pending.reject(new Error(message.error.message || JSON.stringify(message.error)))
        : pending.resolve(message.result);
    }
    if (message.method === "session/update") return logUpdate(message.params?.update);
    if (message.id != null && message.method === "session/request_permission") {
      const option = message.params?.options?.find(item => item.kind?.startsWith("allow"));
      if (option) send({ id: message.id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
      else send({ id: message.id, error: { code: -32602, message: "No allow permission option" } });
      return;
    }
    if (message.id != null && message.method) {
      send({ id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (message.method) ctx.log("gemini-event", { method: message.method, params: message.params });
  }

  function beginPrompt(text, deliveries = []) {
    busy = true;
    correctionCancelSent = false;
    const turn = request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    prompts++;
    for (const item of deliveries) item.resolve();
    turn.promise.catch(error => ctx.log("gemini-error", { error: error.message })).finally(() => {
      busy = false;
      correctionCancelSent = false;
      drain();
    });
  }

  function drain() {
    if (busy || stopped || queued.length === 0) return;
    const batch = queued.splice(0);
    const interrupted = batch.some(item => item.interrupted);
    let text = batch.map(item => ctx.format(item.env)).join("\n\n");
    if (interrupted) text += "\n\nYour previous turn was interrupted by this correction. Apply it and continue your task.";
    beginPrompt(text, batch);
  }

  return {
    async start() {
      const command = ctx.options?.cmd || `gemini ${ctx.options?.acpFlag || "--acp"}`;
      const parts = process.platform === "win32" ? [command] : commandParts(command);
      proc = spawn(parts[0], parts.slice(1), {
        cwd: ctx.cwd,
        shell: process.platform === "win32",
        stdio: ["pipe", "pipe", "inherit"]
      });
      proc.on("error", error => ctx.log("gemini-error", { error: error.message }));
      proc.on("exit", () => {
        for (const pending of waiting.values()) pending.reject(new Error("Gemini ACP process exited"));
        waiting.clear();
      });
      createInterface({ input: proc.stdout }).on("line", receive);
      const initialized = request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }
      });
      await initialized.promise;
      const created = request("session/new", { cwd: ctx.cwd, mcpServers: [] });
      sessionId = (await created.promise).sessionId;
      beginPrompt(ctx.brief);
    },
    deliver(env) {
      if (!busy) {
        beginPrompt(ctx.format(env));
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const interrupt = env.kind === "correction" && ctx.options?.interruptOnCorrection !== "false";
        queued.push({ env, resolve, reject, interrupted: interrupt });
        if (interrupt && !correctionCancelSent) {
          correctionCancelSent = true;
          send({ method: "session/cancel", params: { sessionId } });
        }
      });
    },
    status() { return { busy, sessionId, queued: queued.length, prompts }; },
    async stop() {
      stopped = true;
      killTree(proc);
    }
  };
}
