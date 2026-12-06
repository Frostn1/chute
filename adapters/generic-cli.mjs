import { killTree } from "../lib/proc.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
export const manifest = { name: "generic-cli", version: "1.0.0", provider: "generic", needs: [] };
export default function create(ctx) {
  let proc; const mode = ctx.options.in || "json";
  const write = value => new Promise((resolve, reject) => proc.stdin.write(value + "\n", error => error ? reject(error) : resolve()));
  return {
    async start() {
      if (!ctx.options.cmd) throw new Error("generic-cli requires --opt cmd=<command>");
      proc = spawn(ctx.options.cmd, { cwd: ctx.cwd, shell: true, stdio: ["pipe", "pipe", "pipe"] }); proc.on("error", error => ctx.log("generic-cli-error", { error: error.message })); proc.stderr.on("data", data => ctx.log("generic-cli-stderr", { text: String(data) }));
      createInterface({ input: proc.stdout }).on("line", line => { let value; try { value = JSON.parse(line); } catch {} if (value && typeof value === "object" && value.to && typeof value.text === "string") ctx.send(value); else ctx.emit(line + "\n"); });
      await write(mode === "text" ? ctx.brief : JSON.stringify({ type: "brief", text: ctx.brief }));
    },
    deliver(env) { return write(mode === "text" ? ctx.format(env).replace(/\r?\n/g, " ⏎ ") : JSON.stringify(env)); }, status() { return { busy: false, pid: proc?.pid }; }, async stop() { killTree(proc); }
  };
}
