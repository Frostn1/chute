import { AUTO_TASK, TOUCH_NOTICE_MS, briefedLine, briefings, claimConflicts, claimRefused, computeHop, touchedNotice, touchedPlan, interruptDenied, isOutside, isPleasantry, isUrgent, mayInterrupt, outsideDenied, rateCheck, secretIn, secretRefused } from "../../lib/guard.mjs";
import { catchupSummary, decisionSummary } from "../../lib/format.mjs";
import { MAX_BODY, MinuteCount, limitValue, today } from "./limits.js";
import { protocolToken } from "./tokens.js";
import { viewPage } from "./view.js";

const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers });
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const SUB = /^[a-z0-9-]{1,32}$/;
const MEMBER = /^[a-z0-9][a-z0-9._-]{0,39}(?:\/[a-z0-9-]{1,32})?$/;
const KINDS = new Set(["msg", "question", "answer", "correction", "progress", "ack", "status", "decision"]);
const MEMBER_KINDS = new Set(["agent", "human", "viewer"]);
const AUX_PROVIDERS = new Set(["hub", "hub-probe", "selftest"]);
// Limits read from worker vars ("0" = off). See docs/protocol.md "Rate limits".
export { limitValue };
export function demoSpaces(env) { return String(env?.DEMO_SPACES || "").split(",").map(item => item.trim()).filter(Boolean); }
const clientIp = request => request.headers.get("cf-connecting-ip") || "";
const hex = bytes => [...bytes].map(x => x.toString(16).padStart(2, "0")).join("");

async function verifySigned(signed, pem, type) {
  if (!signed || typeof signed.payload !== "string" || typeof signed.sig !== "string") throw new Error("invalid signed object");
  const payload = JSON.parse(signed.payload); if (payload.type !== type) throw new Error(`expected ${type} payload`);
  if (pem) { const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), c => c.charCodeAt(0)), sig = Uint8Array.from(atob(signed.sig), c => c.charCodeAt(0)); const key = await crypto.subtle.importKey("spki", der, { name: "Ed25519" }, false, ["verify"]); if (!await crypto.subtle.verify("Ed25519", key, sig, new TextEncoder().encode(signed.payload))) throw new Error("bad signature"); }
  return payload;
}

export class Space {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.waiters = new Map();
    this.minute = new MinuteCount();
    // Anyone can ask for a room by name; only one that an admin or the hub set up gets tables, so a made-up name stores nothing.
    this.ready = !!ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND substr(name,1,4)<>'_cf_' LIMIT 1").toArray()[0];
    if (this.ready) this.setup();
  }

  setup() {
    this.ready = true;
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS members(name TEXT PRIMARY KEY, kind TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL)");
    const memberColumns = new Set(sql.exec("PRAGMA table_info(members)").toArray().map(row => row.name));
    if (!memberColumns.has("user_id")) sql.exec("ALTER TABLE members ADD COLUMN user_id TEXT");
    if (!memberColumns.has("parent")) sql.exec("ALTER TABLE members ADD COLUMN parent TEXT");
    sql.exec("CREATE TABLE IF NOT EXISTS msgs(id INTEGER PRIMARY KEY AUTOINCREMENT, from_ TEXT NOT NULL, to_ TEXT NOT NULL, kind TEXT NOT NULL, reply_to INTEGER, text TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT, hop INTEGER NOT NULL)");
    if (!new Set(sql.exec("PRAGMA table_info(msgs)").toArray().map(row => row.name)).has("urgent")) sql.exec("ALTER TABLE msgs ADD COLUMN urgent INTEGER");
    // Who the sender belonged to, so a message stays marked as someone else's after that person leaves.
    if (!new Set(sql.exec("PRAGMA table_info(msgs)").toArray().map(row => row.name)).has("user_id")) sql.exec("ALTER TABLE msgs ADD COLUMN user_id TEXT");
    sql.exec("CREATE TABLE IF NOT EXISTS inbox(msg_id INTEGER NOT NULL, agent TEXT NOT NULL, acked_ts INTEGER, PRIMARY KEY(msg_id,agent))");
    sql.exec("CREATE TABLE IF NOT EXISTS presence(name TEXT PRIMARY KEY, provider TEXT, account TEXT, status TEXT, last_seen INTEGER)");
    const presenceColumns = new Set(sql.exec("PRAGMA table_info(presence)").toArray().map(row => row.name));
    if (!presenceColumns.has("client")) sql.exec("ALTER TABLE presence ADD COLUMN client TEXT");
    sql.exec("CREATE TABLE IF NOT EXISTS rate(name TEXT NOT NULL, ts INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS rate_name_ts ON rate(name,ts)");
    sql.exec("CREATE TABLE IF NOT EXISTS rate_space(ip TEXT NOT NULL, ts INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS rate_space_ts ON rate_space(ts)");
    sql.exec("CREATE TABLE IF NOT EXISTS demo_joins(ip TEXT NOT NULL, ts INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS project_members(user_id TEXT PRIMARY KEY, handle TEXT NOT NULL, role TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS seen(key TEXT PRIMARY KEY)");
    sql.exec("CREATE TABLE IF NOT EXISTS view_codes(hash TEXT PRIMARY KEY, name TEXT NOT NULL, expires INTEGER NOT NULL, session INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS claims(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, task TEXT NOT NULL, files TEXT NOT NULL, status TEXT NOT NULL, note TEXT, created INTEGER NOT NULL, last_hb INTEGER NOT NULL, closed INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS claim_waiters(claim_id INTEGER NOT NULL, agent TEXT NOT NULL, PRIMARY KEY(claim_id,agent))");
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (!this.ready) {
      if (request.headers.get("x-pipe-admin") !== "1" && !(parts[2] === "join" && demoSpaces(this.env).includes(parts[1]))) return new Response(parts[2] === "join" ? "Not found" : "Unauthorized", { status: parts[2] === "join" ? 404 : 401 });
      this.setup();
    }
    if (parts[0] === "internal") return this.internal(request, parts[1] || "");
    const space = decodeURIComponent(parts[0] === "admin" ? (parts[2] || "") : (parts[1] || ""));
    if (parts[0] === "admin") { const action = parts[3] || "", name = decodeURIComponent(parts[4] || ""); if (action === "release" || action === "notes") return this.adminContent(request, action, space); return this.admin(request, name); }
    const suffix = parts[2] || "";
    let subName = "";
    try { subName = decodeURIComponent(parts[3] || ""); } catch { return new Response("Not found", { status: 404 }); }
    if (suffix === "join") return this.demoJoin(request, space);
    const external = await this.contextMember(request);
    if (external?.conflict) return json({ error: "member name belongs to another user" }, 409);
    if (external?.full) return json({ error: "this room has as many agents as it can hold" }, 403);
    if (!suffix && url.searchParams.has("code")) return this.redeemViewCode(url, space);
    // ?token= / ?access_token= are what clients before the subprotocol sent; they still work but leak into logs.
    const token = suffix === "ws" ? (protocolToken(request) || url.searchParams.get("token") || url.searchParams.get("access_token")) : this.bearer(request);
    const member = external || await this.authenticate(token) || (["", "ws"].includes(suffix) ? await this.viewSession(request) : null);
    if (!member) return new Response("Unauthorized", { status: 401 });
    if (this.minute.over(member.name, limitValue(this.env, "REQUESTS_PER_MIN"))) return json({ error: "too many requests; wait a minute" }, 429);
    if (suffix === "view" && request.method === "POST") return this.viewCode(member, space);
    if (member.kind === "viewer" && !["", "ws", "log", "claims", "notes"].includes(suffix)) return new Response("Forbidden", { status: 403 });
    if (!suffix) {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return new Response(viewPage(space), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (suffix === "ws") return this.connect(request, url, member);
    if (suffix === "msg" && request.method === "POST") return this.httpSend(request, member, space);
    if (suffix === "inbox" && request.method === "GET") {
      // ?wait=<seconds> holds an empty read until a message reaches this member: the remote MCP's pipe_inbox waits here.
      const wait = Math.min(60, Number(url.searchParams.get("wait")) || 0);
      if (wait > 0 && !this.inbox(member.name).length && this.startWait()) {
        await new Promise(resolve => {
          const waiting = this.waiters.get(member.name) || this.waiters.set(member.name, new Set()).get(member.name);
          const done = () => { clearTimeout(timer); waiting.delete(done); resolve(); }, timer = setTimeout(done, wait * 1000);
          waiting.add(done);
        });
        if (!this.ready) return new Response("Unauthorized", { status: 401 });
        this.endWait();
      }
      return json({ messages: this.inbox(member.name) });
    }
    if (suffix === "ack" && request.method === "POST") return this.httpAck(request, member);
    if (suffix === "who" && request.method === "GET") return json({ members: this.presence(member.user_id) });
    if (suffix === "subs") return this.subs(request, member, subName);
    if (suffix === "log" && request.method === "GET") {
      let limit = Number(url.searchParams.get("limit") || 500);
      if (!Number.isInteger(limit) || limit < 1) return json({ error: "invalid limit" }, 400);
      limit = Math.min(limit, 5000);
      return json({ messages: this.log(limit, member.user_id), members: this.presence(member.user_id) });
    }
    if (suffix === "claims" && request.method === "GET") return json(this.claimList(member.user_id));
    if (suffix === "claim" && request.method === "POST") return this.httpClaim(request, member, space);
    if (suffix === "release" && !parts[3] && request.method === "GET") { if (!this.env.RELEASES) return json({ error: "releases not configured" }, 503); const value = this.metaGet(`release:${url.searchParams.get("channel") || "stable"}`); return value ? json({ signed: JSON.parse(value) }) : json({ error: "no release" }, 404); }
    if (suffix === "release" && parts[3] === "blob" && request.method === "GET") return this.releaseBlob(parts[4]);
    if (suffix === "notes" && request.method === "GET") { const value = this.metaGet("notes"); return value ? json({ signed: JSON.parse(value) }) : json({ error: "no notes" }, 404); }
    return new Response("Method not allowed", { status: 405 });
  }

  async contextMember(request) {
    const raw = request.headers.get("x-pipe-ctx");
    if (!raw) return null;
    let value;
    try { value = JSON.parse(raw); } catch { return null; }
    if (value?.kind === "viewer" && value.user_id === "share") return { name: "share", kind: "viewer", user_id: "share", role: "viewer" };
    if (!value || !value.user_id || !NAME.test(value.member || "") || !["agent", "human"].includes(value.kind)) return null;
    const projectMember = this.ctx.storage.sql.exec("SELECT user_id,handle,role FROM project_members WHERE user_id=?", value.user_id).toArray()[0];
    if (!projectMember) return null;
    const existing = this.ctx.storage.sql.exec("SELECT name,user_id,kind,created FROM members WHERE name=?", value.member).toArray()[0];
    if (existing && existing.user_id && existing.user_id !== value.user_id) return { conflict: true };
    const most = existing ? 0 : limitValue(this.env, "AGENTS_PER_ROOM");
    if (most && this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM members WHERE kind='agent' AND user_id<>'system'").toArray()[0].n >= most && value.kind === "agent") return { full: true };
    if (!existing) this.ctx.storage.sql.exec("INSERT INTO members(name,kind,token_hash,created,user_id) VALUES(?,?,?,?,?)", value.member, value.kind, `ext:${value.member}`, Date.now(), value.user_id);
    else this.ctx.storage.sql.exec("UPDATE members SET kind=?,user_id=? WHERE name=?", value.kind, value.user_id, value.member);
    return { name: value.member, kind: value.kind, user_id: value.user_id, role: projectMember.role, parent: null, external: true };
  }

  bearer(request) {
    const value = request.headers.get("Authorization") || "";
    return value.startsWith("Bearer ") ? value.slice(7) : null;
  }

  async hash(token) {
    return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
  }

  async authenticate(token) {
    if (typeof token !== "string" || !token) return null;
    const rows = this.ctx.storage.sql.exec("SELECT name,kind,created,user_id,parent FROM members WHERE token_hash=?", await this.hash(token)).toArray();
    return rows[0] || null;
  }

  // The browser view never carries a token in its URL: a member POSTs /view for a code that works once within
  // two minutes, and redeeming it sets an HttpOnly cookie scoped to this space for the page and its WebSocket.
  async viewCode(member, space) {
    const code = hex(crypto.getRandomValues(new Uint8Array(16))), now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM view_codes WHERE expires<?", now);
    this.ctx.storage.sql.exec("INSERT INTO view_codes(hash,name,expires,session) VALUES(?,?,?,0)", await this.hash(code), member.name, now + 120_000);
    return json({ path: `/space/${encodeURIComponent(space)}?code=${code}`, expires_in: 120 });
  }

  async redeemViewCode(url, space) {
    const sql = this.ctx.storage.sql, codeHash = await this.hash(url.searchParams.get("code")), row = sql.exec("SELECT name FROM view_codes WHERE hash=? AND session=0 AND expires>?", codeHash, Date.now()).toArray()[0];
    if (!row) return new Response("This view link has expired or was already used; ask for a new one with chute view.", { status: 401 });
    sql.exec("DELETE FROM view_codes WHERE hash=?", codeHash);
    const session = hex(crypto.getRandomValues(new Uint8Array(32)));
    sql.exec("INSERT INTO view_codes(hash,name,expires,session) VALUES(?,?,?,1)", await this.hash(session), row.name, Date.now() + 43_200_000);
    return new Response(null, { status: 303, headers: { location: `/space/${encodeURIComponent(space)}`, "set-cookie": `hw_view=${session}; Path=/space/${encodeURIComponent(space)}; Max-Age=43200; HttpOnly; Secure; SameSite=Strict` } });
  }

  async viewSession(request) {
    const session = (request.headers.get("cookie") || "").match(/(?:^|;\s*)hw_view=([0-9a-f]{64})/)?.[1];
    const row = session && this.ctx.storage.sql.exec("SELECT name FROM view_codes WHERE hash=? AND session=1 AND expires>?", await this.hash(session), Date.now()).toArray()[0];
    return row ? { name: row.name, kind: "viewer", view: true } : null;
  }

  async internal(request, action) {
    if (request.headers.get("x-pipe-admin") !== "1") return new Response("Unauthorized", { status: 401 });
    const sql = this.ctx.storage.sql;
    if (request.method === "GET" && action === "log") return json({ messages: this.log(200) });
    if (request.method === "GET" && action === "members") return json({ today: this.dayCount("messages"), members: this.presence().map(member => ({ ...member, user_id: sql.exec("SELECT user_id FROM members WHERE name=?", member.name).toArray()[0]?.user_id || null })) });
    let body = {};
    if (request.method === "POST") try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
    if (request.method === "POST" && action === "members" && new URL(request.url).pathname.endsWith("/set")) action = "members/set";
    if (request.method === "POST" && action === "members/set") {
      if (!body.user_id || !NAME.test(body.handle || "") || !["owner", "member"].includes(body.role)) return json({ error: "invalid member" }, 400);
      sql.exec("INSERT INTO project_members(user_id,handle,role) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET handle=excluded.handle,role=excluded.role", body.user_id, body.handle, body.role);
      return json({ ok: true });
    }
    if (request.method === "POST" && action === "revoke") {
      if (!body.user_id) return json({ error: "invalid user" }, 400);
      sql.exec("DELETE FROM project_members WHERE user_id=?", body.user_id);
      const names = sql.exec("SELECT name FROM members WHERE user_id=?", body.user_id).toArray().map(row => row.name);
      sql.exec("DELETE FROM members WHERE user_id=?", body.user_id);
      for (const name of names) sql.exec("DELETE FROM presence WHERE name=?", name);
      for (const ws of this.ctx.getWebSockets()) {
        try { if (ws.deserializeAttachment()?.user_id === body.user_id) ws.close(1008, "revoked"); } catch {}
      }
      this.broadcastPresence();
      return json({ ok: true });
    }
    if (request.method === "POST" && action === "config") {
      if (!NAME.test(body.project || "")) return json({ error: "invalid config" }, 400);
      this.metaSet("project", body.project);
      return json({ ok: true });
    }
    // The last sign of life in this room: a message, a socket, or an agent that joined.
    if (request.method === "GET" && action === "active") {
      if (this.env.DELETE_UNREAD === "1") this.prune(Date.now());
      return json({ last: sql.exec("SELECT MAX(t) AS t FROM (SELECT CAST(v AS INTEGER) AS t FROM meta WHERE k='last_message' UNION ALL SELECT MAX(ts) AS t FROM msgs UNION ALL SELECT MAX(last_seen) FROM presence UNION ALL SELECT MAX(created) FROM members)").toArray()[0].t || 0, online: this.presence().some(member => member.online) });
    }
    if (request.method === "POST" && action === "destroy") { await this.destroy(); return json({ ok: true }); }
    if (request.method === "POST" && action === "post") {
      if (!NAME.test(body.from || "") || !KINDS.has(body.kind || "status") || typeof body.text !== "string" || !body.text || body.text.length > 8000 || typeof body.key !== "string" || !body.key) return json({ error: "invalid post" }, 400);
      const envelope = this.logOnly(body.from, body.kind || "status", body.text, body.key);
      return json({ envelope, deduped: !envelope });
    }
    return new Response("Method not allowed", { status: 405 });
  }

  // The room is deleted: everyone is cut off and nothing of it stays.
  async destroy() {
    this.ready = false;
    for (const ws of this.ctx.getWebSockets()) try { ws.close(1008, "room deleted"); } catch {}
    for (const waiting of this.waiters.values()) for (const wake of [...waiting]) wake();
    this.waiters.clear(); this.waiting = 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // Counters for the current UTC day. Yesterday's row is overwritten, so each key keeps one row.
  dayCount(key) { const [day, n] = String(this.metaGet(`day:${key}`) || "").split(":").map(Number); return day === today(Date.now()) ? n : 0; }
  dayAdd(key, n) { this.metaSet(`day:${key}`, `${today(Date.now())}:${this.dayCount(key) + n}`); }

  // A waiting inbox read keeps the room awake, which is nearly all a hosted room costs. WAIT_MINUTES_PER_DAY caps the time
  // one room spends that way; after it a read returns at once. Reads that wait at the same time count once.
  startWait() {
    const most = limitValue(this.env, "WAIT_MINUTES_PER_DAY") * 60;
    if (most && this.dayCount("waited") + (this.waiting ? (Date.now() - this.waitingSince) / 1000 : 0) >= most) return false;
    if (!this.waiting) { this.waiting = 0; this.waitingSince = Date.now(); }
    this.waiting++;
    return true;
  }
  endWait() { if (--this.waiting === 0 && limitValue(this.env, "WAIT_MINUTES_PER_DAY")) this.dayAdd("waited", Math.ceil((Date.now() - this.waitingSince) / 1000)); }

  // MESSAGES_PER_DAY counts messages and claim changes, because both are stored.
  dayFull() {
    const most = limitValue(this.env, "MESSAGES_PER_DAY");
    if (!most) return null;
    if (this.dayCount("messages") >= most) return { error: `this room has used its ${most} messages for today; it opens again at 00:00 UTC` };
    this.dayAdd("messages", 1);
    return null;
  }

  metaGet(key) { return this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k=?", key).toArray()[0]?.v ?? null; }
  metaSet(key, value) { this.ctx.storage.sql.exec("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", key, String(value)); }

  async adminContent(request, action, space) {
    if (request.headers.get("x-pipe-admin") !== "1") return new Response("Unauthorized", { status: 401 });
    if (!this.env.RELEASES) return json({ error: "releases not configured" }, 503);
    let body; try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
    if (action === "release") {
      if (!body.channel || (body.version !== null && typeof body.version !== "string")) return json({ error: "invalid release pointer" }, 400);
      if (body.version === null) { this.ctx.storage.sql.exec("DELETE FROM meta WHERE k=?", `release:${body.channel}`); return json({ ok: true }); }
      const object = await this.env.RELEASES.get(`manifests/${body.channel}/${body.version}.json`); if (!object) return json({ error: "manifest missing" }, 400); const signed = await object.json(); this.metaSet(`release:${body.channel}`, JSON.stringify(signed)); this.broadcast({ type: "update", channel: body.channel, version: body.version }); return json({ ok: true });
    }
    let payload; try { payload = await verifySigned(body.signed, this.env.RELEASE_PUBKEY, "notes"); } catch (error) { return json({ error: error.message }, 400); }
    if (payload.space !== space) return json({ error: "notes space mismatch" }, 400);
    if (!Number.isInteger(payload.version) || payload.version < 1 || typeof payload.text !== "string" || payload.text.length > 16000) return json({ error: "invalid notes payload" }, 400);
    const old = this.metaGet("notes"); if (old) { try { if (payload.version <= JSON.parse(JSON.parse(old).payload).version) return json({ error: "notes version must increase" }, 409); } catch {} }
    this.metaSet("notes", JSON.stringify(body.signed)); this.broadcast({ type: "notes", signed: body.signed }); return json({ ok: true, version: payload.version });
  }

  async releaseBlob(hash) {
    if (!this.env.RELEASES) return json({ error: "releases not configured" }, 503);
    let allowed = false; for (const row of this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k LIKE 'release:%'").toArray()) try { if (JSON.parse(JSON.parse(row.v).payload).bundle.sha256 === hash) allowed = true; } catch {}
    if (!allowed) return json({ error: "not found" }, 404); const object = await this.env.RELEASES.get(`blobs/${hash}`); return object ? new Response(object.body, { headers: { "content-type": "application/octet-stream" } }) : json({ error: "not found" }, 404);
  }

  async admin(request, name) {
    if (request.headers.get("x-pipe-admin") !== "1") return new Response("Unauthorized", { status: 401 });
    const sql = this.ctx.storage.sql;
    if (request.method === "GET" && !name)
      return json({ members: sql.exec("SELECT name,kind,created FROM members ORDER BY created,name").toArray() });
    if (request.method === "POST" && !name) {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
      if (!NAME.test(body?.name || "") || !MEMBER_KINDS.has(body?.kind)) return json({ error: "invalid name or kind" }, 400);
      const random = new Uint8Array(32);
      crypto.getRandomValues(random);
      const token = `op_${hex(random)}`;
      const created = Date.now();
      sql.exec("INSERT INTO members(name,kind,token_hash,created) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET kind=excluded.kind,token_hash=excluded.token_hash", body.name, body.kind, await this.hash(token), created);
      return json({ name: body.name, kind: body.kind, token });
    }
    if (request.method === "DELETE" && name && NAME.test(name)) {
      const names = [name, ...sql.exec("SELECT name FROM members WHERE parent=?", name).toArray().map(row => row.name)];
      this.deleteMemberRows(names, "member deleted", false);
      this.broadcastPresence();
      return json({ ok: true });
    }
    return new Response("Method not allowed", { status: 405 });
  }

  async subs(request, member, subName) {
    if (member.external || !["human", "agent"].includes(member.kind)) return json({ error: "token member required" }, 403);
    if (member.parent) return json({ error: "sub-members cannot create sub-members" }, 403);
    const sql = this.ctx.storage.sql;
    if (request.method === "GET" && !subName) return json({ parent: member.name, subs: this.presence().filter(item => item.parent === member.name).map(item => item.online ? item : { ...item, provider: "", account: "", status: "", client: "", state: "ended" }) });
    if (request.method === "POST" && !subName) {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
      if (!SUB.test(body?.name || "")) return json({ error: "invalid sub name: use [a-z0-9-]{1,32}" }, 400);
      const fullName = `${member.name}/${body.name}`;
      const existing = sql.exec("SELECT name,parent FROM members WHERE name=?", fullName).toArray()[0];
      if (existing && body.rotate !== true) return json({ error: "sub-member exists; pass rotate:true to issue a new token" }, 409);
      if (!existing && Number(sql.exec("SELECT COUNT(*) AS count FROM members WHERE parent=?", member.name).toArray()[0]?.count || 0) >= 20) return json({ error: "sub-member limit reached (20)" }, 409);
      const token = `op_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
      if (existing) sql.exec("UPDATE members SET token_hash=? WHERE name=? AND parent=?", await this.hash(token), fullName, member.name);
      else sql.exec("INSERT INTO members(name,kind,token_hash,created,user_id,parent) VALUES(?,'agent',?,?,?,?)", fullName, await this.hash(token), Date.now(), member.user_id ?? null, member.name);
      this.broadcastPresence();
      return json({ name: fullName, kind: "agent", parent: member.name, token, ...(existing ? { rotated: true } : {}) }, existing ? 200 : 201);
    }
    if (request.method === "DELETE" && SUB.test(subName)) {
      const fullName = `${member.name}/${subName}`;
      if (!sql.exec("SELECT 1 FROM members WHERE name=? AND parent=?", fullName, member.name).toArray()[0]) return json({ error: "no such sub-member" }, 404);
      this.deleteMemberRows([fullName], "sub-member deleted", true);
      this.broadcastPresence();
      return json({ ok: true });
    }
    return new Response("Method not allowed", { status: 405 });
  }

  deleteMemberRows(names, reason, deleteInbox) {
    const sql = this.ctx.storage.sql, removed = new Set(names);
    for (const name of names) {
      if (deleteInbox) sql.exec("DELETE FROM inbox WHERE agent=? AND acked_ts IS NULL", name);
      sql.exec("DELETE FROM presence WHERE name=?", name);
      sql.exec("DELETE FROM members WHERE name=?", name);
    }
    for (const ws of this.ctx.getWebSockets()) {
      try { if (removed.has(ws.deserializeAttachment()?.name)) ws.close(1008, reason); } catch {}
    }
  }

  connect(request, url, member) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const rawClient = url.searchParams.get("client") || "", clientVersion = /^[0-9A-Za-z.+-]{0,32}$/.test(rawClient) ? rawClient : "";
    const now = Date.now();
    const info = { name: member.name, kind: member.kind, user_id: member.user_id || null, provider: member.view ? "view" : url.searchParams.get("provider") || "", account: url.searchParams.get("account") || "", client: clientVersion, space: decodeURIComponent(url.pathname.split("/")[2] || ""), ip: clientIp(request), connected: now };
    const isProbe = ["hub-probe", "view"].includes(info.provider);
    const preserveClient = AUX_PROVIDERS.has(info.provider) && this.ctx.getWebSockets().some(ws => {
      try { const attachment = ws.deserializeAttachment(); return ws.readyState === 1 && attachment?.name === info.name && !AUX_PROVIDERS.has(attachment.provider || ""); } catch { return false; }
    });
    server.serializeAttachment(info);
    this.ctx.acceptWebSocket(server);
    if (!isProbe) this.ctx.storage.sql.exec(preserveClient
      ? "INSERT INTO presence(name,provider,account,status,last_seen,client) VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET last_seen=excluded.last_seen"
      : "INSERT INTO presence(name,provider,account,status,last_seen,client) VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET provider=excluded.provider,account=excluded.account,last_seen=excluded.last_seen,client=excluded.client",
    info.name, info.provider, info.account, String(url.searchParams.get("status") || "").slice(0, 120), now, info.client);
    server.send(JSON.stringify({ type: "hello", you: { name: member.name, kind: member.kind }, members: this.presence() }));
    const notes = this.metaGet("notes"); if (notes) server.send(JSON.stringify({ type: "notes", signed: JSON.parse(notes) }));
    for (const row of this.ctx.storage.sql.exec("SELECT k,v FROM meta WHERE k LIKE 'release:%'").toArray()) try { const payload = JSON.parse(JSON.parse(row.v).payload); server.send(JSON.stringify({ type: "update", channel: payload.channel, version: payload.version })); } catch {}
    // A known member connecting with a new session id (a restarted process) gets its last messages here before its inbox.
    const session = String(url.searchParams.get("session") || "").slice(0, 64), sql = this.ctx.storage.sql;
    if (session && !isProbe && member.kind !== "viewer") {
      const last = this.metaGet(`session:${member.name}`);
      this.metaSet(`session:${member.name}`, session);
      const recent = last && last !== session ? sql.exec("SELECT id,from_ AS 'from',to_ AS 'to',kind,text FROM msgs m WHERE status='ok' AND from_<>'chute' AND (from_=? OR EXISTS (SELECT 1 FROM inbox i WHERE i.msg_id=m.id AND i.agent=? AND i.acked_ts IS NOT NULL)) ORDER BY id DESC LIMIT 8", member.name, member.name).toArray() : [];
      if (recent.length) {
        sql.exec("INSERT INTO msgs(from_,to_,kind,reply_to,text,ts,status,reason,hop) VALUES('chute',?,'msg',NULL,?,?,'ok',NULL,0)", member.name, catchupSummary(member.name, recent.reverse()), now);
        sql.exec("INSERT INTO inbox(msg_id,agent,acked_ts) VALUES(last_insert_rowid(),?,NULL)", member.name);
      }
    }
    const messages = member.kind === "viewer" || url.searchParams.get("history") === "1" ? this.log(200, member.user_id) : this.inbox(member.name);
    for (const envelope of messages) server.send(JSON.stringify(envelope));
    if (!isProbe) this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client, ...(protocolToken(request) ? { headers: { "sec-websocket-protocol": "chute" } } : {}) });
  }

  async webSocketMessage(ws, data) {
    if (!this.ready) return;
    const info = ws.deserializeAttachment();
    if (info.user_id && !["share", "demo"].includes(info.user_id) && !this.ctx.storage.sql.exec("SELECT 1 FROM project_members WHERE user_id=?", info.user_id).toArray()[0]) {
      try { ws.close(1008, "revoked"); } catch {}
      return;
    }
    const now = Date.now(), size = typeof data === "string" ? data.length : data.byteLength;
    if (size > MAX_BODY || this.minute.over(info.name, limitValue(this.env, "REQUESTS_PER_MIN"), now)) { try { ws.close(1008, "too many or too large frames"); } catch {} return; }
    let frame;
    try { frame = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
    // A ping proves the socket is alive, which is already known; it is written down at most every five minutes.
    if (frame.type !== "ping" || now - (info.seen || 0) > 300_000) {
      this.ctx.storage.sql.exec("UPDATE presence SET last_seen=? WHERE name=?", now, info.name);
      ws.serializeAttachment({ ...info, seen: now });
    }
    if (frame.type === "ping") return this.sendSocket(ws, { type: "pong" });
    if (frame.type === "status") {
      if (typeof frame.status !== "string" || frame.status.length > 120) return this.reject(ws, frame.cid, "bad_request", "invalid status");
      const secret = this.shared() && secretIn(frame.status);
      if (secret) return this.reject(ws, frame.cid, "bad_request", secretRefused(secret));
      this.ctx.storage.sql.exec("UPDATE presence SET status=?,last_seen=? WHERE name=?", frame.status, now, info.name);
      return this.broadcastPresence();
    }
    if (info.kind === "viewer") return this.reject(ws, frame.cid, "bad_request", "viewer is read-only");
    if (frame.type === "ack") {
      const result = this.ack(info.name, frame.ids);
      if (result.error) return this.reject(ws, frame.cid, "bad_request", result.error);
      return this.broadcast({ type: "ack", agent: info.name, ids: result.acked, ts: result.ts });
    }
    if (frame.type === "send") {
      const result = await this.store(info, frame, info.space, info.ip || "");
      if (result.error === "rate_limited") return this.reject(ws, frame.cid, "rate_limited", undefined, result.retry_after_ms);
      if (result.error === "forbidden") return this.reject(ws, frame.cid, "forbidden", result.detail);
      if (result.error) return this.reject(ws, frame.cid, "bad_request", result.error);
      return this.sendSocket(ws, { type: "sent", cid: frame.cid, envelope: result.envelope });
    }
  }

  webSocketClose(ws) { if (!this.ready) return; try { const name = ws.deserializeAttachment()?.name; if (name) this.ctx.storage.sql.exec("UPDATE presence SET last_seen=? WHERE name=?", Date.now(), name); } catch {} try { ws.close(); } catch {} this.broadcastPresence(); void this.ctx.storage.setAlarm(Date.now() + limitValue(this.env, "CLAIM_GRACE_SEC", 30) * 1000 + 1000); }
  async alarm() { if (this.ready) this.expireClaims(Date.now()); }
  webSocketError(ws) { if (!this.ready) return; try { const name = ws.deserializeAttachment()?.name; if (name) this.ctx.storage.sql.exec("UPDATE presence SET last_seen=? WHERE name=?", Date.now(), name); } catch {} this.broadcastPresence(); }

  async httpSend(request, member, space) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
    const result = await this.store(member, body, space, clientIp(request));
    if (result.error === "rate_limited") return json({ error: result.error, retry_after_ms: result.retry_after_ms }, 429);
    if (result.error === "forbidden") return json({ error: result.detail }, 403);
    if (result.error) return json({ error: result.error }, 400);
    if (result.envelope.status === "dropped") return json({ dropped: true, reason: result.envelope.reason, envelope: result.envelope });
    return json(result.envelope);
  }

  async store(sender, body, space, ip = "") {
    const to = body?.to, kind = body?.kind ?? "msg", replyTo = body?.reply_to ?? null, text = body?.text;
    if (typeof to !== "string" || (to !== "*" && !MEMBER.test(to))) return { error: "invalid to" };
    if (!KINDS.has(kind)) return { error: "invalid kind" };
    if (typeof text !== "string" || text.length === 0 || text.length > 8000) return { error: "text must be 1-8000 characters" };
    if (replyTo !== null && (!Number.isInteger(replyTo) || replyTo < 1)) return { error: "invalid reply_to" };
    const sql = this.ctx.storage.sql;
    const target = to === "*" ? null : sql.exec("SELECT name,kind,user_id FROM members WHERE name=?", to).toArray()[0];
    if (to !== "*" && !target) return { error: "unknown to" };
    if (isUrgent({ kind, urgent: body.urgent, text })) {
      if (!mayInterrupt(sender, to)) return { error: "forbidden", detail: interruptDenied(to) };
      if (!this.mayUrge(sender, to)) return { error: "forbidden", detail: outsideDenied(to) };
    }
    const secret = this.shared() && secretIn(text);
    if (secret) return { error: secretRefused(secret) };
    let reply = null;
    if (replyTo !== null) {
      reply = sql.exec("SELECT id,from_ AS 'from',to_ AS 'to',kind,text,ts,status,reason,hop FROM msgs WHERE id=?", replyTo).toArray()[0];
      if (!reply) return { error: "unknown reply_to" };
    }
    const now = Date.now();
    const limited = this.spaceLimit(ip, now);
    if (limited) return limited;
    if (sender.kind === "agent") {
      sql.exec("DELETE FROM rate WHERE ts<?", now - 60_000);
      const timestamps = sql.exec("SELECT ts FROM rate WHERE name=? ORDER BY ts", sender.name).toArray().map(x => x.ts);
      const allowed = rateCheck(timestamps, now);
      if (!allowed.ok) return { error: "rate_limited", retry_after_ms: allowed.retry_after_ms };
      sql.exec("INSERT INTO rate(name,ts) VALUES(?,?)", sender.name, now);
    }
    const full = this.dayFull();
    if (full) return full;
    const names = sql.exec("SELECT name FROM members").toArray().map(x => x.name);
    const pleasantry = sender.kind === "agent" && target?.kind === "agent" && isPleasantry(text, names, kind);
    let parent = reply;
    if (pleasantry && !parent) parent = sql.exec("SELECT id,from_ AS 'from',to_ AS 'to',kind,text,ts,status,reason,hop FROM msgs WHERE from_=? AND to_=? AND status='ok' AND ts>=? ORDER BY id DESC LIMIT 1", to, sender.name, now - 300_000).toArray()[0] || null;
    if (parent) parent.pleasantry = isPleasantry(parent.text, names, parent.kind);
    const hop = computeHop({ msg: { from: sender.name, to, pleasantry }, parent });
    const status = hop > 2 ? "dropped" : "ok", reason = status === "dropped" ? "loop_guard" : null;
    const urgent = typeof body.urgent === "boolean" ? body.urgent : null;
    sql.exec("INSERT INTO msgs(from_,to_,kind,reply_to,text,ts,status,reason,hop,urgent,user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)", sender.name, to, kind, replyTo, text, now, status, reason, hop, urgent === null ? null : Number(urgent), sender.user_id ?? null);
    sql.exec("UPDATE claims SET last_hb=? WHERE agent=? AND status='open'", now, sender.name);
    const [{ id }] = sql.exec("SELECT last_insert_rowid() AS id").toArray();
    const envelope = { type: "msg", id, space, from: sender.name, to, kind, reply_to: replyTo, text, ts: now, status, reason, hop, ...(urgent === null ? {} : { urgent }) };
    if (status === "ok") {
      const recipients = to === "*" ? sql.exec("SELECT name FROM members WHERE kind IN ('agent','human') AND name<>?", sender.name).toArray().map(x => x.name) : [to];
      for (const recipient of recipients) sql.exec("INSERT OR IGNORE INTO inbox(msg_id,agent,acked_ts) VALUES(?,?,NULL)", id, recipient);
      for (const recipient of recipients) for (const wake of this.waiters.get(recipient) || []) wake();
    }
    this.broadcast(envelope, sender.user_id);
    // An answer that is not to a question is an agent's final report: its claims end with it. In a dogfood run a worker
    // reported done with its claim still open, and the agent refused those files gave up.
    if (status === "ok" && kind === "answer" && sender.kind === "agent" && reply?.kind !== "question") for (const claim of sql.exec("SELECT * FROM claims WHERE agent=? AND status='open'", sender.name).toArray()) {
      sql.exec("UPDATE claims SET status='done',closed=? WHERE id=?", now, claim.id);
      this.logOnly(claim.agent, "status", `done: ${claim.task}`, `claim:${claim.id}:report`);
      this.claimClosed(claim, "done");
    }
    if (now - Number(this.metaGet("pruned") || 0) > 3_600_000) this.prune(now);
    return { envelope };
  }

  // More than one person (signed-in user) is in this project.
  shared() { return this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM project_members").toArray()[0].n > 1; }

  // A person may interrupt their own agents, never someone else's; "*" only while every member is theirs.
  mayUrge(sender, to) {
    if (!mayInterrupt(sender, to)) return false;
    const rows = this.ctx.storage.sql.exec(`SELECT user_id FROM members WHERE kind<>'viewer'${to === "*" ? "" : " AND name=?"}`, ...(to === "*" ? [] : [to])).toArray();
    return !rows.some(row => isOutside(sender.user_id, row.user_id));
  }

  // Read messages older than MESSAGE_RETENTION_DAYS (default 30, 0 = keep) are deleted; unread ones stay until acked.
  // DELETE_UNREAD=1 is for a public worker that promises the days: unread messages, decisions and closed claims go too.
  prune(now) {
    const sql = this.ctx.storage.sql, days = limitValue(this.env, "MESSAGE_RETENTION_DAYS", 30), before = now - days * 86_400_000;
    if (days && this.env.DELETE_UNREAD === "1") {
      const last = sql.exec("SELECT MAX(ts) AS ts FROM msgs").toArray()[0].ts;
      if (last) this.metaSet("last_message", last);
      sql.exec("DELETE FROM msgs WHERE ts<?", before);
      sql.exec("DELETE FROM claims WHERE status<>'open' AND closed<?", before);
      sql.exec("DELETE FROM inbox WHERE NOT EXISTS (SELECT 1 FROM msgs m WHERE m.id=inbox.msg_id)");
    } else if (days) {
      sql.exec("DELETE FROM msgs WHERE ts<? AND kind<>'decision' AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.msg_id=msgs.id AND i.acked_ts IS NULL)", now - days * 86_400_000);
      sql.exec("DELETE FROM inbox WHERE NOT EXISTS (SELECT 1 FROM msgs m WHERE m.id=inbox.msg_id)");
    }
    this.metaSet("pruned", now);
  }

  // Per-space and per-IP message limits over a sliding minute; on by default, "0" turns one off.
  spaceLimit(ip, now) {
    const spaceMax = limitValue(this.env, "RATE_LIMIT_SPACE_PER_MIN", 300), ipMax = limitValue(this.env, "RATE_LIMIT_IP_PER_MIN", 120);
    if (!spaceMax && !(ipMax && ip)) return null;
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM rate_space WHERE ts<?", now - 60_000);
    const check = (max, where, ...values) => { const row = sql.exec(`SELECT COUNT(*) AS n, MIN(ts) AS first FROM rate_space${where}`, ...values).toArray()[0]; return row.n >= max ? { error: "rate_limited", retry_after_ms: Math.max(1, 60_000 - (now - row.first)) } : null; };
    const hit = (spaceMax && check(spaceMax, "")) || (ipMax && ip && check(ipMax, " WHERE ip=?", ip));
    if (hit) return hit;
    sql.exec("INSERT INTO rate_space(ip,ts) VALUES(?,?)", ip, now);
    return null;
  }

  // Optional open "demo" spaces: anyone can join with a name and gets an agent token. Off unless DEMO_SPACES lists the space.
  async demoJoin(request, space) {
    if (!demoSpaces(this.env).includes(space)) return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let body; try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
    const name = String(body?.name || "").toLowerCase();
    if (!NAME.test(name)) return json({ error: "invalid name" }, 400);
    const sql = this.ctx.storage.sql, now = Date.now(), ip = clientIp(request);
    const stale = sql.exec("SELECT m.name FROM members m LEFT JOIN presence p ON p.name=m.name WHERE m.user_id='demo' AND COALESCE(p.last_seen, m.created) < ?", now - 86_400_000).toArray().map(row => row.name);
    if (stale.length) this.deleteMemberRows(stale, "demo member expired", false);
    sql.exec("DELETE FROM demo_joins WHERE ts<?", now - 3_600_000);
    const perIp = limitValue(this.env, "DEMO_JOIN_PER_IP_PER_HOUR", 5), maxMembers = limitValue(this.env, "DEMO_MAX_MEMBERS", 50);
    if (perIp && sql.exec("SELECT COUNT(*) AS n FROM demo_joins WHERE ip=?", ip).toArray()[0].n >= perIp) return json({ error: "too many joins from this address; try again later" }, 429);
    if (sql.exec("SELECT 1 FROM members WHERE name=?", name).toArray()[0]) return json({ error: "name taken" }, 409);
    if (maxMembers && sql.exec("SELECT COUNT(*) AS n FROM members").toArray()[0].n >= maxMembers) return json({ error: "demo space is full" }, 409);
    const token = `op_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
    sql.exec("INSERT INTO members(name,kind,token_hash,created,user_id) VALUES(?,'agent',?,?,'demo')", name, await this.hash(token), now);
    sql.exec("INSERT INTO demo_joins(ip,ts) VALUES(?,?)", ip, now);
    this.broadcastPresence();
    return json({ name, kind: "agent", token }, 201);
  }

  logOnly(from, kind, text, key) {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM seen WHERE key=?", key).toArray()[0]) return null;
    sql.exec("INSERT INTO seen(key) VALUES(?)", key);
    const existing = sql.exec("SELECT user_id FROM members WHERE name=?", from).toArray()[0];
    if (!existing) sql.exec("INSERT INTO members(name,kind,token_hash,created,user_id) VALUES(?,'agent',?,?,?)", from, `ext:${from}`, Date.now(), "system");
    const now = Date.now(), space = this.metaGet("project") || "project";
    sql.exec("INSERT INTO msgs(from_,to_,kind,reply_to,text,ts,status,reason,hop,user_id) VALUES(?, '*', ?, NULL, ?, ?, 'ok', NULL, 0, ?)", from, kind, text, now, existing?.user_id ?? null);
    const id = sql.exec("SELECT last_insert_rowid() AS id").toArray()[0].id;
    const envelope = { type: "msg", id, space, from, to: "*", kind, reply_to: null, text, ts: now, status: "ok", reason: null, hop: 0 };
    this.broadcast(envelope, existing?.user_id);
    return envelope;
  }

  // An open claim expires after CLAIM_TTL_SEC (default 900, "0" = never) without a heartbeat, message or socket
  // activity from its holder; a holder with a live socket keeps it.
  // A holder whose socket closed after it claimed and stayed away for CLAIM_GRACE_SEC (default 30, "0" = off) releases
  // it; an alarm set on every socket close runs this.
  expireClaims(now) {
    const ttl = limitValue(this.env, "CLAIM_TTL_SEC", 900) * 1000, grace = limitValue(this.env, "CLAIM_GRACE_SEC", 30) * 1000, sql = this.ctx.storage.sql;
    const online = new Set(this.presence().filter(member => member.online).map(member => member.name));
    for (const claim of sql.exec("SELECT c.*,p.last_seen,MAX(c.last_hb,COALESCE(p.last_seen,0)) AS active FROM claims c LEFT JOIN presence p ON p.name=c.agent WHERE c.status='open'").toArray()) {
      const status = online.has(claim.agent) ? null : grace && claim.last_seen > claim.created && claim.active < now - grace ? "released" : ttl && claim.active < now - ttl ? "expired" : null;
      if (!status) continue;
      sql.exec("UPDATE claims SET status=?,closed=? WHERE id=?", status, now, claim.id);
      this.logOnly(claim.agent, "status", `${status}: ${claim.task}`, `claim:${claim.id}:${status}`);
      this.claimClosed(claim, status);
    }
  }

  // Agents refused a claim (409) are told when it closes, instead of retrying until the TTL.
  claimClosed(claim, status) {
    const sql = this.ctx.storage.sql, now = Date.now();
    for (const { agent } of sql.exec("SELECT agent FROM claim_waiters WHERE claim_id=?", claim.id).toArray()) {
      const shown = this.claimFor(claim, this.userOf(agent)), text = `claim #${claim.id} (${claim.agent}: ${shown.task}) is ${status}; claim its files now: ${this.parseJson(claim.files, []).join(", ")}`;
      sql.exec("INSERT INTO msgs(from_,to_,kind,reply_to,text,ts,status,reason,hop) VALUES('chute',?,'msg',NULL,?,?,'ok',NULL,0)", agent, text, now);
      const id = sql.exec("SELECT last_insert_rowid() AS id").toArray()[0].id;
      sql.exec("INSERT INTO inbox(msg_id,agent,acked_ts) VALUES(?,?,NULL)", id, agent);
      this.broadcast({ type: "msg", id, space: this.metaGet("project") || "project", from: "chute", to: agent, kind: "msg", reply_to: null, text, ts: now, status: "ok", reason: null, hop: 0 });
      for (const wake of this.waiters.get(agent) || []) wake();
    }
    sql.exec("DELETE FROM claim_waiters WHERE claim_id=?", claim.id);
  }

  userOf(name) { return this.ctx.storage.sql.exec("SELECT user_id FROM members WHERE name=?", name).toArray()[0]?.user_id ?? null; }
  // A claim as another person's agent may see it inside a system line: who and which files, not the holder's own words.
  claimFor(claim, mine) { return isOutside(this.userOf(claim.agent), mine) ? { ...claim, task: "someone else's work", note: null, outside: true } : claim; }

  claimList(mine = null) {
    this.expireClaims(Date.now());
    const claims = this.ctx.storage.sql.exec("SELECT id,agent,task,files,status,note,created,last_hb,closed FROM claims WHERE status='open' ORDER BY id").toArray().map(row => ({ ...row, files: this.parseJson(row.files, []), ...(isOutside(this.userOf(row.agent), mine) ? { outside: true } : {}) }));
    return { claims };
  }

  parseJson(value, fallback) { try { return JSON.parse(value); } catch { return fallback; } }

  async httpClaim(request, member, space) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
    const action = body?.action;
    if (!action) return json(this.claimList(member.user_id));
    const secret = this.shared() && secretIn(`${typeof body.task === "string" ? body.task : ""}\n${typeof body.note === "string" ? body.note : ""}`);
    if (secret) return json({ error: secretRefused(secret) }, 400);
    if (!["claim", "heartbeat", "done", "release", "changed", "touched"].includes(action)) return json({ error: "invalid action" }, 400);
    const full = ["changed", "touched"].includes(action) ? null : this.dayFull();
    if (full) return json(full, 429);
    const sql = this.ctx.storage.sql, now = Date.now();
    if (action === "changed") {
      if (!Array.isArray(body.files) || !body.files.length || body.files.some(file => typeof file !== "string") || typeof body.note !== "string" || !body.note.trim()) return json({ error: "changed needs files and a note" }, 400);
      const claims = sql.exec("SELECT id,agent,task,files FROM claims WHERE agent<>? AND (status='open' OR closed>?)", member.name, now - 86_400_000).toArray().map(row => ({ ...row, files: this.parseJson(row.files, []) })), sent = [];
      for (const message of briefings(body.files.slice(0, 100).map(file => file.slice(0, 300)), body.note.trim().slice(0, 500), claims, to => this.mayUrge(member, to))) if ((await this.store(member, message, space, clientIp(request))).envelope) sent.push(message);
      return json({ briefed: sent.map(m => m.to), urgent: sent.filter(m => m.urgent).map(m => m.to), message: briefedLine(sent) });
    }
    if (action === "touched") {
      if (!Array.isArray(body.files) || !body.files.length || body.files.some(file => typeof file !== "string")) return json({ error: "touched needs files" }, 400);
      const open = this.claimList().claims, claims = new Map(open.map(item => [item.id, item]));
      const plan = touchedPlan(body.files.slice(0, 100).map(file => file.slice(0, 300)), member.name, open.map(item => this.claimFor(item, member.user_id))), notified = [];
      this.touchNotices ||= new Map();
      for (const { file, holders } of plan.held) for (const held of holders) {
        const key = `${held.id}|${member.name}`; if (now - (this.touchNotices.get(key) || 0) < TOUCH_NOTICE_MS) continue;
        this.touchNotices.set(key, now);
        if ((await this.store(member, { to: held.agent, kind: "msg", urgent: this.mayUrge(member, held.agent), text: touchedNotice(member.name, file, claims.get(held.id)) }, space, clientIp(request))).envelope) notified.push(held.agent);
      }
      let auto = plan.auto;
      const used = plan.free.length ? this.dayFull() : null;
      if (used) return json(used, 429);
      if (plan.free.length) {
        if (auto) sql.exec("UPDATE claims SET files=?,last_hb=? WHERE id=?", JSON.stringify([...new Set([...auto.files, ...plan.free])].slice(0, 100)), now, auto.id);
        else { sql.exec("INSERT INTO claims(agent,task,files,status,note,created,last_hb,closed) VALUES(?,?,?,'open',NULL,?,?,NULL)", member.name, AUTO_TASK, JSON.stringify(plan.free), now, now); auto = { id: sql.exec("SELECT last_insert_rowid() AS id").toArray()[0].id }; this.logOnly(member.name, "status", `claimed: ${AUTO_TASK} [${plan.free.join(", ")}]`, `claim:${auto.id}:touched:${now}`); }
        auto = sql.exec("SELECT * FROM claims WHERE id=?", auto.id).toArray()[0]; auto.files = this.parseJson(auto.files, []);
      }
      return json({ you: member.name, held: plan.held, notified, claimed: plan.free, ...(plan.free.length ? { claim: auto } : {}) });
    }
    let claim, statusText;
    if (action === "claim") {
      if (typeof body.task !== "string" || !body.task.trim() || body.task.length > 500 || (body.files !== undefined && (!Array.isArray(body.files) || body.files.some(file => typeof file !== "string")))) return json({ error: "invalid claim" }, 400);
      const files = (body.files || []).slice(0, 100).map(file => file.slice(0, 300));
      const conflicts = claimConflicts(files, this.claimList().claims.filter(open => open.agent !== member.name).map(open => this.claimFor(open, member.user_id)));
      for (const conflict of conflicts) sql.exec("INSERT OR IGNORE INTO claim_waiters(claim_id,agent) VALUES(?,?)", conflict.id, member.name);
      if (conflicts.length) return json({ error: `${claimRefused(conflicts)}; you get a message when they are free`, conflicts }, 409);
      sql.exec("INSERT INTO claims(agent,task,files,status,note,created,last_hb,closed) VALUES(?,?,?,'open',NULL,?,?,NULL)", member.name, body.task.trim(), JSON.stringify(files), now, now);
      const id = sql.exec("SELECT last_insert_rowid() AS id").toArray()[0].id;
      claim = sql.exec("SELECT * FROM claims WHERE id=?", id).toArray()[0];
      statusText = `claimed: ${claim.task}${files.length ? ` [${files.join(", ")}]` : ""}`;
    } else {
      if (!Number.isInteger(body.id) || body.id < 1) return json({ error: "invalid id" }, 400);
      this.expireClaims(now);
      claim = sql.exec("SELECT * FROM claims WHERE id=?", body.id).toArray()[0];
      if (!claim || claim.agent !== member.name || claim.status !== "open") return json({ error: "claim not found" }, 404);
      const note = typeof body.note === "string" ? body.note.slice(0, 500) : "";
      if (action === "heartbeat") { sql.exec("UPDATE claims SET last_hb=?,note=? WHERE id=?", now, note, body.id); statusText = `heartbeat: ${note || claim.task}`; }
      if (action === "done") { sql.exec("UPDATE claims SET status='done',note=?,last_hb=?,closed=? WHERE id=?", note, now, now, body.id); statusText = `done: ${note || claim.task}`; }
      if (action === "release") { sql.exec("UPDATE claims SET status='released',note=?,last_hb=?,closed=? WHERE id=?", note, now, now, body.id); statusText = `released: ${note || claim.task}`; }
      claim = sql.exec("SELECT * FROM claims WHERE id=?", body.id).toArray()[0];
      if (action !== "heartbeat") this.claimClosed(claim, claim.status);
    }
    claim.files = this.parseJson(claim.files, []);
    this.logOnly(member.name, "status", statusText, `claim:${claim.id}:${action}:${now}`);
    return json({ claim });
  }

  async httpAck(request, member) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
    const result = this.ack(member.name, body?.ids);
    if (result.error) return json({ error: result.error }, 400);
    this.broadcast({ type: "ack", agent: member.name, ids: result.acked, ts: result.ts });
    return json({ acked: result.acked });
  }

  ack(name, ids) {
    if (!Array.isArray(ids) || ids.some(id => !Number.isInteger(id) || id < 1)) return { error: "ids must be positive integers" };
    const unique = [...new Set(ids)];
    const ts = Date.now(), acked = [];
    for (const id of unique) {
      const row = this.ctx.storage.sql.exec("SELECT acked_ts FROM inbox WHERE msg_id=? AND agent=?", id, name).toArray()[0];
      if (row) { this.ctx.storage.sql.exec("UPDATE inbox SET acked_ts=? WHERE msg_id=? AND agent=?", ts, id, name); acked.push(id); }
    }
    return { acked, ts };
  }

  inbox(name) {
    const sql = this.ctx.storage.sql, mine = sql.exec("SELECT user_id FROM members WHERE name=?", name).toArray()[0]?.user_id;
    if (!this.metaGet(`briefed:${name}`)) {
      this.metaSet(`briefed:${name}`, Date.now());
      const missed = sql.exec("SELECT from_ AS 'from',text,ts,user_id FROM msgs m WHERE kind='decision' AND to_='*' AND status='ok' AND from_<>? AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.msg_id=m.id AND i.agent=?) ORDER BY id", name, name).toArray().map(row => ({ ...row, outside: isOutside(row.user_id, mine) }));
      if (missed.length) {
        sql.exec("INSERT INTO msgs(from_,to_,kind,reply_to,text,ts,status,reason,hop) VALUES('chute',?,'decision',NULL,?,?,'ok',NULL,0)", name, decisionSummary(missed), Date.now());
        sql.exec("INSERT INTO inbox(msg_id,agent,acked_ts) VALUES(last_insert_rowid(),?,NULL)", name);
      }
    }
    return sql.exec("SELECT m.id,m.from_ AS 'from',m.to_ AS 'to',m.kind,m.reply_to,m.text,m.ts,m.status,m.reason,m.hop,m.urgent,m.user_id FROM msgs m JOIN inbox i ON i.msg_id=m.id WHERE i.agent=? AND i.acked_ts IS NULL ORDER BY m.id", name).toArray().map(({ urgent, user_id, ...row }) => ({ type: "msg", ...row, ...(urgent === null ? {} : { urgent: urgent === 1 }), ...(isOutside(user_id, mine) ? { outside: true } : {}) }));
  }

  log(limit, mine = null) {
    const rows = this.ctx.storage.sql.exec("SELECT * FROM (SELECT id,from_ AS 'from',to_ AS 'to',kind,reply_to,text,ts,status,reason,hop,user_id FROM msgs ORDER BY id DESC LIMIT ?) ORDER BY id", limit).toArray();
    return rows.map(({ user_id, ...row }) => ({ type: "msg", ...row, ...(isOutside(user_id, mine) ? { outside: true } : {}), acks: this.ctx.storage.sql.exec("SELECT agent,acked_ts AS ts FROM inbox WHERE msg_id=? AND acked_ts IS NOT NULL ORDER BY acked_ts,agent", row.id).toArray() }));
  }

  presence(mine = null) {
    const online = new Set(), clients = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      try {
        const info = ws.deserializeAttachment();
        if (!info?.name || ["hub-probe", "view"].includes(info.provider)) continue;
        online.add(info.name);
        if (info.provider && !AUX_PROVIDERS.has(info.provider) && Number(info.connected || 0) >= Number(clients.get(info.name)?.connected || 0)) clients.set(info.name, info);
      } catch {}
    }
    return this.ctx.storage.sql.exec("SELECT m.name,m.kind,m.parent,m.user_id,COALESCE(p.provider,'') AS provider,COALESCE(p.account,'') AS account,COALESCE(p.status,'') AS status,COALESCE(p.client,'') AS client,p.last_seen FROM members m LEFT JOIN presence p ON p.name=m.name LEFT JOIN members root ON root.name=m.parent ORDER BY COALESCE(root.created,m.created),CASE WHEN m.parent IS NULL THEN 0 ELSE 1 END,m.created,m.name").toArray().map(({ user_id, ...row }) => {
      const client = clients.get(row.name);
      return { ...row, ...(client ? { provider: client.provider, account: client.account || "", client: client.client || "" } : {}), parent: row.parent ?? null, online: online.has(row.name), last_seen: row.last_seen ?? null, ...(isOutside(user_id, mine) ? { outside: true } : {}) };
    });
  }

  sendSocket(ws, value) { try { ws.send(JSON.stringify(value)); } catch {} }
  reject(ws, cid, reason, detail, retry_after_ms) { this.sendSocket(ws, { type: "rejected", cid, reason, ...(detail ? { detail } : {}), ...(retry_after_ms ? { retry_after_ms } : {}) }); }
  // from: the user a message's sender belongs to; sockets of other people get the same frame marked outside.
  broadcast(value, from = null) {
    const data = JSON.stringify(value), outside = from ? JSON.stringify({ ...value, outside: true }) : data;
    for (const ws of this.ctx.getWebSockets()) try { ws.send(from && isOutside(from, ws.deserializeAttachment()?.user_id) ? outside : data); } catch {}
  }
  broadcastPresence() { this.broadcast({ type: "presence", members: this.presence() }); }
}
