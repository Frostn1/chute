import { test } from "node:test";
import assert from "node:assert/strict";
import { projectPage } from "../worker/src/pages.js";

// The project page threw ReferenceError (an undefined `board`) for every signed-in visit since 0.1.0.
test("project page renders for an owner", () => {
  const html = projectPage({ project: { name: "team", share_hash: null }, role: "owner", user: { handle: "alice" }, ownerCount: 1, members: [{ handle: "alice", role: "owner", online: true, agents: ["claude"] }] }, "https://chute.example");
  assert.match(html, /<h1[^>]*>team<\/h1>/);
  assert.match(html, /Leave room/);
  assert.match(html, /href="\/p\/team">Back to the room/);
});
