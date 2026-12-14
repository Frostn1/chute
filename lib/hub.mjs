import net from "node:net";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pipeHome } from "./creds.mjs";
import { catchupSummary, decisionSummary } from "./format.mjs";
import { hubDurability, hubKeyPath, hubSocketPath } from "./hub-client.mjs";
import { bearerProtocols, wsUrl } from "./bus.mjs";
import { AUTO_TASK, TOUCH_NOTICE_MS, briefedLine, briefings, claimConflicts, claimRefused, computeHop, touchedNotice, touchedPlan, interruptDenied, isPleasantry, isUrgent, mayInterrupt, rateCheck } from "./guard.mjs";

const MAX_LINE = 1_048_576;
const json = value => JSON.stringify(value), parse = (value, fallback = null) => { try { return JSON.parse(value); } catch { return fallback; } };
const hash = value => createHash("sha256").update(value).digest("hex");
// A "local:<room>" space lives only in this hub: no uplink, no identity probe, members registered by `chute up`/`invite`.
const localRoom = space => space.startsWith("local:");

export async function runHub(options = {}) {
  const home = pipeHome(), dir = path.join(home, "hub"), socketPath = hubSocketPath();
  mkdirSync(dir, { recursive: true, mode: 0o700 }); try { chmodSync(home, 0o700); } catch {}
  const keyFile = hubKeyPath(); if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  try { chmodSync(keyFile, 0o600); } catch {}
  const key = readFileSync(keyFile, "utf8").trim(), logFile = path.join(dir, "hub.log"), pidFile = path.join(dir, "hub.pid");
  const log = (event, data = {}) => { try { appendFileSync(logFile, json({ ts: Date.now(), event, ...data }) + "\n"); } catch {} };
  if (process.platform !== "win32" && existsSync(socketPath)) { try { const probe = net.createConnection(socketPath); const live = await new Promise(resolve => { probe.once("connect", () => resolve(true)); probe.once("error", () => resolve(false)); }); probe.destroy(); if (live) { console.log("hub already running"); return; } rmSync(socketPath); } catch {} }
  const durability = hubDurability(), db = new DatabaseSync(path.join(dir, "hub.db")), statementCache = new Map(), stmt = sql => statementCache.get(sql) ?? statementCache.set(sql, db.prepare(sql)).get(sql);
  db.exec("PRAGMA busy_timeout=5000"); db.exec("PRAGMA journal_mode=WAL"); db.exec(`PRAGMA synchronous=${durability === "full" ? "FULL" : "NORMAL"}`);
  db.exec(`CREATE TABLE IF NOT EXISTS members(space TEXT, token_hash TEXT, token TEXT, name TEXT, kind TEXT, verified INTEGER DEFAULT 0, rejected TEXT, provider TEXT, account TEXT, status TEXT, last_attach INTEGER, PRIMARY KEY(space,token_hash));
    CREATE TABLE IF NOT EXISTS envelopes(space TEXT, id INTEGER, cloud_id INTEGER, cid TEXT, from_ TEXT, to_ TEXT, kind TEXT, reply_to INTEGER, cloud_reply_to INTEGER, text TEXT, ts INTEGER, status TEXT, reason TEXT, hop INTEGER, urgent INTEGER, scope TEXT, raw TEXT, PRIMARY KEY(space,id));
    CREATE UNIQUE INDEX IF NOT EXISTS envelopes_cid ON envelopes(space,cid) WHERE cid IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS envelopes_cloud ON envelopes(space,cloud_id) WHERE cloud_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS envelopes_from_ts ON envelopes(space,from_,ts);
    CREATE TABLE IF NOT EXISTS inbox(space TEXT, id INTEGER, member TEXT, acked_ts INTEGER, PRIMARY KEY(space,id,member));
    CREATE TABLE IF NOT EXISTS idmap(space TEXT, local_id INTEGER UNIQUE, cloud_id INTEGER UNIQUE);
    CREATE TABLE IF NOT EXISTS uplink(seq INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE, space TEXT, member TEXT, op TEXT, body TEXT, state TEXT, attempts INTEGER DEFAULT 0, created INTEGER, last_error TEXT, result TEXT);
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS claims(id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT, agent TEXT, task TEXT, files TEXT, status TEXT, note TEXT, created INTEGER, last_hb INTEGER, closed INTEGER);`);
  // A local: room only needs the token hash. The plain token is kept only for spaces on a worker, where the hub
  // talks to the worker as that member. Older hubs stored it for local rooms too: drop it.
  db.exec("UPDATE members SET token=NULL WHERE space LIKE 'local:%' AND token IS NOT NULL");
  const server = net.createServer();
  const listening = await new Promise((resolve, reject) => { server.once("error", error => { if (error.code === "EADDRINUSE") { console.log("hub already running"); resolve(false); } else reject(error); }); server.listen(socketPath, () => resolve(true)); });
  if (!listening) { db.close(); return; } if (process.platform !== "win32") try { chmodSync(socketPath, 0o600); } catch {}
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 }); log("start", { durability });

  let transactionOpen = false, flushHandle = null, afterCommit = [], batchMessages = 0, commits = 0, crashBatch = false, crashReady = false, localMessages = 0;
  const crashAt = Number(process.env.CHUTE_HUB_TEST_CRASH_BEFORE_COMMIT || 0), resetBatch = () => { transactionOpen = false; afterCommit = []; batchMessages = 0; crashBatch = false; crashReady = false; if (flushHandle) clearImmediate(flushHandle); flushHandle = null; };
  function flush() { if (!transactionOpen) return true; if (crashBatch) { if (!crashReady) return false; process.reallyExit(137); } const callbacks = afterCommit; try { db.exec("COMMIT"); commits++; resetBatch(); for (const callback of callbacks) try { callback(); } catch (error) { log("after-commit-error", { error: error.message }); } return true; } catch (error) { try { db.exec("ROLLBACK"); } catch {} log("commit-error", { error: error.message }); resetBatch(); for (const session of sessions) session.socket.destroy(); return false; } }
  const write = (fn, after = null, message = false) => { if (!transactionOpen) { db.exec("BEGIN IMMEDIATE"); transactionOpen = true; flushHandle = setImmediate(flush); } const callbackMark = afterCommit.length, messageMark = batchMessages; db.exec("SAVEPOINT w"); let value; try { value = fn(); db.exec("RELEASE w"); } catch (error) { try { db.exec("ROLLBACK TO w; RELEASE w"); } catch {} afterCommit.length = callbackMark; batchMessages = messageMark; throw error; } if (after) afterCommit.push(after); if (message && ++batchMessages >= 64) flush(); return value; };
  const reserveSeq = (space, ceiling) => { flush(); try { db.exec("BEGIN IMMEDIATE"); stmt("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`seqres:${space}`, String(ceiling)); db.exec("COMMIT"); commits++; } catch (error) { log("sequence-reservation-error", { space, error: error.message }); try { db.exec("ROLLBACK"); } catch {} throw error; } };
  const sessions = new Set(), spaces = new Map(), sequences = new Map(), localTtl = Number(process.env.CHUTE_HUB_LOCAL_TTL_SEC || 900) * 1000;
  const getSpace = space => {
    let state = spaces.get(space); if (state) return state;
    state = { space, sessions: new Set(), online: false, ws: null, reconnect: null, presence: [], queueBusy: false, backoff: 1000, drainBackoff: 1000, drainTimer: null, statusTimer: null };
    spaces.set(space, state); startUplink(state); return state;
  };
  const send = (socket, frame) => { if (!socket.destroyed) socket.write(json(frame) + "\n"); }, sendSerialized = (socket, data, callback) => { if (!socket.destroyed) socket.write(data, callback); };
  const memberRows = space => stmt("SELECT * FROM members WHERE space=?").all(space);
  const memberByToken = (space, token) => stmt("SELECT * FROM members WHERE space=? AND token_hash=?").get(space, hash(token));
  const isLocal = (space, name) => {
    const state = getSpace(space); if ([...state.sessions].some(s => s.member?.name === name)) return true;
    const row = stmt("SELECT last_attach FROM members WHERE space=? AND name=? ORDER BY last_attach DESC LIMIT 1").get(space, name);
    return Boolean(row && (!state.online || Date.now() - row.last_attach <= localTtl));
  };
  const nextId = space => { let state = sequences.get(space); if (!state) { const seq = Number(stmt("SELECT value FROM meta WHERE key=?").get(`seq:${space}`)?.value || 0), reserved = Number(stmt("SELECT value FROM meta WHERE key=?").get(`seqres:${space}`)?.value || 0); state = { value: Math.max(seq, reserved), ceiling: reserved }; sequences.set(space, state); } if (state.value + 1 > state.ceiling) { state.ceiling = state.value + 1024; reserveSeq(space, state.ceiling); } return (localRoom(space) ? 0 : 1_000_000_000) + ++state.value; };
  const recipients = (space, from, to, rows = memberRows(space)) => to === "*" ? [...new Set(rows.filter(r => r.name !== from && isLocal(space, r.name)).map(r => r.name))] : isLocal(space, to) ? [to] : [];
  const envelopeFromRow = row => row?.raw ? parse(row.raw) : null;
  const persist = (space, env, cid = null, cloudId = null) => {
    stmt(`INSERT OR IGNORE INTO envelopes(space,id,cloud_id,cid,from_,to_,kind,reply_to,cloud_reply_to,text,ts,status,reason,hop,urgent,scope,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(space, env.id, cloudId, cid, env.from, env.to, env.kind, env.reply_to, env.cloud_reply_to ?? null, env.text, env.ts, env.status, env.reason, env.hop, env.urgent ? 1 : 0, env.scope ?? null, json(env));
  };
  // Match the cloud socket: every envelope is broadcast; connectSpace performs recipient filtering.
  const deliver = (state, env, onWritten = null, targets = null) => { const data = json(env) + "\n"; let hooked = false; for (const session of state.sessions) if (session.member) { const hook = !hooked && onWritten && (!targets || targets.has(session.member.name)); if (hook) hooked = true; sendSerialized(session.socket, data, hook ? onWritten : undefined); } if (onWritten && !hooked) setImmediate(onWritten); };
  const enqueue = (space, member, op, body, uid = randomUUID()) => {
    write(() => stmt("INSERT OR IGNORE INTO uplink(uid,space,member,op,body,state,created) VALUES(?,?,?,?,?,'queued',?)").run(uid, space, member, op, json(body), Date.now()), () => void drain(getSpace(space)));
  };

  // A local: room has no sub-members, so the agent "up" registered (the lead) is the manager of the other agents.
  const canUrge = (space, member, to) => mayInterrupt(member, to) || (localRoom(space) && to !== "*" && stmt("SELECT value FROM meta WHERE key=?").get(`lead:${space}`)?.value === member.name);
  function localStore(session, frame) {
    const state = getSpace(session.space), old = frame.cid && stmt("SELECT raw FROM envelopes WHERE space=? AND cid=?").get(session.space, frame.cid);
    if (old) { const reply = () => send(session.socket, { type: "sent", cid: frame.cid, envelope: parse(old.raw) }); if (transactionOpen) afterCommit.push(reply); else reply(); return; }
    const now = Date.now(), rows = memberRows(session.space), names = rows.map(r => r.name), stamps = session.member.kind === "agent" ? stmt("SELECT ts FROM envelopes WHERE space=? AND from_=? AND ts>? ORDER BY ts").all(session.space, session.member.name, now - 60_000).map(r => r.ts) : [];
    const limit = session.member.kind === "agent" ? rateCheck(stamps, now) : { ok: true };
    if (!limit.ok) return send(session.socket, { type: "rejected", cid: frame.cid, reason: "rate_limited", retry_after_ms: limit.retry_after_ms });
    if (!frame.to || typeof frame.text !== "string" || !frame.text.length || frame.text.length > 8000) return send(session.socket, { type: "rejected", cid: frame.cid, reason: "bad_request", detail: "invalid message" });
    if (isUrgent(frame) && !canUrge(session.space, session.member, frame.to)) return send(session.socket, { type: "rejected", cid: frame.cid, reason: "forbidden", detail: interruptDenied(frame.to) });
    const localRecipients = recipients(session.space, session.member.name, frame.to, rows);
    if (localRoom(session.space) && frame.to !== "*" && !localRecipients.length) return send(session.socket, { type: "rejected", cid: frame.cid, reason: "bad_request", detail: "unknown to" });
    const id = nextId(session.space);
    let parent = null;
    if (frame.reply_to != null) parent = envelopeFromRow(stmt("SELECT raw FROM envelopes WHERE space=? AND id=?").get(session.space, frame.reply_to));
    else parent = envelopeFromRow(stmt("SELECT raw FROM envelopes WHERE space=? AND from_=? AND to_=? AND status='ok' AND ts>? ORDER BY ts DESC LIMIT 1").get(session.space, frame.to, session.member.name, now - 300_000));
    const pleasantry = session.member.kind === "agent" && isPleasantry(frame.text, names, frame.kind || "msg");
    const hop = computeHop({ msg: { pleasantry, from: session.member.name, to: frame.to }, parent: parent && { ...parent, pleasantry: isPleasantry(parent.text, names, parent.kind) } });
    const dropped = hop > 2;
    const env = { type: "msg", id, space: spaceName(session.space), from: session.member.name, to: frame.to, kind: frame.kind || "msg", reply_to: frame.reply_to ?? null, text: frame.text, ts: now, status: dropped ? "dropped" : "ok", reason: dropped ? "loop_guard" : null, hop, local: true, ...(frame.cid ? { cid: frame.cid } : {}), ...(typeof frame.urgent === "boolean" ? { urgent: frame.urgent } : {}), ...(frame.scope ? { scope: frame.scope } : {}) };
    const needsCloud = !dropped && !localRoom(session.space) && ((frame.to === "*" && (env.kind === "status" || frame.scope === "team")) || (frame.to !== "*" && !localRecipients.length));
    if (needsCloud) env.uplink = "queued";
    const crashThis = crashAt > 0 && ++localMessages === crashAt;
    write(() => { stmt("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`seq:${session.space}`, String(id % 1_000_000_000)); persist(session.space, env, frame.cid); for (const name of dropped ? [] : localRecipients) stmt("INSERT OR IGNORE INTO inbox(space,id,member) VALUES(?,?,?)").run(session.space, id, name); if (needsCloud) enqueue(session.space, session.member.name, "msg", { ...frame, local_id: id }, `msg:${session.space}:${frame.cid || id}`); if (crashThis) { crashBatch = true; deliver(state, env, () => { crashReady = true; setImmediate(flush); }, new Set(localRecipients)); } else deliver(state, env); }, () => send(session.socket, { type: "sent", cid: frame.cid, envelope: env }), true);
    // An answer that is not to a question is an agent's final report: its claims end with it. In a dogfood run a worker
    // reported done with its claim still open, and the agent refused those files gave up.
    if (!dropped && env.kind === "answer" && session.member.kind === "agent" && localRoom(session.space) && parent?.kind !== "question") closeClaims(session.space, session.member.name, "done");
  }

  // As on the worker: a member's first inbox read in a local: room starts with the decisions made before it joined.
  function brief(space, name) {
    if (!localRoom(space) || stmt("SELECT 1 FROM meta WHERE key=?").get(`briefed:${space}:${name}`)) return;
    write(() => stmt("INSERT INTO meta(key,value) VALUES(?,'1')").run(`briefed:${space}:${name}`));
    const missed = stmt("SELECT from_ AS 'from',text,ts FROM envelopes e WHERE space=? AND kind='decision' AND to_='*' AND status='ok' AND from_<>? AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.space=e.space AND i.id=e.id AND i.member=?) ORDER BY id").all(space, name, name);
    if (missed.length) localStore({ space, member: { name: "chute", kind: "human" }, socket: { destroyed: false, write() {} } }, { type: "send", cid: randomUUID(), to: name, kind: "decision", text: decisionSummary(missed) });
  }

  async function identify(space, token, claimedName) {
    const cached = memberByToken(space, token); if (cached?.verified || cached?.rejected || localRoom(space)) return cached;
    const state = getSpace(space), tokenHash = hash(token || "");
    // Probe even when no uplink is up yet: a cold hub has no token to open one with. Skip for 30 s after a failed probe.
    if (token && (state.online || Date.now() - (state.probeFailedAt || 0) > 30_000)) {
      try {
        flush(); const you = await new Promise((resolve, reject) => {
          const ws = new WebSocket(wsUrl(cloudUrl(space), { provider: "hub-probe" }), bearerProtocols(token)), timer = setTimeout(() => { ws.close(); reject(new Error("identity probe timed out")); }, 5000);
          ws.onmessage = event => { const value = parse(String(event.data)); if (value?.type === "hello") { clearTimeout(timer); ws.close(); resolve(value.you); } };
          ws.onerror = () => { ws.onerror = null; clearTimeout(timer); try { ws.close(); } catch {} reject(new Error("identity probe failed")); };
        });
        if (cached && cached.name !== you.name && !cached.name.startsWith("unverified-")) { const reason = `token belongs to ${you.name}, not ${cached.name}`; write(() => stmt("UPDATE members SET rejected=? WHERE space=? AND token_hash=?").run(reason, space, tokenHash)); return memberByToken(space, token); }
        write(() => stmt(`INSERT INTO members(space,token_hash,token,name,kind,verified,last_attach) VALUES(?,?,?,?,?,1,?) ON CONFLICT(space,token_hash) DO UPDATE SET name=excluded.name,kind=excluded.kind,verified=1,rejected=NULL`).run(space, tokenHash, token, you.name, you.kind || "agent", Date.now()));
        for (const session of state.sessions) if (session.member?.token_hash === tokenHash) { session.member.name = you.name; session.member.kind = you.kind || "agent"; session.member.verified = 1; } startUplink(state); return memberByToken(space, token);
      } catch { state.probeFailedAt = Date.now(); }
    }
    if (!cached && !claimedName) return null;
    if (!cached) write(() => stmt("INSERT INTO members(space,token_hash,token,name,kind,verified,last_attach) VALUES(?,?,?,?,?,0,?)").run(space, tokenHash, token, claimedName, "agent", Date.now()));
    return memberByToken(space, token);
  }
  async function attach(session, frame) {
    session.space = String(frame.space).replace(/\/$/, ""); const state = getSpace(session.space), tokenHash = hash(frame.token || "");
    let member = await identify(session.space, frame.token || "", frame.agent);
    if (session.socket.destroyed) return;
    if (member?.rejected) return send(session.socket, { type: "error", error: member.rejected });
    if (!member) return send(session.socket, { type: "error", error: localRoom(session.space) ? "unknown token for this room" : "unknown token, hub offline" });
    write(() => stmt("UPDATE members SET provider=?,account=?,status=COALESCE(NULLIF(?,''),status),last_attach=? WHERE space=? AND token_hash=?").run(frame.provider || "", frame.account || "", frame.status || "", Date.now(), session.space, tokenHash)); member = memberByToken(session.space, frame.token || "");
    brief(session.space, member.name);
    // As on the worker: a known member attaching with a new session id gets its last messages here before its inbox.
    if (frame.session && localRoom(session.space)) {
      const key = `session:${session.space}:${member.name}`, last = stmt("SELECT value FROM meta WHERE key=?").get(key)?.value;
      write(() => stmt("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(frame.session)));
      const recent = last && last !== frame.session ? stmt("SELECT id,from_ AS 'from',to_ AS 'to',kind,text FROM envelopes e WHERE space=? AND status='ok' AND from_<>'chute' AND (from_=? OR EXISTS (SELECT 1 FROM inbox i WHERE i.space=e.space AND i.id=e.id AND i.member=? AND i.acked_ts IS NOT NULL)) ORDER BY id DESC LIMIT 8").all(session.space, member.name, member.name) : [];
      if (recent.length) localStore({ space: session.space, member: { name: "chute", kind: "human" }, socket: { destroyed: false, write() {} } }, { type: "send", cid: randomUUID(), to: member.name, text: catchupSummary(member.name, recent.reverse()) });
    }
    session.member = member; session.token = frame.token; state.sessions.add(session); startUplink(state);
    const members = presence(state);
    send(session.socket, { type: "hello", you: { name: member.name, kind: member.kind }, members, hub: { uplink: state.online ? "online" : "offline" } });
    for (const row of stmt("SELECT e.raw FROM inbox i JOIN envelopes e ON e.space=i.space AND e.id=i.id WHERE i.space=? AND i.member=? AND i.acked_ts IS NULL ORDER BY e.ts,e.id").all(session.space, member.name)) send(session.socket, parse(row.raw));
    broadcastPresence(state); if (state.online) void pullInbox(state, member); updateUplinkStatus(state);
  }
  const presence = state => {
    const map = new Map(state.presence.map(item => [item.name, state.online ? item : { ...item, online: false }]));
    for (const row of memberRows(state.space)) { const live = [...state.sessions].some(s => s.member?.name === row.name); if (live || (localRoom(state.space) && !map.has(row.name))) map.set(row.name, { ...(map.get(row.name) || {}), name: row.name, kind: row.kind, provider: row.provider || "", account: row.account || "", status: row.status || "", online: live, local: true, last_seen: row.last_attach }); }
    return [...map.values()];
  };
  const broadcastPresence = state => { const data = json({ type: "presence", members: presence(state) }) + "\n"; for (const s of state.sessions) sendSerialized(s.socket, data); };

  function ack(session, ids) {
    const now = Date.now(), cloud = [];
    write(() => { for (const id of ids || []) { stmt("UPDATE inbox SET acked_ts=? WHERE space=? AND id=? AND member=?").run(now, session.space, id, session.member.name); if (id < 1_000_000_000 && !localRoom(session.space)) cloud.push(id); } if (cloud.length) enqueue(session.space, session.member.name, "ack", { ids: cloud }); });
    const data = json({ type: "ack", agent: session.member.name, ids, ts: now }) + "\n"; for (const s of getSpace(session.space).sessions) sendSerialized(s.socket, data);
  }

  async function request(session, frame) {
    const space = String(frame.space).replace(/\/$/, ""), state = getSpace(space), route = String(frame.path || "").replace(/^\//, ""), method = frame.method || "GET";
    const member = memberByToken(space, frame.token || "") || await identify(space, frame.token || "", null);
    // who needs no identity: the runner calls it before it attaches, also on a cold hub that is offline.
    if (!member && method === "GET" && route === "who") return respond(session, frame, 200, { members: presence(state) });
    if (!member) return respond(session, frame, 503, { error: "unknown token, hub offline" });
    if (!member.rejected) write(() => stmt("UPDATE members SET last_attach=? WHERE space=? AND token_hash=?").run(Date.now(), space, member.token_hash));
    if (method === "POST" && route === "msg") { const capture = { socket: { destroyed: false, write(line) { const value = parse(line); if (value.type === "sent") send(session.socket, { type: "res", rid: frame.rid, status: 200, body: value.envelope }); else if (value.type === "rejected") send(session.socket, { type: "res", rid: frame.rid, status: value.reason === "rate_limited" ? 429 : value.reason === "forbidden" ? 403 : 400, body: value }); } }, space, member, token: frame.token }; return localStore(capture, { type: "send", ...frame.body, cid: randomUUID() }); }
    if (method === "GET" && route === "inbox") brief(space, member.name);
    if (method === "GET" && route === "inbox") return respond(session, frame, 200, { messages: stmt("SELECT e.raw FROM inbox i JOIN envelopes e ON e.space=i.space AND e.id=i.id WHERE i.space=? AND i.member=? AND i.acked_ts IS NULL ORDER BY e.ts,e.id").all(space, member.name).map(r => parse(r.raw)) });
    if (method === "POST" && route === "ack") { ack({ space, member, token: frame.token }, frame.body?.ids || []); return respond(session, frame, 200, { acked: frame.body?.ids || [] }); }
    if (method === "GET" && route === "who") return respond(session, frame, 200, { members: presence(state) });
    if (method === "GET" && route.startsWith("log")) {
      const limit = Number(new URL("http://x/" + route).searchParams.get("limit") || 50), local = stmt("SELECT id,cloud_id,raw FROM envelopes WHERE space=?").all(space), merged = new Map();
      if (state.online) { const cloud = await cloudFetch(space, frame.token, "GET", `log?limit=${limit}`).catch(() => null); for (const env of cloud?.body?.messages || []) merged.set(`c:${env.id}`, env); }
      for (const row of local) { if (row.cloud_id) merged.delete(`c:${row.cloud_id}`); const mapped = stmt("SELECT cloud_id FROM idmap WHERE space=? AND local_id=?").get(space, row.id); if (mapped) merged.delete(`c:${mapped.cloud_id}`); merged.set(`l:${row.id}`, parse(row.raw)); }
      const messages = [...merged.values()].sort((a, b) => a.ts - b.ts || a.id - b.id).slice(-limit); return respond(session, frame, 200, { messages, members: presence(state) });
    }
    if (localRoom(space) && ["claims", "claim"].includes(route)) { const [status, body] = localClaim(space, member, method === "POST" ? frame.body || {} : {}); return respond(session, frame, status, body); }
    if (method === "POST" && route === "claim" && state.online && !String(frame.body?.id || "").startsWith("pending:")) { const result = await cloudFetch(space, frame.token, "POST", "claim", frame.body).catch(error => ({ status: 503, body: { error: error.message } })); const final = result.status === 404 && frame.body?.action !== "touched" ? await claimAsStatus(space, frame.token, frame.body).catch(error => ({ status: 503, body: { error: error.message } })) : result; return respond(session, frame, final.status, final.body); }
    if (method === "POST" && route === "claim" && !state.online && frame.body?.action === "touched") return respond(session, frame, 503, { error: "offline: edits are not checked against claims until the hub is back online" });
    if (method === "POST" && route === "claim" && !state.online && frame.body?.action === "changed") { enqueue(space, member.name, "claim", frame.body); return respond(session, frame, 200, { message: "queued: the briefings go out when the hub is back online" }); }
    if (method === "POST" && route === "claim" && (!state.online || String(frame.body?.id || "").startsWith("pending:"))) { const pending = String(frame.body?.id || "").startsWith("pending:") ? frame.body.id : `pending:${randomUUID()}`, body = { ...frame.body, id: pending }; enqueue(space, member.name, "claim", body); return respond(session, frame, 200, { claim: { ...body, id: pending, queued: true } }); }
    return proxyOrOffline(frame, state, session);
  }
  function leftUnread(space, name) {
    const rows = stmt("SELECT e.id,e.from_ AS 'from' FROM inbox i JOIN envelopes e ON e.space=i.space AND e.id=i.id WHERE i.space=? AND i.member=? AND i.acked_ts IS NULL AND e.to_=? AND e.from_<>'chute' AND NOT EXISTS (SELECT 1 FROM meta WHERE key='left:'||i.space||':'||i.member||':'||i.id) ORDER BY e.id").all(space, name, name);
    if (!rows.length) return;
    write(() => { for (const row of rows) stmt("INSERT OR IGNORE INTO meta(key,value) VALUES(?,'1')").run(`left:${space}:${name}:${row.id}`); });
    const bySender = Map.groupBy(rows, row => row.from);
    for (const [sender, items] of bySender) localStore({ space, member: { name: "chute", kind: "human" }, socket: { destroyed: false, write() {} } }, { type: "send", cid: randomUUID(), to: sender, text: `${name} left the room without reading ${items.map(item => `#${item.id}`).join(", ")} from you. It will not see ${items.length > 1 ? "them" : "it"} unless it comes back: do that work yourself or give it to someone else.` });
  }

  // Agents refused a claim (409) are told when it closes, instead of waiting out the TTL. In memory: after a hub
  // restart they fall back to retrying.
  const waiting = new Map(), touchNotices = new Map();
  function claimClosed(space, claim, status) {
    for (const name of waiting.get(claim.id) || []) localStore({ space, member: { name: "chute", kind: "human" }, socket: { destroyed: false, write() {} } }, { type: "send", cid: randomUUID(), to: name, text: `claim #${claim.id} (${claim.agent}: ${claim.task}) is ${status}; claim its files now: ${claim.files.join(", ")}` });
    waiting.delete(claim.id);
  }
  function closeClaims(space, agent, status) {
    const now = Date.now(), rows = stmt("SELECT * FROM claims WHERE space=? AND agent=? AND status='open'").all(space, agent);
    write(() => { for (const row of rows) stmt("UPDATE claims SET status=?,closed=? WHERE id=?").run(status, now, row.id); });
    for (const row of rows) claimClosed(space, { ...row, files: parse(row.files, []) }, status);
  }

  // Claims in a local: room, with the worker's rules: overlapping files are refused, and an open claim expires after
  // CHUTE_CLAIM_TTL_SEC (default 900, 0 = never) unless its holder is attached or has sent, attached or heartbeat since.
  function localClaim(space, member, body) {
    const now = Date.now(), ttl = Number(process.env.CHUTE_CLAIM_TTL_SEC ?? 900) * 1000, live = new Set([...getSpace(space).sessions].map(s => s.member?.name)), claimById = id => { const row = stmt("SELECT * FROM claims WHERE id=?").get(id); return { ...row, files: parse(row.files, []) }; };
    if (ttl) write(() => { for (const row of stmt("SELECT c.id,c.agent,MAX(c.last_hb,COALESCE(MAX(m.last_attach),0),COALESCE((SELECT MAX(ts) FROM envelopes e WHERE e.space=c.space AND e.from_=c.agent),0)) active FROM claims c LEFT JOIN members m ON m.space=c.space AND m.name=c.agent WHERE c.space=? AND c.status='open' GROUP BY c.id").all(space)) if (!live.has(row.agent) && row.active < now - ttl) stmt("UPDATE claims SET status='expired',closed=? WHERE id=?").run(now, row.id); });
    const open = stmt("SELECT id FROM claims WHERE space=? AND status='open' ORDER BY id").all(space).map(row => claimById(row.id));
    if (!body.action) return [200, { claims: open }];
    if (body.action === "claim") {
      if (typeof body.task !== "string" || !body.task.trim() || (body.files !== undefined && !Array.isArray(body.files))) return [400, { error: "invalid claim" }];
      const files = (body.files || []).map(String), conflicts = claimConflicts(files, open.filter(claim => claim.agent !== member.name));
      for (const claim of conflicts) waiting.set(claim.id, new Set(waiting.get(claim.id)).add(member.name));
      if (conflicts.length) return [409, { error: `${claimRefused(conflicts)}; you get a message when they are free`, conflicts }];
      return [200, { claim: claimById(write(() => stmt("INSERT INTO claims(space,agent,task,files,status,created,last_hb) VALUES(?,?,?,?,'open',?,?)").run(space, member.name, body.task.trim(), json(files), now, now).lastInsertRowid)) }];
    }
    if (body.action === "changed") {
      if (!Array.isArray(body.files) || !body.files.length || typeof body.note !== "string" || !body.note.trim()) return [400, { error: "changed needs files and a note" }];
      const claims = stmt("SELECT * FROM claims WHERE space=? AND agent<>? AND (status='open' OR closed>?)").all(space, member.name, now - 86_400_000).map(row => ({ ...row, files: parse(row.files, []) }));
      const messages = briefings(body.files.map(String), body.note.trim(), claims, to => canUrge(space, member, to));
      for (const message of messages) localStore({ space, member, socket: { destroyed: false, write() {} } }, { type: "send", cid: randomUUID(), ...message });
      return [200, { briefed: messages.map(m => m.to), urgent: messages.filter(m => m.urgent).map(m => m.to), message: briefedLine(messages) }];
    }
    if (body.action === "touched") {
      if (!Array.isArray(body.files) || !body.files.length || body.files.some(file => typeof file !== "string")) return [400, { error: "touched needs files" }];
      const plan = touchedPlan(body.files.slice(0, 100), member.name, open), notified = [];
      for (const { file, holders } of plan.held) for (const claim of holders) {
        const key = `${space}|${claim.id}|${member.name}`; if (now - (touchNotices.get(key) || 0) < TOUCH_NOTICE_MS) continue;
        touchNotices.set(key, now); notified.push(claim.agent);
        localStore({ space, member, socket: { destroyed: false, write() {} } }, { type: "send", cid: randomUUID(), to: claim.agent, kind: "msg", urgent: canUrge(space, member, claim.agent), text: touchedNotice(member.name, file, claim) });
      }
      let claim = plan.auto;
      if (plan.free.length) {
        if (claim) write(() => stmt("UPDATE claims SET files=?,last_hb=? WHERE id=?").run(json([...new Set([...claim.files, ...plan.free])]), now, claim.id));
        else claim = { id: write(() => stmt("INSERT INTO claims(space,agent,task,files,status,created,last_hb) VALUES(?,?,?,?,'open',?,?)").run(space, member.name, AUTO_TASK, json(plan.free), now, now).lastInsertRowid) };
        claim = claimById(claim.id);
      }
      return [200, { you: member.name, held: plan.held, notified, claimed: plan.free, ...(plan.free.length ? { claim } : {}) }];
    }
    const claim = open.find(item => item.id === body.id && item.agent === member.name), status = { heartbeat: "open", done: "done", release: "released" }[body.action];
    if (!claim || !status) return [404, { error: "claim not found" }];
    write(() => stmt("UPDATE claims SET status=?,note=?,last_hb=?,closed=? WHERE id=?").run(status, String(body.note || "").slice(0, 500), now, status === "open" ? null : now, claim.id));
    if (status !== "open") claimClosed(space, claim, status);
    return [200, { claim: claimById(claim.id) }];
  }
  const respond = (session, frame, status, body) => send(session.socket, { type: "res", rid: frame.rid, status, body });
  async function proxyOrOffline(frame, state, session) {
    if (!state.online) return session && respond(session, frame, 503, { error: "offline" });
    const result = await cloudFetch(frame.space, frame.token, frame.method, frame.path, frame.body).catch(error => ({ status: 503, body: { error: error.message } }));
    if (session) respond(session, frame, result.status, result.body); return result;
  }

  function startUplink(state) {
    if (state.ws || state.reconnect || localRoom(state.space)) return;
    const row = memberRows(state.space)[0]; if (!row?.token) return;
    try {
      flush(); const ws = new WebSocket(wsUrl(cloudUrl(state.space), { provider: "hub", account: "local" }), bearerProtocols(row.token)); state.ws = ws;
      ws.onopen = () => { state.online = true; state.backoff = 1000; state.drainBackoff = 1000; clearTimeout(state.drainTimer); void drain(state); for (const member of memberRows(state.space)) { void pullInbox(state, member); if (!member.verified) void identify(state.space, member.token, member.name); } };
      ws.onmessage = event => { const frame = parse(String(event.data)); if (!frame) return; if (frame.type === "hello") { state.presence = frame.members || []; verifyIdentity(state, row, frame.you); } else if (frame.type === "presence") state.presence = frame.members || []; else if (frame.type === "msg") mergeCloud(state, frame); else if (frame.type === "update" || frame.type === "notes") deliver(state, frame); broadcastPresence(state); };
      ws.onerror = () => { ws.onerror = null; try { ws.close(); } catch {} }; ws.onclose = () => { state.ws = null; state.online = false; broadcastPresence(state); state.reconnect = setTimeout(() => { state.reconnect = null; startUplink(state); }, state.backoff); state.backoff = Math.min(state.backoff * 2, 30_000); };
    } catch { state.online = false; state.reconnect = setTimeout(() => { state.reconnect = null; startUplink(state); }, state.backoff); }
  }
  function verifyIdentity(state, row, you) {
    if (!you?.name) return; if (!row.verified && row.name !== you.name && !row.name.startsWith("unverified-")) { const reason = `token belongs to ${you.name}, not ${row.name}`; write(() => stmt("UPDATE members SET rejected=? WHERE space=? AND token_hash=?").run(reason, state.space, row.token_hash)); log("identity-mismatch", { space: state.space, claimed: row.name, actual: you.name }); }
    else { write(() => stmt("UPDATE members SET name=?,kind=?,verified=1 WHERE space=? AND token_hash=?").run(you.name, you.kind || "agent", state.space, row.token_hash)); for (const session of state.sessions) if (session.member?.token_hash === row.token_hash) { session.member.name = you.name; session.member.kind = you.kind || "agent"; session.member.verified = 1; } }
  }
  function mergeCloud(state, env) {
    if (env.status !== "ok") return; if (stmt("SELECT 1 FROM idmap WHERE space=? AND cloud_id=?").get(state.space, env.id)) return;
    if (isLocal(state.space, env.from)) { const echo = stmt("SELECT * FROM uplink WHERE space=? AND member=? AND op='msg' AND state='inflight' ORDER BY seq").all(state.space, env.from).find(item => { const body = parse(item.body, {}); return body.to === env.to && (body.kind || "msg") === env.kind && body.text === env.text; }); if (echo) { const body = parse(echo.body, {}); write(() => stmt("INSERT OR IGNORE INTO idmap(space,local_id,cloud_id) VALUES(?,?,?)").run(state.space, body.local_id, env.id)); return; } }
    if (!(env.to === "*" || isLocal(state.space, env.to))) return;
    let reply = env.reply_to, cloudReply = null; const map = reply != null && stmt("SELECT local_id FROM idmap WHERE space=? AND cloud_id=?").get(state.space, reply); if (map) { cloudReply = reply; reply = map.local_id; }
    const local = { ...env, reply_to: reply, ...(cloudReply != null ? { cloud_reply_to: cloudReply } : {}) };
    write(() => { persist(state.space, local, null, env.id); let inserted = false; for (const name of recipients(state.space, env.from, env.to)) inserted = stmt("INSERT OR IGNORE INTO inbox(space,id,member) VALUES(?,?,?)").run(state.space, env.id, name).changes > 0 || inserted; if (inserted) deliver(state, local); }, null, true);
  }
  async function pullInbox(state, member) { const result = await cloudFetch(state.space, member.token, "GET", "inbox").catch(() => null); if (result?.status === 200) for (const env of result.body.messages || []) mergeCloudFor(state, env, member.name); }
  function mergeCloudFor(state, env, name) {
    if (env.status !== "ok" || stmt("SELECT 1 FROM idmap WHERE space=? AND cloud_id=?").get(state.space, env.id)) return;
    let reply = env.reply_to, cloudReply = null; const map = reply != null && stmt("SELECT local_id FROM idmap WHERE space=? AND cloud_id=?").get(state.space, reply); if (map) { cloudReply = reply; reply = map.local_id; }
    const local = { ...env, reply_to: reply, ...(cloudReply != null ? { cloud_reply_to: cloudReply } : {}) };
    write(() => { persist(state.space, local, null, env.id); if (stmt("INSERT OR IGNORE INTO inbox(space,id,member) VALUES(?,?,?)").run(state.space, env.id, name).changes) { const data = json(local) + "\n"; for (const session of state.sessions) if (session.member?.name === name) sendSerialized(session.socket, data); } }, null, true);
  }
  function updateUplinkStatus(state) { clearTimeout(state.statusTimer); state.statusTimer = setTimeout(() => { if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return; if (!state.sessions.size && !state.hubStatusSent) return; flush(); const summary = [...state.sessions].map(s => `${s.member.name} ${s.member.status || "idle"}`).join(", ").slice(0, 115); state.hubStatusSent = state.sessions.size > 0; state.ws.send(json({ type: "status", status: state.sessions.size ? `hub: ${state.sessions.size} local agent${state.sessions.size === 1 ? "" : "s"}: ${summary}`.slice(0, 120) : "hub: no local agents" })); }, 2000); }

  async function drain(state) {
    if (state.queueBusy || !state.online) return; state.queueBusy = true;
    try { for (;;) {
      const item = stmt("SELECT * FROM uplink WHERE space=? AND state IN ('queued','inflight') ORDER BY seq LIMIT 1").get(state.space); if (!item) break;
      const member = stmt("SELECT * FROM members WHERE space=? AND name=? ORDER BY last_attach DESC LIMIT 1").get(state.space, item.member); if (!member) { write(() => stmt("UPDATE uplink SET state='failed',last_error='missing member token' WHERE seq=?").run(item.seq)); continue; }
      let body = parse(item.body, {});
      if (item.state === "inflight" && ["msg", "claim"].includes(item.op)) { let found; try { found = item.op === "msg" ? await findDuplicate(state.space, member.token, item.member, body, item.created) : await findClaimDuplicate(state.space, member.token, item.member, body, item.created); } catch (error) { retryDrain(state, item, error.message); break; } if (found) { finishUplink(item, item.op === "claim" ? { claim: found } : found, body.local_id, body); continue; } }
      write(() => stmt("UPDATE uplink SET state='inflight',attempts=attempts+1 WHERE seq=?").run(item.seq));
      let route = item.op === "msg" ? "msg" : item.op, payload = body;
      if (item.op === "msg") { let reply = body.reply_to; if (reply >= 1_000_000_000) reply = stmt("SELECT cloud_id FROM idmap WHERE space=? AND local_id=?").get(state.space, reply)?.cloud_id ?? null; payload = { to: body.to, kind: body.kind, reply_to: reply ?? null, text: body.text, ...(body.scope ? { scope: body.scope } : {}), ...(typeof body.urgent === "boolean" ? { urgent: body.urgent } : {}) }; }
      if (item.op === "claim" && String(body.id || "").startsWith("pending:") && body.action !== "claim") { const real = stmt("SELECT value FROM meta WHERE key=?").get(`claimmap:${body.id}`)?.value; if (!real) { write(() => stmt("UPDATE uplink SET state='queued' WHERE seq=?").run(item.seq)); retryDrain(state, null, "waiting for claim id"); break; } payload = { ...body, id: real }; }
      if (item.op === "claim" && body.action === "claim" && String(body.id || "").startsWith("pending:")) { payload = { ...body }; delete payload.id; }
      let result = await cloudFetch(state.space, member.token, "POST", route, payload).catch(error => ({ network: true, body: { error: error.message } }));
      if (item.op === "claim" && result.status === 404) result = await claimAsStatus(state.space, member.token, payload).catch(error => ({ network: true, body: { error: error.message } }));
      if (result.network || result.status >= 500) { retryDrain(state, item, result.body?.error || `HTTP ${result.status}`); break; }
      if (result.status === 429) { write(() => stmt("UPDATE uplink SET state='queued',last_error='rate limited' WHERE seq=?").run(item.seq)); clearTimeout(state.drainTimer); state.drainTimer = setTimeout(() => drain(state), Number(result.body.retry_after_ms || 1000)); break; }
      if (result.status >= 400) { write(() => stmt("UPDATE uplink SET state='failed',last_error=? WHERE seq=?").run(json(result.body), item.seq)); continue; }
      state.drainBackoff = 1000; finishUplink(item, result.body, body.local_id, body);
    } } finally { state.queueBusy = false; }
  }
  function retryDrain(state, item, error) { if (item) write(() => stmt("UPDATE uplink SET state='queued',last_error=? WHERE seq=?").run(error, item.seq)); clearTimeout(state.drainTimer); state.drainTimer = setTimeout(() => drain(state), state.drainBackoff); state.drainBackoff = Math.min(state.drainBackoff * 2, 30_000); }
  // Token spaces on the deployed worker (before the router change on this branch is deployed) have no /claim route:
  // post the claim as a team status line instead, the same text the cloud room shows for real claims.
  async function claimAsStatus(space, token, body) {
    const files = Array.isArray(body.files) && body.files.length ? ` [${body.files.join(", ")}]` : "";
    const text = body.action === "claim" ? `claimed: ${body.task}${files}` : `${body.action === "heartbeat" ? "heartbeat" : body.action} (claim ${body.id}): ${body.note || ""}`.trim();
    const sent = await cloudFetch(space, token, "POST", "msg", { to: "*", kind: "status", text });
    if (sent.status !== 200) return sent;
    return { status: 200, body: { claim: { id: body.action === "claim" ? `status:${sent.body.id}` : body.id, action: body.action, task: body.task, files: body.files || [], via: "status", status_msg: sent.body.id } } };
  }
  function finishUplink(item, result, localId, body = {}) { write(() => { stmt("UPDATE uplink SET state='done',result=? WHERE seq=?").run(json(result), item.seq); if (item.op === "msg" && result?.id && localId) stmt("INSERT OR IGNORE INTO idmap(space,local_id,cloud_id) VALUES(?,?,?)").run(item.space, localId, result.id); if (item.op === "claim" && body.action === "claim" && String(body.id || "").startsWith("pending:") && result?.claim?.id != null) stmt("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`claimmap:${body.id}`, String(result.claim.id)); }); }
  async function findDuplicate(space, token, member, body, created) { const result = await cloudFetch(space, token, "GET", "log?limit=200"); if (result.status >= 500) throw new Error(`HTTP ${result.status}`); return result.body.messages?.find(e => e.from === member && e.to === body.to && e.kind === (body.kind || "msg") && e.text === body.text && e.ts >= created - 60_000); }
  async function findClaimDuplicate(space, token, member, body, created) { if (body.action !== "claim") return null; const result = await cloudFetch(space, token, "GET", "claims"); if (result.status >= 500) throw new Error(`HTTP ${result.status}`); return result.body.claims?.find(claim => claim.agent === member && claim.task === body.task && claim.created >= created - 60_000 && !["done", "released"].includes(claim.status)); }
  function cloudUrl(space) { const override = process.env.CHUTE_HUB_UPLINK_OVERRIDE; if (!override) return space; const original = new URL(space), target = new URL(override); original.protocol = target.protocol; original.host = target.host; return original.toString().replace(/\/$/, ""); }
  async function cloudFetch(space, token, method = "GET", route = "", body) { flush(); const response = await fetch(cloudUrl(space).replace(/\/$/, "") + "/" + String(route).replace(/^\//, ""), { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: json(body) }), signal: AbortSignal.timeout(5000) }); const raw = await response.text(); return { status: response.status, body: parse(raw, { error: raw }) }; }
  const spaceName = space => { const parts = new URL(space).pathname.split("/").filter(Boolean); return decodeURIComponent(parts[parts.indexOf("space") + 1] || parts.at(-1) || "space"); };
  const synchronous = Number(Object.values(stmt("PRAGMA synchronous").get())[0]), hubStatus = () => ({ pid: process.pid, sessions: sessions.size, durability, synchronous, commits, spaces: Object.fromEntries([...spaces].map(([space, state]) => [space, { uplink: state.online ? "online" : "offline", queue: stmt("SELECT count(*) n FROM uplink WHERE space=? AND state IN ('queued','inflight')").get(space).n, failed: stmt("SELECT count(*) n FROM uplink WHERE space=? AND state='failed'").get(space).n, sessions: [...state.sessions].filter(s => s.member).map(s => ({ name: s.member.name, provider: s.member.provider || "", status: s.member.status || "" })) }])) });

  for (const row of stmt("SELECT DISTINCT space FROM members UNION SELECT DISTINCT space FROM uplink WHERE state IN ('queued','inflight')").all()) getSpace(row.space);
  const retention = Number(process.env.CHUTE_HUB_RETENTION_DAYS || 30) * 86_400_000;
  const prune = () => { const cutoff = Date.now() - retention; write(() => { stmt("DELETE FROM envelopes WHERE ts<? AND kind<>'decision' AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.space=envelopes.space AND i.id=envelopes.id AND i.acked_ts IS NULL)").run(cutoff); stmt("DELETE FROM inbox WHERE NOT EXISTS (SELECT 1 FROM envelopes e WHERE e.space=inbox.space AND e.id=inbox.id)").run(); stmt("DELETE FROM uplink WHERE state IN ('done','failed') AND created<?").run(cutoff); }); };
  prune(); setInterval(prune, 3_600_000).unref();

  server.on("connection", socket => {
    const session = { socket, authed: false, member: null, space: null }; sessions.add(session); let buffer = "";
    const authTimer = setTimeout(() => { if (!session.authed) socket.destroy(); }, 2000);
    socket.on("data", chunk => { buffer += chunk; if (buffer.length > MAX_LINE) return socket.destroy(); for (;;) { const at = buffer.indexOf("\n"); if (at < 0) break; const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); let frame; try { frame = JSON.parse(line); } catch { return socket.destroy(); }
      // Every frame is a JSON object; anything else (null, a number, an array) closes this connection only.
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) return socket.destroy();
      try {
      if (!session.authed) { const supplied = createHash("sha256").update(String(frame.key || "")).digest(), expected = createHash("sha256").update(key).digest(); if (frame.type !== "auth" || !timingSafeEqual(supplied, expected)) return socket.destroy(); session.authed = true; clearTimeout(authTimer); continue; }
      // Frames that arrive while attach is still resolving the identity (a client flushes queued sends right after attach) wait for it.
      if (session.attaching && ["send", "ack", "status"].includes(frame.type)) { session.backlog.push(frame); continue; }
      if (frame.type === "attach" && !session.member && !session.attaching) { session.attaching = true; session.backlog = []; void attach(session, frame).catch(error => fail(error, frame)).finally(() => { session.attaching = false; const backlog = session.backlog; session.backlog = []; for (const item of backlog) try { dispatch(session, item); } catch (error) { fail(error, item); } }); } else dispatch(session, frame);
      } catch (error) { return fail(error, frame); }
    } });
    const fail = (error, frame) => { log("bad-frame", { type: typeof frame?.type === "string" ? frame.type.slice(0, 40) : null, error: error?.message }); socket.destroy(); };
    const dispatch = (session, frame) => {
      if (frame.type === "send" && session.member) localStore(session, frame); else if (frame.type === "ack" && session.member) ack(session, frame.ids); else if (frame.type === "status" && session.member) { session.member.status = String(frame.status || "").slice(0, 120); write(() => stmt("UPDATE members SET status=? WHERE space=? AND token_hash=?").run(session.member.status, session.space, session.member.token_hash)); broadcastPresence(getSpace(session.space)); updateUplinkStatus(getSpace(session.space)); } else if (frame.type === "ping") send(socket, { type: "pong" }); else if (frame.type === "req") void request(session, frame).catch(error => fail(error, frame)); else if (frame.type === "status-hub") send(socket, { type: "hub-status", ...hubStatus() }); else if (frame.type === "add-member" && localRoom(String(frame.space))) { if (typeof frame.token !== "string" || !frame.token || typeof frame.name !== "string" || !frame.name) return socket.destroy(); write(() => { stmt("INSERT INTO members(space,token_hash,token,name,kind,verified,last_attach) VALUES(?,?,NULL,?,?,1,?) ON CONFLICT(space,token_hash) DO UPDATE SET name=excluded.name,kind=excluded.kind").run(frame.space, hash(frame.token), frame.name, frame.kind === "human" ? "human" : "agent", Date.now()); if (frame.lead === true) stmt("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`lead:${frame.space}`, frame.name); }, () => send(socket, { type: "ok" })); } else if (frame.type === "shutdown") { send(socket, { type: "ok" }); setTimeout(close, 20); }
    };
    socket.on("close", () => { clearTimeout(authTimer); sessions.delete(session); if (session.space) { const state = getSpace(session.space); state.sessions.delete(session); broadcastPresence(state); updateUplinkStatus(state); }
      // An agent whose last connection ends and stays gone for the grace period (CHUTE_CLAIM_GRACE_SEC, default 30) drops its claims.
      const { space, member } = session;
      if (member?.kind === "agent" && localRoom(space)) setTimeout(() => { if (!closing && ![...getSpace(space).sessions].some(s => s.member?.name === member.name)) closeClaims(space, member.name, "released"); }, Number(process.env.CHUTE_CLAIM_GRACE_SEC ?? 30) * 1000).unref();
      // A lead waiting on an agent that exited with its message unread waited minutes in the bench: tell the sender now.
      if (member?.kind === "agent" && localRoom(space)) setTimeout(() => { if (!closing && ![...getSpace(space).sessions].some(s => s.member?.name === member.name)) leftUnread(space, member.name); }, Number(process.env.CHUTE_LEAVE_NOTICE_SEC ?? 3) * 1000).unref();
    }); socket.on("error", () => {});
  });
  let closing = false; const close = () => { if (closing) return; closing = true; flush(); for (const s of sessions) s.socket.destroy(); for (const state of spaces.values()) { clearTimeout(state.reconnect); clearTimeout(state.drainTimer); clearTimeout(state.statusTimer); state.ws?.close(); } server.close(() => { flush(); try { db.close(); } catch {} try { rmSync(pidFile); } catch {} if (process.platform !== "win32") try { rmSync(socketPath); } catch {} process.exit(0); }); };
  process.once("SIGINT", close); process.once("SIGTERM", close);
  const idleSec = Number(options.idleExitSec ?? 600); let idleSince = Date.now();
  const idle = setInterval(() => { const queued = stmt("SELECT count(*) n FROM uplink WHERE state IN ('queued','inflight')").get().n; if (sessions.size || queued) idleSince = Date.now(); else if (idleSec > 0 && Date.now() - idleSince >= idleSec * 1000) { clearInterval(idle); close(); } }, 1000); idle.unref();
  await new Promise(resolve => server.once("close", resolve));
}
