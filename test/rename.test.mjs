import test from "node:test";
import assert from "node:assert/strict";
import { forms, rewrite, validName } from "../scripts/rename.mjs";

test("name forms", () => {
  assert.deepEqual(forms("hivewire"), { lower: "hivewire", upper: "HIVEWIRE", title: "Hivewire" });
  assert.deepEqual(forms("agent-room"), { lower: "agent-room", upper: "AGENT_ROOM", title: "Agent Room" });
  assert.equal(validName("agent-room"), true);
  for (const bad of ["", "Agent", "a--b", "-a", "a_b", "1abc"]) assert.equal(validName(bad), false, bad);
});

test("rewrite touches whole tokens only and round-trips", () => {
  const original = "Hivewire: npx hivewire mcp; HIVEWIRE_HOME=~/.hivewire; worker hivewire-worker; not pipenames or xpipename";
  const there = rewrite(original, "hivewire", "agent-room");
  assert.equal(there.text, "Agent Room: npx agent-room mcp; AGENT_ROOM_HOME=~/.agent-room; worker agent-room-worker; not pipenames or xpipename");
  assert.equal(there.count, 5);
  assert.equal(rewrite(there.text, "agent-room", "hivewire").text, original);
});

test("an escape sequence before the name is a boundary", () => {
  const source = String.raw`const footer = "\n---\nHIVEWIRE: you are x";`;
  assert.equal(rewrite(source, "hivewire", "agent-room").text, String.raw`const footer = "\n---\nAGENT_ROOM: you are x";`);
});
