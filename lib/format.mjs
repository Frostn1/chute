const KINDS = new Set(["msg", "question", "answer", "correction", "progress", "ack", "status", "decision"]);

export function isUrgent(env) {
  return env?.urgent === true || env?.kind === "correction" || env?.kind === "cancel" || /^\s*\[?\s*urgent\b/i.test(String(env?.text || ""));
}

export function formatForAgent(env) {
  const head = `[pipe #${env.id} ${env.kind} from ${env.from}${env.to === "*" ? " to all" : ""}]`;
  if (isUrgent(env)) return `${head} URGENT: apply now, then continue.\n${env.text}`;
  return `${head}${env.kind === "question" ? ` answer #${env.id} before your next tool call` : ""}\n${env.text}`;
}

// A member that joins after decisions (kind decision to "*") were made gets this once, on its first inbox read,
// instead of the room history: the newest eight, one capped line each.
export function decisionSummary(decisions) {
  const shown = decisions.slice(-8);
  return [`Room decisions made before you joined${shown.length < decisions.length ? ` (newest ${shown.length} of ${decisions.length}; pipe_log has the rest)` : ""}:`,
    ...shown.map(item => `- ${new Date(item.ts).toISOString().slice(0, 10)} ${item.from}: ${String(item.text).replace(/\s+/g, " ").trim().slice(0, 160)}`)].join("\n");
}

export function parseDirectives(text) {
  const lines = String(text).split(/\r?\n/);
  const found = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*```/.test(raw)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const parsed = parseHeader(raw);
    if (!parsed) continue;
    if (parsed.block) {
      const body = parsed.text ? [parsed.text] : [];
      let closed = false;
      while (++i < lines.length) {
        if (lines[i] === ">>>") { closed = true; break; }
        body.push(lines[i]);
      }
      if (!closed) break;
      parsed.text = body.join("\n");
    }
    delete parsed.block;
    found.push(parsed);
  }
  return found;
}

function parseHeader(line) {
  let value = line.trim();
  if ((value.startsWith("**") && value.endsWith("**")) || (value.startsWith("`") && value.endsWith("`"))) value = value.slice(value.startsWith("**") ? 2 : 1, value.endsWith("**") ? -2 : -1).trim();
  const match = value.match(/^@([a-z0-9][a-z0-9._-]{0,39}(?:\/[a-z0-9-]{1,32})?|all)(?:\s+(msg|question|answer|correction|progress|ack|status|decision))?(?:\s+#(\d+)|\s+#\S+)?\s*:\s*(.*?)(?:\s*<<<\s*)?$/i);
  if (!match) return null;
  const block = /<<<\s*$/.test(value);
  let body = match[4];
  if (block) body = body.replace(/\s*<<<\s*$/, "");
  const reply_to = match[3] ? Number(match[3]) : null;
  const kind = match[2]?.toLowerCase() || (reply_to != null ? "answer" : "msg");
  if (!KINDS.has(kind)) return null;
  return { to: match[1].toLowerCase() === "all" ? "*" : match[1], kind, reply_to, text: body, block };
}

export function ROOM_RULES(agentName, members = []) {
  const others = members.filter(member => member.name !== agentName).map(member => `${member.name} (${member.provider || "unknown"})`).join(", ") || "none currently present";
  return `Pipe room rules for ${agentName}: messages to you arrive as input starting with [pipe #id kind from X], often mid-task. Send with a line \`@name kind #id: text\` (kind and #id optional; @all is everyone; #id is the message you reply to) at the start of a line in your normal reply text, never inside a file or tool call, no markdown around it. For several lines end the header with <<< and close with a line >>>. Kinds: msg, question, answer, correction, progress, ack, status, decision (@all; late joiners get it). Answer a question with an @ line in your very next message, before any other tool call, then continue; never leave a question unanswered. Obey corrections from humans at once; delivery is receipted for you, so do not ack them. Never send pure thank-you messages. Other members: ${others}.`;
}

// Freehand-style meter for the presence line: context the last request sent (of the model's window), cost so far, time.
// Only what the agent reported: a missing window or cost is left out, never estimated.
export function meterText({ context, window, cost } = {}, ms) {
  const tokens = value => value >= 1e6 ? `${+(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${Math.round(value / 1e3)}k` : String(value);
  const minutes = Math.floor(ms / 60_000);
  return [context != null ? `ctx ${tokens(context)}${window ? `/${tokens(window)} ${Math.round(context / window * 100)}%` : ""}` : null,
    cost != null ? `$${cost.toFixed(2)}` : null,
    minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60}m` : `${minutes}m`].filter(Boolean).join(" · ");
}
