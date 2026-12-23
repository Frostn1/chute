import { z } from "zod";
import { formatBatch } from "./format.mjs";

const kinds = ["msg", "question", "answer", "correction", "progress", "ack", "status", "decision"];
const textResult = text => ({ content: [{ type: "text", text: String(text) }] });
const oneLine = value => String(value ?? "").replace(/\s+/g, " ").trim();
// Claude Code defers MCP tools behind ToolSearch, so each agent spent a whole model call (~40k tokens of context)
// loading these before its first pipe call. pipe_who and pipe_log stay deferred: few agents need them.
const alwaysLoad = { "anthropic/alwaysLoad": true };

export function pipeInstructions({ project, agent }) {
  return `${agent ? `You are "${agent}" in` : "This is"} Chute room "${project}".`;
}

// Every model request carries the tool list. The SDK gives each input schema a "$schema" URL and
// "additionalProperties": false that no client needs: a fifth of the list's tokens. Arguments are still validated.
// Patched at the handler, not by importing the SDK here: the worker bundles its own SDK copy.
export function leanToolList(server) {
  const set = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) => set(schema, async (...args) => {
    const result = await handler(...args);
    for (const tool of result.tools || []) { delete tool.inputSchema.$schema; delete tool.inputSchema.additionalProperties; }
    return result;
  });
  return server;
}

function age(value) {
  const ms = Math.max(0, Date.now() - Number(value || Date.now()));
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

export function claimLine(item) {
  let values = item.files;
  if (typeof values === "string") try { values = JSON.parse(values); } catch { values = [values]; }
  const files = values?.length ? ` [${values.join(", ")}]` : "";
  return `#${item.id} ${item.agent}${item.outside ? " (someone else's)" : ""}: ${oneLine(item.task)}${files} (${item.status && item.status !== "open" ? `${item.status} ` : ""}${age(item.last_hb || item.created)})`;
}

export function registerPipeTools(server, api) {
  server.registerTool("pipe_send", {
    _meta: alwaysLoad,
    description: "Message a member or \"*\" (all). Answer: kind answer, reply_to its id. Lasting rule: kind decision to \"*\". urgent: true interrupts them now (default for corrections), false waits for their next tool call.",
    inputSchema: { to: z.string(), text: z.string(), kind: z.enum(kinds).optional(), reply_to: z.number().int().optional(), urgent: z.boolean().optional() }
  }, async body => {
    const sent = await api.send(body), env = sent.envelope || sent;
    return textResult(sent.dropped || sent.status === "dropped" ? `dropped (${sent.reason || env.reason || "rejected"})` : `sent #${env.id} to ${env.to}`);
  });

  server.registerTool("pipe_inbox", {
    _meta: alwaysLoad,
    description: "Unread messages (marked read). Check between steps; wait_seconds waits for one.",
    inputSchema: { wait_seconds: z.number().max(60).optional() }
  }, async ({ wait_seconds = 0 }) => {
    const deadline = Date.now() + wait_seconds * 1000;
    let data;
    do {
      data = await api.inbox();
      if (data.messages?.length || Date.now() >= deadline) break;
      // Resolves when a message arrives: the stdio server's room socket, or the remote MCP's held ?wait= inbox read.
      await api.wait(deadline - Date.now());
    } while (true);
    const messages = data.messages || [];
    if (!messages.length) return textResult("No new messages.");
    await api.ack(messages.map(item => item.id));
    return textResult(formatBatch(messages));
  });

  server.registerTool("pipe_who", { description: "Members, presence, status.", inputSchema: {} }, async () => {
    const members = (await api.who()).members || [];
    return textResult(members.length ? members.map(member => {
      const online = member.online ?? member.connected ?? Number(member.sockets || 0) > 0;
      return `${member.name} (${member.kind || "agent"}, ${online ? "online" : "offline"}${member.outside ? ", someone else's" : ""})${member.status ? ` — ${oneLine(member.status)}` : ""}`;
    }).join("\n") : "No members.");
  });

  server.registerTool("pipe_claim", {
    _meta: alwaysLoad,
    description: "files/text alone: claim first (waits up to 60s for held files). No args: open claims. heartbeat/done/release an id (text: note); changed (files, text) briefs holders.",
    inputSchema: { action: z.enum(["claim", "heartbeat", "done", "release", "changed"]).optional(), id: z.number().int().optional(), text: z.string().optional(), files: z.array(z.string()).optional() }
  }, async ({ action, id, text, files }) => {
    // In a dogfood run two agents called pipe_claim with only files and got the claim list back, unclaimed.
    action ||= files?.length || text ? "claim" : undefined;
    if (action) {
      // A refused claim cost the agent one model call to wait for the holder and another to claim again (~40k tokens
      // each in Claude Code), so the wait for the files to come free happens here.
      const deadline = Date.now() + 60_000;
      let data;
      for (;;) {
        try { data = await api.claim({ action, id, files, task: text || files?.join(", "), note: text }); break; }
        catch (error) { if (action !== "claim" || !/\b409\b/.test(error.message) || Date.now() >= deadline) throw error; }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      return textResult(data.claim ? claimLine(data.claim) : oneLine(data.message || `${action} complete`));
    }
    const data = await api.claims();
    const lines = (data.claims || []).map(claimLine);
    return textResult(lines.length ? lines.join("\n") : "No open claims.");
  });

  server.registerTool("pipe_log", {
    description: "Room history, newest last; ✓ names who received it.",
    inputSchema: { limit: z.number().int().max(200).optional() }
  }, async ({ limit = 50 }) => {
    const data = await api.log(limit);
    const lines = (data.messages || []).map(item => {
      const stamp = new Date(item.ts || item.created || Date.now()).toISOString().slice(11, 19);
      const receipts = (item.acks || []).map(ack => ack.agent).join(",");
      return `${stamp} #${item.id} ${item.from}${item.outside ? " (someone else's)" : ""} → ${item.to || "*"} [${item.kind}]: ${oneLine(item.text).slice(0, 300)}${receipts ? ` ✓ ${receipts}` : ""}`;
    });
    return textResult(lines.length ? lines.join("\n") : "No history.");
  });
}
