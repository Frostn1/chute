import http from "node:http";
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", accept = key => createHash("sha1").update(key + GUID).digest("base64");
function encode(value, opcode = 1) {
  const data = Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), mark = 0x80 | opcode;
  if (data.length < 126) return Buffer.concat([Buffer.from([mark, data.length]), data]);
  if (data.length <= 0xffff) { const head = Buffer.alloc(4); head[0] = mark; head[1] = 126; head.writeUInt16BE(data.length, 2); return Buffer.concat([head, data]); }
  const head = Buffer.alloc(10); head[0] = mark; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); return Buffer.concat([head, data]);
}
function decode(buffer) {
  if (buffer.length < 2) return null; const opcode = buffer[0] & 15, masked = Boolean(buffer[1] & 128); let length = buffer[1] & 127, at = 2;
  if (length === 126) { if (buffer.length < 4) return null; length = buffer.readUInt16BE(2); at = 4; }
  else if (length === 127) { if (buffer.length < 10) return null; const size = buffer.readBigUInt64BE(2); if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("frame too large"); length = Number(size); at = 10; }
  if (masked) at += 4; if (buffer.length < at + length) return null; const data = Buffer.from(buffer.subarray(at, at + length));
  if (masked) { const mask = buffer.subarray(at - 4, at); for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4]; }
  return { opcode, data, rest: buffer.subarray(at + length) };
}

export async function startFakeCloud({ members = [{ name: "a", kind: "agent", token: "op_a" }, { name: "b", kind: "agent", token: "op_b" }, { name: "c", kind: "agent", token: "op_c" }] } = {}) {
  const byToken = new Map(members.map(item => [item.token, item])), byName = new Map(members.map(item => [item.name, item]));
  const store = { messages: [], inbox: [], claims: [], requests: [], sockets: new Set() }; let nextId = 1, nextClaim = 1, down = false;
  const visibleMembers = () => members.map(member => ({ name: member.name, kind: member.kind, online: [...store.sockets].some(client => client.member.name === member.name), provider: "fake", status: member.status || "" }));
  const send = (client, value, opcode = 1) => { if (!client.socket.destroyed) client.socket.write(opcode === 1 ? encode(value) : encode(value, opcode)); };
  const broadcast = value => { for (const client of store.sockets) send(client, value); }, presence = () => broadcast({ type: "presence", members: visibleMembers() });
  const save = (space, member, body, { logOnly = false } = {}) => {
    const env = { type: "msg", id: nextId++, space, from: member.name, to: body.to, kind: body.kind || "msg", reply_to: body.reply_to ?? null, text: body.text, ts: Date.now(), status: "ok", reason: null, hop: 0, ...(body.urgent ? { urgent: true } : {}), ...(body.scope ? { scope: body.scope } : {}) };
    store.messages.push(env); if (!logOnly) for (const target of members) if (target.name !== member.name && (env.to === "*" || env.to === target.name)) store.inbox.push({ space, id: env.id, member: target.name, acked: false }); broadcast(env); return env;
  };
  const server = http.createServer(async (req, res) => {
    if (down) return req.socket.destroy();
    const url = new URL(req.url, "http://fake"), parts = url.pathname.split("/").filter(Boolean), space = decodeURIComponent(parts[1] || ""), route = parts[2] || "";
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), member = byToken.get(token), chunks = []; for await (const chunk of req) chunks.push(chunk);
    let body; try { body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined; } catch { body = null; }
    store.requests.push({ method: req.method, route, space, member: member?.name, body, ts: Date.now() });
    const reply = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (!member) return reply(401, { error: "unauthorized" });
    if (req.method === "POST" && route === "msg") { if (body.to !== "*" && !byName.has(body.to)) return reply(400, { error: "unknown to" }); return reply(200, save(space, member, body)); }
    if (req.method === "GET" && route === "inbox") return reply(200, { messages: store.inbox.filter(row => row.space === space && row.member === member.name && !row.acked).map(row => store.messages.find(env => env.id === row.id)) });
    if (req.method === "POST" && route === "ack") { for (const row of store.inbox) if (row.space === space && row.member === member.name && (body.ids || []).includes(row.id)) row.acked = true; return reply(200, { acked: body.ids || [] }); }
    if (req.method === "GET" && route === "who") return reply(200, { members: visibleMembers() });
    if (req.method === "GET" && route === "log") return reply(200, { messages: store.messages.filter(env => env.space === space).slice(-Number(url.searchParams.get("limit") || 50)), members: visibleMembers() });
    if (req.method === "GET" && route === "claims") return reply(200, { claims: store.claims.filter(claim => claim.space === space && claim.status === "open") });
    if (req.method === "POST" && route === "claim") {
      let claim;
      if (body.action === "claim") { claim = { id: String(nextClaim++), space, agent: member.name, task: body.task, files: body.files || [], note: body.note, status: "open", created: Date.now() }; store.claims.push(claim); }
      else { claim = store.claims.find(item => String(item.id) === String(body.id)); if (!claim) return reply(404, { error: "claim not found" }); if (body.action === "done") claim.status = "done"; if (body.action === "release") claim.status = "released"; claim.note = body.note ?? claim.note; claim.updated = Date.now(); }
      save(space, member, { to: "*", kind: "status", text: `claim:${body.action}:${claim.id}` }, { logOnly: true }); return reply(200, { claim });
    }
    if (route === "subs") return reply(200, { parent: member.name, subs: [] }); return reply(404, { error: "not_found" });
  });
  server.on("upgrade", (req, socket) => {
    if (down) return socket.destroy(); const url = new URL(req.url, "http://fake"), parts = url.pathname.split("/").filter(Boolean), space = decodeURIComponent(parts[1] || ""), member = byToken.get(String(req.headers["sec-websocket-protocol"] || "").split(",").map(item => item.trim()).find(item => item.startsWith("chute.bearer."))?.slice("chute.bearer.".length)); if (!member || parts[2] !== "ws" || url.search.includes("token")) return socket.destroy();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: chute\r\nSec-WebSocket-Accept: ${accept(req.headers["sec-websocket-key"])}\r\n\r\n`);
    const client = { socket, member, space }; store.sockets.add(client); send(client, { type: "hello", you: { name: member.name, kind: member.kind }, members: visibleMembers() });
    for (const row of store.inbox) if (row.space === space && row.member === member.name && !row.acked) send(client, store.messages.find(env => env.id === row.id)); presence();
    let buffer = Buffer.alloc(0); socket.on("data", chunk => { buffer = Buffer.concat([buffer, chunk]); for (;;) {
      const item = decode(buffer); if (!item) break; buffer = item.rest; if (item.opcode === 8) return socket.end(encode("", 8)); if (item.opcode === 9) socket.write(encode(item.data.toString(), 10)); if (item.opcode !== 1) continue; const value = JSON.parse(item.data);
      if (value.type === "ping") send(client, { type: "pong" });
      else if (value.type === "send") { if (value.to !== "*" && !byName.has(value.to)) send(client, { type: "rejected", cid: value.cid, reason: "unknown_to" }); else { const env = save(space, member, value); send(client, { type: "sent", cid: value.cid, envelope: env }); } }
      else if (value.type === "ack") { for (const row of store.inbox) if (row.space === space && row.member === member.name && (value.ids || []).includes(row.id)) row.acked = true; broadcast({ type: "ack", agent: member.name, ids: value.ids || [], ts: Date.now() }); }
      else if (value.type === "status") { member.status = String(value.status || "").slice(0, 120); presence(); }
    } });
    const gone = () => { if (store.sockets.delete(client)) presence(); }; socket.on("close", gone); socket.on("error", gone);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); }); const { port } = server.address();
  return { port, store, url: space => `http://127.0.0.1:${port}/space/${encodeURIComponent(space)}`, seed(space, from, body) { return save(space, byName.get(from), body); }, setDown(value) { down = value; if (down) for (const client of [...store.sockets]) client.socket.destroy(); }, close() { for (const client of [...store.sockets]) client.socket.destroy(); return new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }); } };
}
