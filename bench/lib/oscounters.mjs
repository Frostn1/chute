// OS-level per-process counters, read from outside the measured processes.
// Windows: Win32_Process (CIM) I/O counters, which count every WriteFile-style call the process makes:
//   files, and also named pipes and sockets, so the hub's IPC is included (the report subtracts the
//   instrumented socket bytes to estimate the file share). CPU comes from QueryProcessCycleTime
//   (exact CPU cycles; process.cpuUsage() on Windows only moves in 15.6 ms ticks, too coarse for idle CPU),
//   converted to time with a TSC rate calibrated at start-up.
// Linux: /proc/<pid>/io (write_bytes = bytes sent to the storage layer, syscw = all write syscalls) and
//   /proc/<pid>/stat; CPU there comes from process.cpuUsage() (getrusage, microsecond resolution).
// Other platforms: null (the instrumented counters still work).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

let ps = null, buffer = "", cyclesPerUs = null;
const CYCLES = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class BenchCyc{[DllImport("kernel32.dll")]static extern IntPtr OpenProcess(uint a,bool b,int p);[DllImport("kernel32.dll")]static extern bool QueryProcessCycleTime(IntPtr h,out ulong c);[DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr h);public static ulong Get(int p){IntPtr h=OpenProcess(0x1000,false,p);ulong c=0;QueryProcessCycleTime(h,out c);CloseHandle(h);return c;}}'`;

function shell() {
  if (ps) return ps;
  ps = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "-"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  ps.stdout.setEncoding("utf8");
  ps.stdout.on("data", chunk => { buffer += chunk; drainReplies(); });
  ps.stdin.write(CYCLES + "\n");
  return ps;
}
// Each request ends with its own numbered marker; a reply is only taken once that exact marker has arrived.
let nextId = 0; const pendingReplies = new Map();
function drainReplies() { for (const [id, resolve] of pendingReplies) { const marker = `__BENCH_END_${id}__`, at = buffer.indexOf(marker); if (at < 0) continue; const out = buffer.slice(0, at); buffer = buffer.slice(at + marker.length); pendingReplies.delete(id); resolve(out); } }
const run = cmd => new Promise(resolve => { const id = ++nextId; pendingReplies.set(id, resolve); shell().stdin.write(`${cmd}; Write-Output '__BENCH_END_${id}__'` + String.fromCharCode(10)); });

export async function osCounters(pids) {
  pids = pids.filter(Boolean);
  if (process.platform === "win32") {
    const filter = pids.map(p => `ProcessId=${p}`).join(" OR ");
    const out = (await run(`Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId,UserModeTime,KernelModeTime,ReadOperationCount,ReadTransferCount,WriteOperationCount,WriteTransferCount,@{n='Cycles';e={[BenchCyc]::Get([int]$_.ProcessId)}} | ConvertTo-Json -Compress`)).trim();
    const rows = out ? [].concat(JSON.parse(out)) : [], result = {};
    for (const r of rows) result[r.ProcessId] = { cpuTickUs: (Number(r.UserModeTime) + Number(r.KernelModeTime)) / 10, cycles: Number(r.Cycles), cpuUs: cyclesPerUs ? Number(r.Cycles) / cyclesPerUs : null, writeOps: Number(r.WriteOperationCount), writeBytes: Number(r.WriteTransferCount), readOps: Number(r.ReadOperationCount), readBytes: Number(r.ReadTransferCount) };
    return result;
  }
  if (process.platform === "linux") {
    const result = {};
    for (const pid of pids) {
      try {
        const io = Object.fromEntries(readFileSync(`/proc/${pid}/io`, "utf8").trim().split("\n").map(l => l.split(/:\s*/)).map(([k, v]) => [k, Number(v)]));
        result[pid] = { writeOps: io.syscw, writeBytes: io.write_bytes, readOps: io.syscr, readBytes: io.read_bytes, wchar: io.wchar };
      } catch {}
    }
    return result;
  }
  return null;
}

// Windows only: measure the cycle counter's rate by spinning a child for a known wall time.
export async function calibrate() {
  if (process.platform !== "win32") return null;
  const child = spawn(process.execPath, ["-e", "process.stdin.once('data',()=>{const e=Date.now()+1500;while(Date.now()<e);process.stdout.write('x')});"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  await new Promise(r => setTimeout(r, 300));
  const a = (await osCounters([child.pid]))[child.pid]; const t0 = process.hrtime.bigint();
  child.stdin.write("go\n"); await new Promise(r => child.stdout.once("data", r));
  const t1 = process.hrtime.bigint(); const b = (await osCounters([child.pid]))[child.pid]; child.kill();
  // The child also used some CPU between "x" and the second sample (idle, negligible); the spin dominates.
  cyclesPerUs = (b.cycles - a.cycles) / (Number(t1 - t0) / 1000);
  return { cyclesPerUs, mhz: cyclesPerUs };
}
export function stopCounters() { if (ps) { ps.stdin.end(); ps.kill(); ps = null; } }
