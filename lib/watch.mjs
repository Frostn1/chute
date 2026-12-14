import { readdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { claimConflicts } from "./guard.mjs";

const IGNORED = new Set([".git", "node_modules"]);
export const ignoredPath = rel => rel.split(/[\\/]/).some(part => IGNORED.has(part));

// Calls onEvent(relativePath) for writes under dir. Windows and macOS watch the tree natively. On Linux, Node's
// recursive fs.watch puts an inotify watch on every file (node_modules included), so this watches each folder
// instead, skipping .git and node_modules, and picks up folders created later.
export function watchTree(dir, onEvent, onError = () => {}, native = process.platform === "win32" || process.platform === "darwin") {
  if (native) { const watcher = watch(dir, { recursive: true }, (event, name) => { if (name) onEvent(String(name).replace(/\\/g, "/")); }); watcher.on("error", onError); return () => watcher.close(); }
  const watchers = new Map();
  const add = (rel, later) => {
    const abs = rel ? join(dir, rel) : dir; if (watchers.has(abs)) return;
    let watcher; try { watcher = watch(abs, (event, name) => {
      if (!name) return; const child = rel ? `${rel}/${name}` : String(name); if (ignoredPath(child)) return;
      try { if (statSync(join(dir, child)).isDirectory()) add(child, true); } catch {}
      onEvent(child);
    }); } catch { return; }
    watcher.on("error", () => { watcher.close(); watchers.delete(abs); }); watchers.set(abs, watcher);
    let entries = []; try { entries = readdirSync(abs, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name; if (IGNORED.has(entry.name)) continue;
      if (entry.isDirectory()) add(child, later); else if (later) onEvent(child); // files written before a new folder's watch existed
    }
  };
  add("", false);
  return () => { for (const watcher of watchers.values()) watcher.close(); watchers.clear(); };
}

// For agents without a Claude Code hook (Codex, Gemini, an editor): watch the repo and tell the room when a claimed
// file changes on disk and no hook reported that write. It cannot tell who wrote it: it only knows the hook did not
// see the write, so the holder itself (when it has no hook) shows up too. One status message to the room per batch,
// held for the end of each agent's turn like other FYI traffic.
// api: spaceApi-like ({ claims, send }). writeMarker(absolutePath) -> marker file the hook touches on each write.
export function startWatch({ dir, api, writeMarker, native, debounceMs = 1500, quietMs = 60_000, markerMs = 10_000, onError = () => {}, onReport = () => {} }) {
  const pending = new Map(), reported = new Map();
  let timer = null, busy = false;
  const flush = async () => {
    timer = null; if (busy) { timer = setTimeout(flush, debounceMs); return; }
    busy = true;
    const batch = [...pending.entries()]; pending.clear();
    try {
      const now = Date.now(), files = batch.filter(([rel, seen]) => {
        // A folder event (Windows reports the parent too) would match every claim inside it.
        try { if (statSync(join(dir, rel)).isDirectory()) return false; } catch {}
        // Written by an agent whose hook already reported it, or reported here a moment ago.
        try { if (statSync(writeMarker(join(dir, rel))).mtimeMs >= seen - markerMs) return false; } catch {}
        return now - (reported.get(rel) || 0) >= quietMs;
      }).map(([rel]) => rel);
      if (!files.length) return;
      const { claims = [] } = await api.claims(), lines = [];
      for (const rel of files) {
        const holders = claimConflicts([rel], claims); if (!holders.length) continue;
        reported.set(rel, now);
        lines.push(`${rel} (claimed by ${holders.map(c => `${c.agent} #${c.id}: ${c.task}`).join(", ")})`);
      }
      if (!lines.length) return;
      const text = `watch: changed on disk with no hook reporting the write, so the writer is unknown (if the holder has no hook, it may be the holder itself): ${lines.join("; ")}`.slice(0, 2000);
      await api.send({ to: "*", kind: "status", text }); onReport(text);
    } catch (error) { onError(error); } finally { busy = false; }
  };
  const stop = watchTree(dir, rel => {
    if (ignoredPath(rel)) return;
    pending.set(rel, Date.now());
    clearTimeout(timer); timer = setTimeout(flush, debounceMs);
  }, onError, native);
  return { close() { clearTimeout(timer); stop(); }, flush };
}
