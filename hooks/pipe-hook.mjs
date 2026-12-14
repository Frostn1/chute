import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { spaceApi } from "../lib/bus.mjs";
import { pipeHome, readConfig } from "../lib/creds.mjs";
import { formatBatch, isHeld, isUrgent } from "../lib/format.mjs";
import { projectApi } from "../lib/project.mjs";

// Claude Code hook (SessionStart, PreToolUse, PostToolUse, Stop): injects unread room messages, urgent first.
// On Stop it blocks the agent from ending its turn while messages are unread: in the bench a worker exited
// 3 s after its change arrived and the lead waited 6 minutes for it.
// Broadcasts and FYI reports (isHeld) wait for Stop or SessionStart and arrive there as one digest.
// Target: --project, else CHUTE_SPACE/--space + CHUTE_TOKEN_FILE/--token-file, else a .chute.json in the session cwd,
// else the default project. With --global (the hook in ~/.claude/settings.json) there is no default project: a folder
// without .chute.json gets no output.
export async function runHook(args) {
  // A hook blocks the agent's tool call: fail open after 2.5 s.
  setTimeout(() => process.exit(0), 2500).unref();
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || "{}"), event = input.hook_event_name || "PreToolUse", env = process.env;
    // CHUTE_TOKEN_FILE wins over --token-file, as in "chute mcp": a second agent in the same folder brings its own token.
    let api, room, project = args.project || env.CHUTE_PROJECT, space = env.CHUTE_SPACE || args.space, tokenFile = env.CHUTE_TOKEN_FILE || args["token-file"];
    if (!project && !(space && tokenFile)) {
      const file = env.CHUTE_HOOK_CONFIG ? resolve(env.CHUTE_HOOK_CONFIG) : join(input.cwd || process.cwd(), ".chute.json");
      try { const value = JSON.parse(await readFile(file, "utf8")); space = value.space; tokenFile = resolve(dirname(file), value.tokenFile); } catch {}
      if (args.global && !(space && tokenFile)) return;
    }
    let key;
    if (!project && space && tokenFile) {
      api = spaceApi({ url: space, token: (await readFile(tokenFile, "utf8")).trim() });
      room = new URL(space).pathname.split("/").filter(Boolean).at(-1); key = `${space}|${resolve(tokenFile)}`;
    } else {
      const config = await readConfig(), host = args.host || env.CHUTE_HOST || config.host, as = args.as || env.CHUTE_AS || "claude";
      project ||= config.default_project;
      if (!project || !host) return;
      api = projectApi({ host, project, as }); room = project; key = `${host}|${project}|${as}`;
    }
    // Hooks fire before and after every tool call: after an empty check, skip the hub for a few seconds.
    const stamp = join(pipeHome(), "hook", createHash("sha256").update(key).digest("hex").slice(0, 32)), throttleMs = Number(env.CHUTE_HOOK_THROTTLE_MS ?? 3000);
    if (event !== "SessionStart" && event !== "Stop" && Date.now() - await stat(stamp).then(info => info.mtimeMs, () => 0) < throttleMs) return;
    const { messages: unread = [] } = await api.inbox();
    const messages = event === "PreToolUse" || event === "PostToolUse" ? unread.filter(message => !isHeld(message)) : unread;
    if (!messages.length) await mkdir(dirname(stamp), { recursive: true }).then(() => writeFile(stamp, ""));
    let intro = "";
    if (event === "SessionStart") {
      const online = ((await api.who()).members || []).filter(item => item.online ?? item.connected ?? Number(item.sockets || 0) > 0).map(item => item.name).join(", ") || "nobody else";
      intro = `You are in the Chute room "${room}": the people on this project and their AI agents message each other here (tools: pipe_send, pipe_inbox, pipe_who, pipe_claim, pipe_log). Online now: ${online}. New messages are shown to you on their own between tool calls and before you stop, so do not call pipe_inbox just to check; call it with wait_seconds only when you are waiting on someone.`;
    }
    const ordered = messages.map((message, order) => ({ message, order, urgent: isUrgent(message) })).sort((a, b) => Number(b.urgent) - Number(a.urgent) || Number(isHeld(a.message)) - Number(isHeld(b.message)) || a.order - b.order);
    const header = "New Chute messages for you. Answer every question sent to you or to all with pipe_send before you end your turn, obey corrections, then continue your task:";
    let kept = [...ordered], dropped = 0;
    const build = () => [intro, kept.length ? header : null, dropped ? `[${dropped} older message(s) omitted to stay under the context limit.]` : null, formatBatch(kept.map(item => item.message))].filter(Boolean).join("\n\n");
    while (kept.length > 1 && build().length > 8999) { const at = kept.findIndex(item => !item.urgent); kept.splice(at >= 0 ? at : kept.length - 1, 1); dropped++; }
    if (!intro && !kept.length) return;
    let additionalContext = build(); if (additionalContext.length > 8999) additionalContext = additionalContext.slice(0, 8998) + "…";
    const ids = kept.map(item => item.message.id);
    if (ids.length && env.CHUTE_HOOK_ACK !== "0") await api.ack(ids);
    if (env.CHUTE_HOOK_LOG) await appendFile(env.CHUTE_HOOK_LOG, JSON.stringify({ ts: Date.now(), event, ids }) + "\n");
    process.stdout.write(JSON.stringify(event === "Stop" ? { decision: "block", reason: additionalContext } : { hookSpecificOutput: { hookEventName: event, additionalContext } }));
  } catch { /* fail open */ }
}
