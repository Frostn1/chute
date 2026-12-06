import { formatForAgent } from "./format.mjs";

export function oneLine(text, limit = Infinity) {
  const value = String(text ?? "").replace(/\r?\n/g, " / ");
  return value.length > limit ? value.slice(0, Math.max(0, limit - 1)) + "…" : value;
}

export function formatEnvelope(env, { full = false, locale = undefined } = {}) {
  const time = new Date(Number(env.ts) || 0).toLocaleTimeString(locale, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const reply = env.reply_to == null ? "" : ` [re #${env.reply_to}]`;
  const dropped = env.status === "dropped" ? " [DROPPED]" : "";
  const acks = (env.acks || []).map(item => item.agent).filter(Boolean);
  return `${time} #${env.id} ${env.from} -> ${env.to} ${env.kind}${reply}${dropped} ${oneLine(env.text, full ? Infinity : 300)}${acks.length ? `  ✓ ${acks.join(",")}` : ""}`;
}

export function formatWho(members, now = Date.now()) {
  const rows = (members || []).map(member => [member.name, member.kind, member.online ? "yes" : "no", `${member.provider || "-"}/${member.account || "-"}${member.client ? ` v${member.client}` : ""}`, member.status || "-", age(member.last_seen, now)]);
  const headings = ["name", "kind", "online", "provider/account", "status", "last_seen"];
  const widths = headings.map((heading, i) => Math.max(heading.length, ...rows.map(row => String(row[i]).length)));
  return [headings, ...rows].map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

export function age(timestamp, now = Date.now()) {
  if (!timestamp) return "never";
  const seconds = Math.max(0, Math.floor((now - Number(timestamp || now)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function formatInbox(messages) { return (messages || []).map(formatForAgent).join("\n\n"); }
