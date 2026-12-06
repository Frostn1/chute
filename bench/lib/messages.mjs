// The message set: deterministic (seeded), identical for every transport.
import { createHash } from "node:crypto";

export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Words from ordinary agent traffic: status lines, file paths, test output, diffs.
const WORDS = ("status running tests in src/lib/parser.ts 14 passed 2 failed see stack trace below " +
  "TypeError cannot read properties of undefined reading length at parseHeader line 88 " +
  "claimed task refactor auth middleware files src/auth/session.ts src/auth/token.ts " +
  "question which branch should I rebase onto main or release/1.4 answer rebase onto main " +
  "diff --git a/package.json b/package.json @@ -12,7 +12,8 @@ dependencies zod 3.25.0 " +
  "done wrote 3 files updated README build ok lint ok coverage 81.4% next step migrate schema " +
  "correction stop editing generated files only touch src/ and test/ use the existing helper").split(" ");

export function body(random, bytes) {
  let out = "";
  while (out.length < bytes) out += WORDS[Math.floor(random() * WORDS.length)] + " ";
  return out.slice(0, bytes);
}
export const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 16);

// Log-uniform sizes between 100 B and 4 KB: most agent messages are short, some carry a stack trace or a diff.
export function plan({ agents, messages, seed = 42, gapMs = 20 }) {
  const random = rng(seed), names = Array.from({ length: agents }, (_, i) => `agent-${i + 1}`), list = [];
  let at = 0;
  for (let i = 0; i < messages; i++) {
    const from = names[i % agents], others = names.filter(n => n !== from), to = others[Math.floor(random() * others.length)];
    const bytes = Math.round(Math.exp(Math.log(100) + random() * (Math.log(4096) - Math.log(100))));
    at += -Math.log(1 - random()) * gapMs; // exponential gaps: no phase-lock with a poll interval
    list.push({ seq: i, from, to, bytes, at: Math.round(at * 1000) / 1000, text: body(random, bytes) });
  }
  return { names, list };
}
