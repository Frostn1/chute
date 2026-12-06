import test from "node:test";
import assert from "node:assert/strict";
import { defaultAgentName } from "../src/oauth.js";

test("defaultAgentName sanitizes the client name and caps the result at 20 characters", () => {
  assert.equal(defaultAgentName("alice", "Claude Desktop"), "alice-claude-desktop");
  assert.equal(defaultAgentName("alice", "  Cursor / Remote!  "), "alice-cursor-remote");
  assert.equal(defaultAgentName("abcdefghijklmnopqrst", "Claude"), "abcdefghijklmnopqrst");
  assert.equal(defaultAgentName("alice", "!!!"), "alice-agent");
});
