import test from "node:test";
import assert from "node:assert/strict";
import { computeHop, isPleasantry, rateCheck, vocabulary } from "../lib/guard.mjs";

test("recognizes pleasantries and substantive messages", () => {
  const names = ["codex-1", "claude-1"];
  for (const text of ["thanks!", "@codex-1 thank you so much 🙏", "you're welcome, anytime", "glad to help!"])
    assert.equal(isPleasantry(text, names), true, text);
  for (const text of ["thanks, the answer is 4 files", "what step are you on?"])
    assert.equal(isPleasantry(text, names), false, text);
  for (const kind of ["question", "answer", "correction", "ack"])
    assert.equal(isPleasantry({ text: "thanks", kind, memberNames: names }), false, kind);
  assert.ok(vocabulary.has("thanks"));
});

test("hop chain reaches 1, 2, 3 and resets after substantive text", () => {
  const first = { from: "a", to: "b", pleasantry: true };
  assert.equal(computeHop({ msg: first, parent: null }), 1);
  const p1 = { from: "b", to: "a", pleasantry: true, status: "ok", hop: 1 };
  assert.equal(computeHop({ msg: first, parent: p1 }), 2);
  const p2 = { from: "b", to: "a", pleasantry: true, status: "ok", hop: 2 };
  assert.equal(computeHop({ msg: first, parent: p2 }), 3);
  assert.equal(computeHop({ msg: { ...first, pleasantry: false }, parent: p2 }), 0);
  const substantive = { from: "b", to: "a", pleasantry: false, status: "ok", hop: 0 };
  assert.equal(computeHop({ msg: first, parent: substantive }), 1);
});

test("rate limit enforces both sliding windows", () => {
  const now = 100_000;
  assert.deepEqual(rateCheck([now - 9_000, now - 8_000, now - 7_000, now - 6_000, now - 5_000], now), { ok: true, retry_after_ms: 0 });
  assert.deepEqual(rateCheck([now - 9_000, now - 8_000, now - 7_000, now - 6_000, now - 5_000, now - 4_000], now), { ok: false, retry_after_ms: 1000 });
  const twenty = Array.from({ length: 20 }, (_, i) => now - 59_000 + i * 2_500);
  assert.deepEqual(rateCheck(twenty, now), { ok: false, retry_after_ms: 1000 });
  assert.deepEqual(rateCheck([now - 60_000, now - 10_000], now), { ok: true, retry_after_ms: 0 });
});

test("hyphenated member names count as addressing", () => {
  assert.equal(isPleasantry("thanks bot-b!", ["bot-a", "bot-b"]), true);
  assert.equal(isPleasantry("thanks claude-1, the total is 4", ["claude-1"]), false);
});

test("sub-member names count as addressing", () => {
  assert.equal(isPleasantry("@alice/sim: thanks", ["alice/sim"]), true);
});
