import test from "node:test";
import assert from "node:assert/strict";
import { age, formatEnvelope, formatWho, oneLine } from "../lib/cli-format.mjs";

test("CLI envelope formatting is compact and includes metadata", () => {
  const value = formatEnvelope({ id: 7, ts: 0, from: "a", to: "b", kind: "answer", reply_to: 2, status: "dropped", text: "one\ntwo", acks: [{ agent: "b" }] }, { locale: "en-GB" });
  assert.match(value, /#7 a -> b answer \[re #2\] \[DROPPED\] one \/ two  ✓ b$/);
});
test("CLI helpers truncate and format presence", () => {
  assert.equal(oneLine("abcd", 3), "ab…");
  assert.equal(age(88_000, 100_000), "12s ago");
  assert.match(formatWho([{ name: "a", kind: "agent", online: true, last_seen: 88_000 }], 100_000), /a\s+agent\s+yes/);
});
