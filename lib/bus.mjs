import { randomUUID } from "node:crypto";
import { connectHub, hubMode, hubRequest } from "./hub-client.mjs";

export function wsUrl(url, params = {}) {
  const target = new URL(url.replace(/\/$/, "") + "/ws");
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") target.searchParams.set(key, String(value));
  return target.toString();
}
// A WebSocket carries its token as a subprotocol, never in the URL (URLs end up in proxy and server logs).
export const bearerProtocols = token => ["chute", `chute.bearer.${token}`];

export function connectSpace(options) {
  // One id per process, kept across reconnects: a new id for a known member is a new session and gets the rejoin
  // catch-up. A CLI ask or tail is not a session of the member.
  const session = options.provider === "cli" ? "" : randomUUID();
  let socket, stopped = false, reconnectTimer, delay = 1000, me = null, presence = [], useHub = false, hubBuffer = "", hubAttached = false;
  const seen = new Set(), seenCids = new Set(), idToCid = new Map(), cidToIds = new Map(), ackedCids = new Set(), queued = [], queuedCids = new Set(), pending = new Map();
  const sendFrame = frame => {
    const data = JSON.stringify(frame);
    if (ready()) useHub ? socket.write(data + "\n") : socket.send(data);
    else { queued.push(data); if (frame.cid) queuedCids.add(frame.cid); }
  };
  const ready = () => useHub ? hubAttached && socket && !socket.destroyed : socket?.readyState === WebSocket.OPEN;
  const flush = () => { while (queued.length && ready()) { const data = queued.shift(); try { const cid = JSON.parse(data).cid; if (cid) queuedCids.delete(cid); } catch {} useHub ? socket.write(data + "\n") : socket.send(data); } };
  const receive = data => {
      let frame;
      try { frame = JSON.parse(String(data)); } catch { return; }
      if (frame.type === "msg") options.onEnvelope?.(frame); // every envelope in the space, unfiltered
      if (frame.type === "hello") { me = frame.you?.name ?? null; presence = frame.members || []; if (useHub && !hubAttached) { hubAttached = true; delay = 1000; flush(); options.onOpen?.(); } }
      else if (frame.type === "msg" && frame.to && (frame.to === me || frame.to === "*") && frame.from !== me && frame.status === "ok") { if (frame.cid) { idToCid.set(frame.id, frame.cid); let ids = cidToIds.get(frame.cid); if (!ids) { ids = new Set(); cidToIds.set(frame.cid, ids); } ids.add(frame.id); if (seenCids.has(frame.cid)) { seen.add(frame.id); if (ackedCids.has(frame.cid)) sendFrame({ type: "ack", ids: [frame.id] }); return; } seenCids.add(frame.cid); } if (!seen.has(frame.id)) { seen.add(frame.id); options.onMsg?.(frame); } }
      else if (frame.type === "ack") options.onAck?.(frame);
      else if (frame.type === "presence") { presence = frame.members || []; options.onPresence?.(presence); }
      else if (frame.type === "sent") { const item = pending.get(frame.cid); if (item) { pending.delete(frame.cid); item.resolve(frame.envelope); } options.onSent?.(frame); }
      else if (frame.type === "rejected") { const item = pending.get(frame.cid); if (item) { pending.delete(frame.cid); const error = new Error(frame.detail || frame.reason || "send rejected"); Object.assign(error, frame); item.reject(error); } options.onRejected?.(frame); }
      else if (frame.type === "error") { options.onRejected?.(frame); console.error(`hub attach rejected: ${frame.error || "unknown error"}`); socket?.destroy(); }
      else if (frame.type === "update" || frame.type === "notes") options.onFrame?.(frame);
  };
  const closed = event => {
    options.onClose?.(event);
    for (const [cid, item] of pending) if (!queuedCids.has(cid)) { queued.push(JSON.stringify(item.frame)); queuedCids.add(cid); }
    if (!stopped) { reconnectTimer = setTimeout(open, delay); delay = Math.min(delay * 2, 5000); }
  };
  const open = async () => {
    if (stopped) return;
    const mode = hubMode(options.url);
    if (mode !== "off") {
      try {
        useHub = true; hubAttached = false; hubBuffer = ""; socket = await connectHub({ timeoutMs: 3000 });
        socket.on("data", chunk => { hubBuffer += chunk; if (hubBuffer.length > 1_048_576) return socket.destroy(); for (;;) { const at = hubBuffer.indexOf("\n"); if (at < 0) break; const line = hubBuffer.slice(0, at); hubBuffer = hubBuffer.slice(at + 1); receive(line); } });
        socket.once("error", () => socket.destroy()); socket.once("close", closed);
        socket.write(JSON.stringify({ type: "attach", space: options.url, token: options.token, tokenFile: options.tokenFile, agent: options.agent, provider: options.provider, account: options.account, status: options.status, session }) + "\n");
        return;
      } catch (error) { if (mode === "on") { closed(error); return; } useHub = false; }
    }
    socket = new WebSocket(wsUrl(options.url, { provider: options.provider, account: options.account, status: options.status, client: process.env.CHUTE_APP_VERSION || options.client, session }), bearerProtocols(options.token));
    socket.onopen = () => { delay = 1000; flush(); options.onOpen?.(); };
    socket.onmessage = event => receive(event.data);
    socket.onerror = () => { socket.onerror = null; try { socket.close(); } catch {} };
    socket.onclose = closed;
  };
  open();
  return {
    get me() { return me; },
    send(message) {
      const cid = randomUUID();
      const frame = { type: "send", to: message.to, kind: message.kind, reply_to: message.reply_to ?? null, text: message.text, cid, ...(message.urgent === undefined ? {} : { urgent: message.urgent }), ...(message.scope === undefined ? {} : { scope: message.scope }) };
      return new Promise((resolve, reject) => { pending.set(cid, { resolve, reject, frame }); sendFrame(frame); });
    },
    ack(ids) { const expanded = new Set(); for (const id of ids || []) { expanded.add(id); const cid = idToCid.get(id); if (cid) { ackedCids.add(cid); for (const alias of cidToIds.get(cid) || []) expanded.add(alias); } } sendFrame({ type: "ack", ids: [...expanded] }); },
    setStatus(text) { sendFrame({ type: "status", status: String(text).slice(0, 120) }); },
    members() { return presence; },
    close() { stopped = true; clearTimeout(reconnectTimer); useHub ? socket?.destroy() : socket?.close(); }
  };
}

async function directFetch({ url, token, method = "GET", path = "", body, timeoutMs }) {
  const response = await fetch(url.replace(/\/$/, "") + (path ? `/${path.replace(/^\//, "")}` : ""), { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
  const raw = await response.text();
  let value; try { value = raw ? JSON.parse(raw) : {}; } catch { value = { error: raw }; }
  if (!response.ok) throw new Error(`${method} ${path || "/"} failed: ${response.status} ${value.error || JSON.stringify(value)}`);
  return value;
}

export async function http(options) {
  const mode = hubMode(options.url);
  if (mode !== "off") {
    try { const result = await hubRequest(options); if (result.status < 200 || result.status >= 300) throw new Error(`${options.method || "GET"} ${options.path || "/"} failed: ${result.status} ${result.body?.error || JSON.stringify(result.body)}`); return result.body; }
    catch (error) { if (mode === "on") throw error; }
  }
  return directFetch(options);
}

export async function spaceFetchJson(options) { return http(options); }

export function spaceApi({ url, token }) {
  const call = (method, path, body) => http({ url, token, method, path, body });
  return {
    send: body => call("POST", "msg", body),
    inbox: () => call("GET", "inbox"),
    ack: ids => call("POST", "ack", { ids }),
    who: () => call("GET", "who"),
    claims: () => call("GET", "claims"),
    claim: body => call("POST", "claim", body),
    log: limit => call("GET", `log?limit=${encodeURIComponent(limit)}`)
  };
}

export async function admin({ host, adminToken, method = "GET", path = "", body }) {
  return directFetch({ url: host, token: adminToken, method, path, body });
}
