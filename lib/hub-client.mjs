import net from "node:net";
import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configPath, pipeHome } from "./creds.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function hubMode(url) {
  if (String(url).startsWith("local:")) return "on";
  if (process.env.CHUTE_HUB !== undefined) return normalizeMode(process.env.CHUTE_HUB);
  const config = hubConfig(); return normalizeMode(typeof config.hub === "object" && config.hub !== null ? config.hub.mode ?? "off" : config.hub ?? "off");
}
export function hubDurability() { const config = hubConfig(), value = process.env.CHUTE_HUB_SYNC ?? (typeof config.hub === "object" && config.hub !== null ? config.hub.durability : undefined) ?? "normal"; return normalizeDurability(value); }
function hubConfig() { let config = {}; try { config = JSON.parse(readFileSync(configPath(), "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; } return config; }
function normalizeMode(value) {
  value = String(value).toLowerCase();
  if (!["off", "auto", "on"].includes(value)) throw new Error(`invalid hub mode ${value}; expected off, auto, or on`);
  return value;
}
function normalizeDurability(value) { value = String(value).toLowerCase(); if (!["normal", "full"].includes(value)) throw new Error(`invalid hub durability ${value}; expected normal or full`); return value; }

export function hubSocketPath() {
  if (process.env.CHUTE_HUB_SOCKET) return process.env.CHUTE_HUB_SOCKET;
  if (process.platform === "win32") {
    const user = os.userInfo().username.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
    return `\\\\.\\pipe\\chute-${user}`;
  }
  return path.join(pipeHome(), "hub.sock");
}
export function hubKeyPath() { return path.join(pipeHome(), "hub", "hub.key"); }

function rawConnect(timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(hubSocketPath());
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error("hub connection timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); resolve(socket); });
    socket.once("error", error => { clearTimeout(timer); reject(error); });
  });
}

export async function ensureHub({ timeoutMs = 3000 } = {}) {
  const end = Date.now() + timeoutMs;
  let started = false, last;
  while (Date.now() < end) {
    try { return await rawConnect(Math.min(300, Math.max(1, end - Date.now()))); }
    catch (error) {
      last = error;
      if (!started && ["ENOENT", "ECONNREFUSED"].includes(error.code)) {
        started = true;
        const cli = process.env.CHUTE_LAUNCHER || fileURLToPath(new URL("../pipe.mjs", import.meta.url));
        const env = { ...process.env }; delete env.CHUTE_NO_MAIN;
        const args = [cli, "hub"], idle = process.env.CHUTE_HUB_IDLE_EXIT_SEC; if (idle !== undefined) args.push("--idle-exit-sec", idle);
        const outPath = path.join(pipeHome(), "hub", "hub.out"); mkdirSync(path.dirname(outPath), { recursive: true }); const out = openSync(outPath, "a");
        const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", out, out], windowsHide: true, env }); child.unref(); closeSync(out);
      }
      await sleep(75);
    }
  }
  throw last || new Error("hub unavailable");
}

async function authenticatedSocket(timeoutMs = 3000) {
  const socket = await ensureHub({ timeoutMs });
  const key = (await readFile(hubKeyPath(), "utf8")).trim();
  // The hub drops a connection that sends no auth within 2 s. If that happened during the read above, the close
  // event fired before any caller listened for it, and a request on this socket would wait forever.
  if (socket.destroyed) throw new Error("hub closed the connection before auth");
  socket.write(JSON.stringify({ type: "auth", key }) + "\n");
  return socket;
}

export async function connectHub({ timeoutMs = 3000 } = {}) { return authenticatedSocket(timeoutMs); }

export async function hubRequest({ url, token, method = "GET", path: requestPath = "", body, timeoutMs = 3000 }) {
  const socket = await authenticatedSocket(timeoutMs), rid = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let buffer = "", settled = false;
    const timer = setTimeout(() => socket.destroy(new Error("hub request timed out")), timeoutMs);
    const done = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(value); };
    socket.on("data", chunk => {
      buffer += chunk;
      if (buffer.length > 1_048_576) return done(new Error("hub response too large"));
      for (;;) {
        const at = buffer.indexOf("\n"); if (at < 0) break;
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        let frame; try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === "res" && frame.rid === rid) return done(null, frame);
      }
    });
    socket.once("error", error => done(error));
    socket.once("close", () => done(new Error("hub closed before response")));
    socket.write(JSON.stringify({ type: "req", rid, space: url, token, method, path: requestPath, body }) + "\n");
  });
}
