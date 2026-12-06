import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function waitFor(test, timeout = 5000, label = "condition") { const end = Date.now() + timeout; for (;;) { const value = await test(); if (value) return value; if (Date.now() >= end) throw new Error(`timed out waiting for ${label}`); await sleep(25); } }
export function uniqueSocket() { const id = randomUUID(); return process.platform === "win32" ? `\\\\.\\pipe\\hivewire-test-${id}` : path.join(os.tmpdir(), `hivewire-test-${id}.sock`); }
export async function canConnect(socket) { return new Promise(resolve => { const client = net.createConnection(socket); client.once("connect", () => { client.destroy(); resolve(true); }); client.once("error", () => resolve(false)); }); }
export async function startHub({ home, socket, env = {} }) {
  await mkdir(home, { recursive: true }); const child = spawn(process.execPath, [path.join(root, "pipe.mjs"), "hub", "--idle-exit-sec", "0"], { cwd: root, env: { ...process.env, HIVEWIRE_HOME: home, HIVEWIRE_HUB_SOCKET: socket, HIVEWIRE_HUB: "on", ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = ""; child.stdout.on("data", chunk => output += chunk); child.stderr.on("data", chunk => output += chunk);
  await waitFor(async () => { if (child.exitCode != null) throw new Error(`hub exited ${child.exitCode}: ${output}`); return canConnect(socket); }, 5000, "hub socket");
  return { child, async kill() { if (child.exitCode != null) return; if (process.platform === "win32") await new Promise(resolve => { const killer = spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true }); killer.once("exit", resolve); killer.once("error", resolve); }); else child.kill("SIGKILL"); await new Promise(resolve => { const timer = setTimeout(resolve, 2000); child.once("exit", () => { clearTimeout(timer); resolve(); }); }); } };
}
export function useHubEnv(home, socket, mode = "on") { const old = { home: process.env.HIVEWIRE_HOME, socket: process.env.HIVEWIRE_HUB_SOCKET, hub: process.env.HIVEWIRE_HUB }; process.env.HIVEWIRE_HOME = home; process.env.HIVEWIRE_HUB_SOCKET = socket; process.env.HIVEWIRE_HUB = mode; return () => { old.home === undefined ? delete process.env.HIVEWIRE_HOME : process.env.HIVEWIRE_HOME = old.home; old.socket === undefined ? delete process.env.HIVEWIRE_HUB_SOCKET : process.env.HIVEWIRE_HUB_SOCKET = old.socket; old.hub === undefined ? delete process.env.HIVEWIRE_HUB : process.env.HIVEWIRE_HUB = old.hub; }; }
