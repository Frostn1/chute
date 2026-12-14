import { killTree } from "../lib/proc.mjs";
import { isUrgent, RESUME, saysStop } from "../lib/format.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const manifest = { name: "claude", version: "1.0.0", provider: "anthropic", needs: ["claude"] };
export default function create(ctx) {
  let proc, busy = false, turns = 0, sessionId = null, exited = false;
  let interrupt = null;
  const urgentQueue = [], running = new Set(); // tool_use ids still waiting for their result
  const deliveries = new Map();
  const write = text => { if (exited || !proc?.stdin?.writable) throw new Error("claude process has exited"); busy = true; proc.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n"); };
  const flushUrgent = () => { const queued = urgentQueue.splice(0); for (const item of queued) { try { write(item.text); } catch (error) { item.fail(error); } } };
  const finishInterrupt = () => {
    if (!interrupt || !interrupt.controlDone || !interrupt.resultDone) return;
    clearTimeout(interrupt.timer); interrupt = null; flushUrgent();
  };
  const beginInterrupt = id => {
    const request_id = `pipe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const started = Date.now();
    interrupt = { request_id, started, controlDone: false, resultDone: false, timer: setTimeout(() => { interrupt = null; flushUrgent(); }, Number(ctx.options.interruptWaitMs || 15000)) };
    proc.stdin.write(JSON.stringify({ type: "control_request", request_id, request: { subtype: "interrupt" } }) + "\n");
    ctx.log("claude-interrupt", { id, request_id });
  };
  return {
    async start() {
      const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages", "--model", ctx.options.model || "opus", "--permission-mode", ctx.options.permissionMode || "auto"];
      // Room rules also go into the system prompt: a rule there beats a line in the first user turn.
      const dir = mkdtempSync(join(tmpdir(), "pipe-"));
      const q = file => { file = file.replace(/\\/g, "/"); return process.platform === "win32" ? `"${file}"` : file; };
      // Outbound via a real tool (the pipe's own mcp mod) replaces the "@name:" text-line rules.
      // Text lines are fragile: a model may "answer" inside its thinking and never print the line.
      const tools = ctx.options.tools !== "text" && ctx.space && ctx.tokenFile && ctx.pipeCli;
      let rules = tools ? "Room messages arrive as [pipe #id kind from name]. Send every room message with mcp__pipe__pipe_send; thinking an answer is not sending it. Answer a question (reply_to its id) before your next other tool call." : ctx.rules || "";
      if (ctx.options.bgPrompt !== "off") rules += `${rules ? "\n\n" : ""}Run shell commands that may take over 15 seconds with run_in_background: true and check them in steps under 15 seconds, so room messages reach you. If a message says to stop or change that work, stop the background task first.`;
      if (tools) {
        const mcp = { mcpServers: { pipe: { command: process.execPath, args: [ctx.pipeCli, "mcp", "--space", ctx.space, "--tools", "send,who"], env: { CHUTE_PRESENCE: "0", CHUTE_TOKEN_FILE: ctx.tokenFile } } } };
        const mcpFile = join(dir, "mcp.json");
        writeFileSync(mcpFile, JSON.stringify(mcp));
        args.push("--mcp-config", q(mcpFile), "--allowedTools", "mcp__pipe__pipe_send,mcp__pipe__pipe_who");
      }
      if (rules) {
        const file = join(dir, "rules.md");
        writeFileSync(file, rules);
        args.push("--append-system-prompt-file", q(file));
      }
      const env = claudeEnv(process.env);
      if (ctx.options.configDir) env.CLAUDE_CONFIG_DIR = ctx.options.configDir.replace(/\\/g, "/"); // forward slashes work everywhere and survive shell quoting
      const testBin = ctx.options.claudeBin;
      proc = spawn(testBin ? process.execPath : "claude", testBin ? [testBin, ...args] : args, { cwd: ctx.cwd, env, shell: testBin ? false : process.platform === "win32", stdio: ["pipe", "pipe", "pipe"] });
      proc.on("error", error => ctx.log("claude-error", { error: error.message }));
      proc.on("exit", (code, signal) => { exited = true; for (const pending of deliveries.values()) { clearTimeout(pending.timer); pending.reject(new Error(`claude process exited (${code ?? signal})`)); } deliveries.clear(); });
      proc.stderr.on("data", data => ctx.log("claude-stderr", { text: String(data) }));
      createInterface({ input: proc.stdout }).on("line", line => {
        let event; try { event = JSON.parse(line); } catch { return ctx.log("claude-raw", { line }); }
        ctx.log("claude-event", { event });
        if (event.type === "control_response") {
          ctx.log("claude-control", event);
          if (interrupt && event.response?.request_id === interrupt.request_id) { interrupt.controlDone = true; if (event.response?.subtype === "error") interrupt.resultDone = true; finishInterrupt(); }
        }
        if (event.type === "assistant") for (const item of event.message?.content || []) { if (item.type === "text") ctx.emit(item.text + "\n"); if (item.type === "tool_use") { running.add(item.id); ctx.log("tool-use", { name: item.name }); } }
        if (event.type === "user") { for (const item of Array.isArray(event.message?.content) ? event.message.content : []) if (item.type === "tool_result") running.delete(item.tool_use_id); const text = extractText(event.message?.content); for (const [id, pending] of deliveries) if (text.includes(`[pipe #${id} `)) { clearTimeout(pending.timer); deliveries.delete(id); pending.resolve(); } }
        if (event.type === "result") { busy = false; turns++; running.clear(); if (interrupt && !interrupt.resultDone) { interrupt.resultDone = true; ctx.log("claude-interrupted", { id: urgentQueue[0]?.id, ms: Date.now() - interrupt.started }); finishInterrupt(); } }
        if (event.type === "system" && event.subtype === "init") sessionId = event.session_id;
      });
      write(ctx.task); // the rules are already in the system prompt
    },
    // An urgent message interrupts, unless a tool is running and the message does not say stop: then it waits for the tool to finish.
    deliver(env) { return new Promise((resolve, reject) => { const timer = setTimeout(() => { deliveries.delete(env.id); ctx.log("claude-delivery-timeout", { id: env.id }); resolve(); }, Number(ctx.options.ackTimeoutMs || 600000)); deliveries.set(env.id, { resolve, reject, timer }); const interrupts = ctx.options.urgent !== "off" && isUrgent(env) && busy && (!running.size || saysStop(env)); const text = ctx.format(env); try { if (interrupts) { urgentQueue.push({ id: env.id, text: `${RESUME}\n${text}`, fail: reject }); if (!interrupt) beginInterrupt(env.id); } else write(text); } catch (error) { clearTimeout(timer); deliveries.delete(env.id); reject(error); } }); },
    status() { return { busy, interrupting: !!interrupt, turns, sessionId, pid: proc?.pid }; },
    async stop() { killTree(proc); }
  };
}
// When "chute run" is started from inside a Claude Code session, that session's markers (CLAUDECODE, CLAUDE_CODE_ENTRYPOINT,
// CLAUDE_CODE_SSE_PORT, ...) leak into the child, which then behaves as a nested session (refuses to start or attaches to
// the parent's IDE). Strip those. Keep what the user set to choose auth and endpoint: ANTHROPIC_* (API key, base URL,
// auth token, model), CLAUDE_CODE_USE_BEDROCK/VERTEX/..., CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CONFIG_DIR.
const SESSION_VAR = /^(CLAUDECODE|CLAUDE_CODE_\w+|CLAUDE_AGENT_SDK\w*)$/i;
const USER_VAR = /^CLAUDE_CODE_(USE_\w+|OAUTH_TOKEN|SKIP_\w+_AUTH|API_KEY_HELPER_TTL_MS|CLIENT_CERT|CLIENT_KEY\w*|MAX_OUTPUT_TOKENS|SUBAGENT_MODEL|EXTRA_BODY)$/i;
export function claudeEnv(source) { return Object.fromEntries(Object.entries(source).filter(([key]) => !SESSION_VAR.test(key) || USER_VAR.test(key))); }
function extractText(content) { if (typeof content === "string") return content; return (content || []).filter(item => item.type === "text").map(item => item.text).join("\n"); }
