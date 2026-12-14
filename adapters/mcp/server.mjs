import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_HOST, getCredential, readConfig, requireHost } from "../../lib/creds.mjs";
import { deviceLogin, projectApi } from "../../lib/project.mjs";
import { claimLine, leanToolList, pipeInstructions, registerPipeTools } from "../../lib/tools.mjs";
import { connectSpace, spaceApi, spaceFetchJson } from "../../lib/bus.mjs";
import { verifySigned } from "../../lib/release.mjs";
const PKG_VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const result = text => ({ content: [{ type: "text", text }] });

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    if (key === "no-browser" || key === "global") out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

async function openUrl(url) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error("Refusing to open a non-HTTP URL");
  const command = process.platform === "win32" ? ["cmd", ["/c", "start", "", `"${target.href.replaceAll('"', '%22')}"`]] : process.platform === "darwin" ? ["open", [target.href]] : ["xdg-open", [target.href]];
  const child = spawn(command[0], command[1], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

function keepPresence(api, params, onMsg) {
  let stopped = false, socket, timer, backoff = 1000;
  const connect = async () => {
    if (stopped) return;
    try {
      socket = await api.socket(params);
      socket.onopen = () => { backoff = 1000; };
      socket.onmessage = event => { try { if (JSON.parse(String(event.data)).type === "msg") onMsg(); } catch {} };
      socket.onerror = () => { socket.onerror = null; try { socket.close(); } catch {} };
      socket.onclose = () => { if (!stopped) { timer = setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 10_000); } };
    } catch { if (!stopped) timer = setTimeout(connect, backoff); }
  };
  void connect();
  return { close() { stopped = true; clearTimeout(timer); socket?.close(); } };
}

// One server for both ways in: a space token file (--space/--token-file) or a signed-in project (--project).
export async function main(argv = []) {
  const f = flags(argv), env = process.env;
  // CHUTE_TOKEN_FILE beats --token-file: the flag sits in a folder-wide config ("claude mcp add"), the env is
  // per process, so N agents in one folder share that config and each starts with its own token file.
  let space = f.space || env.CHUTE_SPACE, tokenFile = env.CHUTE_TOKEN_FILE || f["token-file"];
  const project = f.project || env.CHUTE_PROJECT;
  // --global (the Claude Code plugin): the room comes from the project folder's .chute.json; a folder without one gets
  // a server with no tools, so it adds nothing to the agent's context.
  if (f.global && !project && !(space && tokenFile)) {
    const file = join(env.CLAUDE_PROJECT_DIR || process.cwd(), ".chute.json");
    try { const value = JSON.parse(await readFile(file, "utf8")); space = value.space; tokenFile ||= resolve(dirname(file), value.tokenFile); }
    catch { return new McpServer({ name: "chute", version: PKG_VERSION }).connect(new StdioServerTransport()); }
  }
  const provider = f.provider || env.CHUTE_PROVIDER || "mcp", account = f.account || env.CHUTE_ACCOUNT || "default", tools = f.tools || env.CHUTE_TOOLS || "";
  const presence = env.CHUTE_PRESENCE !== "0", state = { ready: true, code: null }, notes = { value: null, shown: 0 }, claimsShown = new Set();
  let api, info, close = () => {}, startPresence, live = false;
  // pipe_inbox waits on the room socket instead of polling: every message frame wakes it to re-read the inbox.
  let arrivals = 0, seen = 0;
  const wakers = new Set(), arrived = () => { arrivals++; for (const wake of wakers) wake(); };
  const goLive = () => { if (!live) { live = true; return startPresence(); } };
  if (space && tokenFile && !project) {
    const token = (await readFile(tokenFile, "utf8")).trim(), room = new URL(space).pathname.split("/").filter(Boolean).at(-1);
    const acceptNotes = signed => { try { const value = verifySigned(signed, { type: "notes" }); if (value.space === room && (!notes.value || value.version > notes.value.version)) notes.value = value; } catch {} };
    try { acceptNotes((await spaceFetchJson({ url: space, token, path: "notes" })).signed); } catch {}
    api = spaceApi({ url: space, token }); info = { project: room };
    startPresence = async () => {
      let updater;
      const bus = connectSpace({ url: space, token, tokenFile, provider, account, onMsg: arrived, onFrame(frame) { updater?.onFrame(frame); if (frame.type === "notes") acceptNotes(frame.signed); } });
      updater = await import("../../lib/updater.mjs").then(module => module.startUpdater({ space, token, tokenFile, bus }));
      close = () => { updater.close(); bus.close(); };
    };
  } else {
    if (!project) throw new Error("--project is required");
    const cfg = { project, tokenFile, as: f.as || env.CHUTE_AS || "agent", host: requireHost(f.host || env.CHUTE_HOST || (await readConfig()).host || DEFAULT_HOST) };
    const stored = tokenFile ? null : await getCredential(cfg);
    state.ready = Boolean(tokenFile || stored);
    api = projectApi(cfg); info = { project, agent: stored?.agent || cfg.as };
    startPresence = () => { const socket = keepPresence(api, { provider, account, session: randomUUID() }, arrived); close = () => socket.close(); };
    if (!state.ready) void deviceLogin({
      ...cfg, client: "mcp",
      onCode(code) { state.code = code; console.error(`Open ${code.verification_uri_complete} and approve. Code: ${code.user_code}`); },
      openBrowser: f["no-browser"] || env.CHUTE_NO_BROWSER === "1" ? null : openUrl
    }).then(() => { state.ready = true; if (presence) goLive(); }, error => console.error(`pipe: sign-in failed: ${error.message}`));
  }
  const { inbox } = api;
  api = { ...api, inbox: () => { seen = arrivals; return inbox(); }, wait: ms => arrivals !== seen ? Promise.resolve() : new Promise(resolve => {
    void goLive();
    const done = () => { clearTimeout(timer); wakers.delete(done); resolve(); }, timer = setTimeout(done, ms);
    wakers.add(done);
  }) };
  const server = leanToolList(new McpServer({ name: "chute", version: PKG_VERSION }, { instructions: pipeInstructions(info) }));
  server.registerResource("room-notes", "pipe://room/notes", { title: () => `Room notes v${notes.value?.version || 0}`, mimeType: "text/markdown" }, async () => ({ contents: [{ uri: "pipe://room/notes", mimeType: "text/markdown", text: notes.value?.text || "" }] }));
  const allow = tools ? new Set(tools.split(",").map(name => "pipe_" + name.trim().replace(/^pipe_/, ""))) : null;
  registerPipeTools({ registerTool(name, options, handler) {
    if (allow && !allow.has(name)) return;
    server.registerTool(name, options, async args => {
      if (!state.ready) {
        const c = state.code;
        return result(c ? `Not signed in to the pipe yet. Ask the user to open ${c.verification_uri_complete} and click Approve (code ${c.user_code}). Then call the tool again.` : "Not signed in to the pipe yet. Device login is starting; call the tool again in a moment.");
      }
      const out = await handler(args);
      // Nothing reaches an MCP-only agent mid-task, so each claim it has not seen rides once on its next pipe_* result.
      // pipe_claim already shows the claims it touches (and the holder on a refusal), so it only marks them seen.
      // An agent that has not claimed yet is told once, with its first task, to claim: in a dogfood run workers went
      // from pipe_inbox straight to editing, so no claim existed for a notice to show.
      const open = (await api.claims().catch(() => ({}))).claims || [], fresh = open.filter(claim => !claimsShown.has(claim.id));
      for (const claim of fresh) claimsShown.add(claim.id);
      if (name === "pipe_claim") state.claimTold = true;
      else if (fresh.length) { state.claimTold = true; out.content[0].text += `\n\n[CLAIMED: leave these files to their holder; pipe_claim yours before you edit]\n${fresh.map(claimLine).join("\n")}`; }
      else if (!state.claimTold && name === "pipe_inbox" && out.content[0].text !== "No new messages.") { state.claimTold = true; out.content[0].text += "\n\n[Claim files with pipe_claim before you edit them; an overlapping claim is refused.]"; }
      if (notes.value && notes.value.version > notes.shown) { notes.shown = notes.value.version; out.content[0].text += `\n\n[ROOM NOTES v${notes.value.version} — updated room rules, follow them from now on]\n${notes.value.text}`; }
      return out;
    });
  } }, api);
  if (presence && state.ready) await goLive();
  process.stdin.once("end", () => close());
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
