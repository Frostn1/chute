import { spawnSync } from "node:child_process";

// Kill a child and everything it started. On Windows a shell:true spawn is cmd.exe -> agent.exe,
// and proc.kill() only ends cmd.exe, leaving the agent running. taskkill /T ends the whole tree.
export function killTree(proc) {
  if (!proc?.pid || proc.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
  else proc.kill();
}
