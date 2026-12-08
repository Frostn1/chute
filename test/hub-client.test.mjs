import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fsp from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { startHub, uniqueSocket, useHubEnv } from "./hub-helpers.mjs";

// In a 3-agent bench on a loaded machine, an agent's pipe_send never returned and stalled it for 580 s: the hub drops
// a connection that sends no auth within 2 s, and the request started listening only after that close had fired.
test("a request the hub drops before auth fails instead of hanging", { timeout: 20000 }, async () => {
  const home = await mkdtemp(path.join(process.cwd(), ".tmp-client-")), socket = uniqueSocket(), restore = useHubEnv(home, socket), hub = await startHub({ home, socket });
  const readFile = fsp.readFile;
  fsp.readFile = async (file, ...rest) => { if (String(file).endsWith("hub.key")) await new Promise(resolve => setTimeout(resolve, 2500)); return readFile(file, ...rest); };
  syncBuiltinESMExports();
  try {
    const { hubRequest } = await import("../lib/hub-client.mjs");
    const pending = hubRequest({ url: "local:none", token: "op_x", path: "inbox", timeoutMs: 3000 }).then(() => "settled", () => "settled");
    assert.equal(await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("hung"), 8000))]), "settled");
  } finally { fsp.readFile = readFile; syncBuiltinESMExports(); restore(); await hub.kill(); await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
