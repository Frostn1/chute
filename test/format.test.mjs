import test from "node:test";
import assert from "node:assert/strict";
import { formatForAgent, parseDirectives, ROOM_RULES } from "../lib/format.mjs";

test("formatForAgent formats targets and hints", () => {
  assert.match(formatForAgent({ id: 17, kind: "question", from: "codex", to: "me", text: "Status?" }), /^\[pipe #17 question from codex\] answer #17 before your next tool call\nStatus\?$/);
  const correction = formatForAgent({ id: 18, kind: "correction", from: "human", to: "*", text: "Fix it" });
  assert.equal(correction, "[pipe #18 correction from human to all] URGENT: apply now, then continue.\nFix it");
});

test("parseDirectives parses lines, blocks, wrappers, and ignores fences", () => {
  assert.deepEqual(parseDirectives("@all: done\n@bob answer #17: yes"), [
    { to: "*", kind: "msg", reply_to: null, text: "done" },
    { to: "bob", kind: "answer", reply_to: 17, text: "yes" }
  ]);
  assert.deepEqual(parseDirectives("**@bob question: first <<<**\nsecond\n>>>"), [{ to: "bob", kind: "question", reply_to: null, text: "first\nsecond" }]);
  assert.deepEqual(parseDirectives("```\n@bob: nope\n```"), []);
});

test("parseDirectives accepts sub-member names", () => {
  assert.deepEqual(parseDirectives("@alice/sim answer #4: done"), [{ to: "alice/sim", kind: "answer", reply_to: 4, text: "done" }]);
});

test("ROOM_RULES names other members and required behavior", () => {
  const rules = ROOM_RULES("me", [{ name: "me", provider: "openai" }, { name: "alice", provider: "anthropic" }]);
  assert.match(rules, /alice \(anthropic\)/); assert.match(rules, /never leave a question unanswered/i); assert.match(rules, /Never send pure thank-you/i);
});

test("a non-numeric #tag is ignored, not fatal", () => {
  assert.deepEqual(parseDirectives("@codex-1 question #q1: what is up?"), [{ to: "codex-1", kind: "question", reply_to: null, text: "what is up?" }]);
});
