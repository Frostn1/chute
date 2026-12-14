export const vocabulary = new Set([
  "thanks", "thank", "you", "so", "much", "a", "lot", "again", "ty", "thx",
  "welcome", "you're", "youre", "np", "no", "problem", "problemo", "anytime", "glad",
  "to", "help", "happy", "great", "nice", "cool", "awesome", "perfect", "appreciate",
  "appreciated", "it", "cheers", "likewise", "same", "too", "sure", "ok", "okay", "got",
  "will", "do", "sounds", "good", "all", "the", "best", "and", "for", "your", "that",
  "works", "👍", "🙏"
]);
export { vocabulary as VOCABULARY };

export function isPleasantry(text, memberNames = [], kind = "msg") {
  if (text && typeof text === "object") {
    kind = text.kind || "msg";
    memberNames = text.memberNames || memberNames;
    text = text.text;
  }
  if (["question", "answer", "correction", "ack"].includes(kind) || typeof text !== "string") return false;
  const names = new Set(memberNames.map(String).map(x => x.toLowerCase()));
  let value = text.toLowerCase().trim();
  value = value.replace(/^@?[a-z0-9][a-z0-9._-]{0,39}(?:\/[a-z0-9-]{1,32})?(?:\s*[:,;-]\s*|\s+)/, m => {
    const candidate = m.trim().replace(/^@/, "").replace(/[:,;-]+$/, "").trim();
    return names.has(candidate) || m.trim().startsWith("@") ? "" : m;
  });
  // Keep hyphens/dots inside words so member names like "bot-b" stay whole.
  const words = (value.match(/[\p{L}\p{N}'._-]+|👍|🙏/gu) || []).map(word => word.replace(/^[._-]+|[._-]+$/g, "")).filter(Boolean);
  return words.length > 0 && words.length <= 12 && words.every(word => vocabulary.has(word) || names.has(word));
}

export function computeHop({ msg, parent }) {
  if (!msg?.pleasantry) return 0;
  const samePair = parent?.pleasantry && parent.status === "ok" &&
    parent.from === msg.to && parent.to === msg.from;
  return samePair ? Number(parent.hop || 0) + 1 : 1;
}

export function rateCheck(timestamps, now) {
  const recent = timestamps.filter(ts => now - ts < 60_000);
  const ten = recent.filter(ts => now - ts < 10_000);
  if (ten.length >= 6) return { ok: false, retry_after_ms: Math.max(1, 10_000 - (now - Math.min(...ten))) };
  if (recent.length >= 20) return { ok: false, retry_after_ms: Math.max(1, 60_000 - (now - Math.min(...recent))) };
  return { ok: true, retry_after_ms: 0 };
}

// The same test the claude mod and hook use to interrupt a running turn, so the server decides who may do it.
// A sender's urgent true/false wins; without one, corrections and text starting with URGENT are urgent.
export function isUrgent({ kind, urgent, text } = {}) { return typeof urgent === "boolean" ? urgent : kind === "correction" || kind === "cancel" || /^\s*\[?\s*urgent\b/i.test(String(text || "")); }
// Only a human or the recipient's own manager (alice for alice/helper) may interrupt it.
export function mayInterrupt(sender, to) { return sender.kind === "human" || to.startsWith(`${sender.name}/`); }
export const interruptDenied = to => `only a human or ${to}'s manager can send it urgent messages or corrections`;

// Open claims whose files overlap these: the same path, or a folder that contains the other path.
export function claimConflicts(files, claims) {
  const mine = files.map(cleanPath);
  return claims.filter(claim => claim.files.map(cleanPath).some(other => mine.some(file => file === other || file.startsWith(`${other}/`) || other.startsWith(`${file}/`))));
}
export const claimRefused = conflicts => `files already claimed by ${conflicts.map(claim => `${claim.agent} (#${claim.id}: ${claim.task} [${claim.files.join(", ")}])`).join(", ")}`;

// A "changed" claim action: one message per other agent whose claim (callers pass open ones and ones closed in the
// last day) overlaps the changed files, so it learns of the change before it breaks on it. It goes out urgent, so a
// holder mid-turn is interrupted, when canUrge(to) says the sender may interrupt that agent; otherwise as a normal message.
export function briefings(files, note, claims, canUrge = () => false) {
  const briefed = new Set();
  return claimConflicts(files, claims).filter(claim => !briefed.has(claim.agent) && briefed.add(claim.agent))
    .map(claim => ({ to: claim.agent, kind: "msg", urgent: Boolean(canUrge(claim.agent)), text: `changed [${files.join(", ")}]: ${note} (your claim #${claim.id}: ${claim.task})` }));
}
export const briefedLine = messages => messages.length ? `briefed ${messages.map(m => `${m.to} (${m.urgent ? "urgent" : "normal: you can't interrupt it"})`).join(", ")}` : "no other claim covers those files";

// A "touched" claim action: the Claude Code hook reports each file an agent wrote (Edit, Write, MultiEdit). A file in
// another agent's open claim tells that holder; a file in no claim joins the writer's one claim for such edits, which
// closes on done, disconnect or the TTL like any other.
export const AUTO_TASK = "edits outside a claim";
export const cleanPath = file => String(file).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
export function touchedPlan(files, writer, open) {
  const others = open.filter(claim => claim.agent !== writer), mine = open.filter(claim => claim.agent === writer), held = [], free = [];
  for (const file of [...new Set(files.map(cleanPath))].filter(Boolean)) {
    const holders = claimConflicts([file], others);
    if (holders.length) held.push({ file, holders }); else if (!claimConflicts([file], mine).length) free.push(file);
  }
  return { held, free, auto: mine.find(claim => claim.task === AUTO_TASK) || null };
}
export const touchedNotice = (writer, file, claim) => `${writer} edited ${file}, which is in your claim #${claim.id} (${claim.task}), without claiming it. Re-read the file before you write it again, and sort it out with ${writer}.`;
// Repeat edits by the same writer to the same claim tell the holder once per this many ms.
export const TOUCH_NOTICE_MS = 10 * 60_000;
