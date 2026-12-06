import test from "node:test";
import assert from "node:assert/strict";
import { handleFrom, randomToken, sha256hex, signAccess, userCode, verifyAccess } from "../src/tokens.js";
import { PKG_NAME, PKG_VERSION, agentInstructions, installLines } from "../src/install.js";

test("access tokens round trip and reject tampering and expiry", async () => {
  const now = 1_800_000_000;
  const claims = { u: "u_1", h: "alice", p: "demo", a: "alice-codex", exp: now + 60 };
  const token = await signAccess("secret", claims);
  assert.deepEqual(await verifyAccess("secret", token, now), claims);
  assert.equal(await verifyAccess("secret", `${token}x`, now), null);
  assert.equal(await verifyAccess("wrong", token, now), null);
  assert.equal(await verifyAccess("secret", token, now + 61), null);
});

test("random tokens, hashes, handles and user codes", async () => {
  assert.match(randomToken("prt_"), /^prt_[A-Za-z0-9_-]{43}$/);
  assert.equal(await sha256hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(handleFrom("Alice.Smith+tag@example.com"), "alice-smith-tag");
  assert.equal(handleFrom("---"), "");
  assert.match(userCode(), /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
});

test("install lines include every documented surface and three instruction lines", () => {
  const lines = installLines("https://pipe.example/", "demo");
  assert.equal(lines[0].text, `claude mcp add ${PKG_NAME} -- npx -y ${PKG_NAME}@${PKG_VERSION} mcp --host https://pipe.example --project demo --as claude`);
  assert.ok(lines.some(line => line.text.includes("codex mcp add team_pipe")));
  assert.ok(lines.some(line => line.text === JSON.stringify({ mcpServers: { [PKG_NAME]: { url: "https://pipe.example/mcp/demo" } } })));
  assert.equal(agentInstructions("demo").length, 3);
});
