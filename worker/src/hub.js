import { claudeInstallLink } from "./install.js";
import { SOURCE, limitValue, mayMakeRooms } from "./limits.js";
import { handleFrom, joinCode, randomToken, sha256hex, signAccess, timingSafeEqual, userCode, verifyAccess } from "./tokens.js";

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const HANDLE = /^[a-z0-9][a-z0-9-]*$/;
const DEVICE_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const DAY = 86_400_000;
// Names the room itself uses; a person signing in with one gets chute-2 and so on.
const RESERVED = new Set(["chute", "share", "system", "demo"]);
const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers });
const redirect = (location, headers = {}) => new Response(null, { status: 303, headers: { ...headers, location } });

const safeNext = value => {
  const next = String(value || "/");
  return next.startsWith("/") && !next.startsWith("//") ? next : "/";
};

const bearer = request => {
  const value = request.headers.get("authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
};

const cookieValue = (request, name) => {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
};

async function requestBody(request) {
  const type = request.headers.get("content-type") || "";
  try {
    if (type.includes("application/json")) return await request.json();
    const form = await request.formData();
    return Object.fromEntries(form);
  } catch { return null; }
}

const id16 = () => {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
};

const oneLine = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max).trim();
const firstName = user => oneLine(user?.name || user?.handle || "Someone", 40).split(" ")[0];
// Which room the next consent page is about: a remote MCP client asks for /mcp, not for one room.
const roomHint = project => `chute_room=${encodeURIComponent(project)}; Path=/authorize; Max-Age=900; HttpOnly; Secure; SameSite=Lax`;

const base64url = bytes => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

async function pkceChallenge(verifier) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, handle TEXT UNIQUE, email TEXT, name TEXT, created INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS identities(provider TEXT, sub TEXT, user_id TEXT, PRIMARY KEY(provider,sub))");
    sql.exec("CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id TEXT, created INTEGER, expires INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS projects(name TEXT PRIMARY KEY, created INTEGER, created_by TEXT, test_signin INTEGER DEFAULT 0, bridge TEXT, share_hash TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS memberships(project TEXT, user_id TEXT, role TEXT, joined INTEGER, PRIMARY KEY(project,user_id))");
    sql.exec("CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY, project TEXT, role TEXT, created_by TEXT, created INTEGER, expires INTEGER, max_uses INTEGER, uses INTEGER, revoked INTEGER, label TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS magic(hash TEXT PRIMARY KEY, email TEXT, next TEXT, expires INTEGER, used INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS oauth_states(state TEXT PRIMARY KEY, provider TEXT, verifier TEXT, next TEXT, expires INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS device(device_hash TEXT PRIMARY KEY, user_code TEXT UNIQUE, project TEXT, invite_hash TEXT, as_name TEXT, client TEXT, expires INTEGER, status TEXT, user_id TEXT, agent TEXT, last_poll INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS refresh(hash TEXT PRIMARY KEY, user_id TEXT, project TEXT, agent TEXT, client TEXT, created INTEGER, last_used INTEGER, revoked INTEGER, ci INTEGER DEFAULT 0)");
    sql.exec("CREATE TABLE IF NOT EXISTS email_sends(email TEXT, ts INTEGER)");
    sql.exec("CREATE INDEX IF NOT EXISTS email_sends_email_ts ON email_sends(email,ts)");
    sql.exec("CREATE TABLE IF NOT EXISTS join_misses(ip TEXT, ts INTEGER)");
    const add = (table, column, type) => { if (!sql.exec(`PRAGMA table_info(${table})`).toArray().some(row => row.name === column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); };
    add("projects", "title", "TEXT"); add("projects", "checked", "INTEGER"); add("users", "blocked", "INTEGER");
    // Join links: who it is for, who took it, and whether their agent has connected (then the link is dead).
    add("invites", "guest", "TEXT"); add("invites", "taken_by", "TEXT"); add("invites", "connected", "INTEGER");
  }

  async fetch(request) {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    if (path.startsWith("/_")) return this.internal(request, url);
    if (path === "/api/auth/config" && method === "GET") return json({ ...this.authConfig(), rooms: this.env.ROOM_MAKERS ? "listed" : "open" });
    if (path === "/auth/email" && method === "POST") return this.startEmail(request, url.origin);
    if (path === "/auth/email/verify" && method === "POST") return this.finishEmail(request);
    if (path === "/auth/google/start" && method === "GET") return this.oauthStart("google", url);
    if (path === "/auth/google/callback" && method === "GET") return this.oauthCallback("google", url);
    if (path === "/auth/github/start" && method === "GET") return this.oauthStart("github", url);
    if (path === "/auth/github/callback" && method === "GET") return this.oauthCallback("github", url);
    if (path === "/auth/test" && method === "POST") return this.testSignin(request);
    if (path === "/auth/logout" && method === "POST") return this.logout(request);
    if (path === "/api/me" && method === "GET") return this.me(request);
    if (path === "/api/projects" && method === "POST") return this.createProject(request);
    if (path === "/device/code" && method === "POST") return this.deviceCode(request, url.origin);
    if (path === "/device/token" && method === "POST") return this.deviceToken(request, url.origin);
    if (path === "/device/refresh" && method === "POST") return this.deviceRefresh(request);
    if (path === "/device/approve" && method === "POST") return this.deviceDecision(request, true);
    if (path === "/device/deny" && method === "POST") return this.deviceDecision(request, false);
    const inviteAccept = path.match(/^\/i\/([^/]+)\/accept$/);
    if (inviteAccept && method === "POST") return this.acceptInvite(request, inviteAccept[1]);
    const join = path.match(/^\/join\/([^/]+)\/(connect|status)$/);
    if (join && join[2] === "connect" && method === "POST") return this.joinConnect(request, join[1], url.origin);
    if (join && join[2] === "status" && method === "GET") { const data = await this.joinData(request, join[1]); return json({ state: data.state }, data.state === "slow" ? 429 : 200); }
    if (path === "/api/links" && method === "POST") return this.createLink(request, url.origin);
    const connect = path.match(/^\/p\/([^/]+)\/connect$/);
    if (connect && method === "POST") return this.memberConnect(request, connect[1], url.origin);
    const adminLink = path.match(/^\/admin\/projects\/([^/]+)\/links$/);
    if (adminLink && method === "POST") return this.adminCreateLink(request, adminLink[1], url.origin);
    const members = path.match(/^\/api\/projects\/([^/]+)\/members$/);
    if (members && method === "GET") return this.projectMembers(request, members[1]);
    const invite = path.match(/^\/api\/projects\/([^/]+)\/invites$/);
    if (invite && method === "POST") return this.createInvite(request, invite[1]);
    const remove = path.match(/^\/api\/projects\/([^/]+)\/members\/([^/]+)$/);
    if (remove && method === "DELETE") return this.removeMember(request, remove[1], remove[2]);
    const own = path.match(/^\/api\/projects\/([^/]+)$/);
    if (own && method === "DELETE") return this.ownerDelete(request, own[1]);
    const leave = path.match(/^\/api\/projects\/([^/]+)\/leave$/);
    if (leave && method === "POST") return this.leaveProject(request, leave[1]);
    const share = path.match(/^\/api\/projects\/([^/]+)\/share$/);
    if (share && method === "POST") return this.shareProject(request, share[1], url.origin);
    const ci = path.match(/^\/api\/projects\/([^/]+)\/ci-token$/);
    if (ci && method === "POST") return this.ciToken(request, ci[1]);
    if (path === "/admin/projects" && method === "POST") return this.adminProject(request);
    if (path === "/admin/projects" && method === "GET") return this.adminList(request);
    const block = path.match(/^\/admin\/people\/([^/]+)\/block$/);
    if (block && ["POST", "DELETE"].includes(method)) return this.adminBlock(request, block[1], method === "POST");
    const adminInvite = path.match(/^\/admin\/projects\/([^/]+)\/invites$/);
    if (adminInvite && method === "POST") return this.adminInvite(request, adminInvite[1], url.origin);
    const adminLog = path.match(/^\/admin\/projects\/([^/]+)\/log$/);
    if (adminLog && method === "GET") { if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401); return this.space(adminLog[1], "/internal/log", { method: "GET" }); }
    const adminGet = path.match(/^\/admin\/projects\/([^/]+)$/);
    if (adminGet && method === "GET") return this.adminGet(request, adminGet[1]);
    if (adminGet && method === "DELETE") return this.adminAuth(request) ? this.deleteResponse(adminGet[1]) : json({ error: "unauthorized" }, 401);
    return new Response("Not found", { status: 404 });
  }

  authConfig() {
    return { email: this.env.EMAIL_PROVIDER === "cloudflare" && !!this.env.AUTH_EMAIL_FROM && !!this.env.EMAIL, google: !!this.env.GOOGLE_CLIENT_ID && !!this.env.GOOGLE_CLIENT_SECRET, github: !!this.env.GITHUB_CLIENT_ID && !!this.env.GITHUB_CLIENT_SECRET };
  }

  user(id) {
    return this.ctx.storage.sql.exec("SELECT id,handle,email,name,created FROM users WHERE id=?", id).toArray()[0] || null;
  }

  blocked(id) { return !!this.ctx.storage.sql.exec("SELECT 1 FROM users WHERE id=? AND blocked=1", id).toArray()[0]; }
  count(query, ...values) { return this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${query}`, ...values).toArray()[0].n; }

  membership(project, userId) {
    return this.ctx.storage.sql.exec("SELECT project,user_id,role,joined FROM memberships WHERE project=? AND user_id=?", project, userId).toArray()[0] || null;
  }

  async auth(request, project = null, allowCi = false) {
    const token = bearer(request);
    let user = null, agent = null, type = null;
    if (token.startsWith("pat_")) {
      const claims = await verifyAccess(this.env.SESSION_SECRET, token);
      if (claims && (!project || claims.p === project)) { user = this.user(claims.u); agent = claims.a; type = "access"; }
    } else if (allowCi && token.startsWith("pct_")) {
      const row = this.ctx.storage.sql.exec("SELECT r.user_id,r.project,r.agent,u.handle,u.email,u.name,u.created FROM refresh r JOIN users u ON u.id=r.user_id WHERE r.hash=? AND r.ci=1 AND r.revoked=0", await sha256hex(token)).toArray()[0];
      if (row && (!project || row.project === project)) { user = { id: row.user_id, handle: row.handle, email: row.email, name: row.name, created: row.created }; agent = row.agent; type = "ci"; }
    } else {
      const sid = cookieValue(request, "pipe_sid");
      if (sid) {
        const row = this.ctx.storage.sql.exec("SELECT s.user_id,u.handle,u.email,u.name,u.created FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?", await sha256hex(sid), Date.now()).toArray()[0];
        if (row) { user = { id: row.user_id, handle: row.handle, email: row.email, name: row.name, created: row.created }; type = "session"; }
      }
    }
    if (!user || this.blocked(user.id)) return null;
    const member = project ? this.membership(project, user.id) : null;
    if (project && !member) return null;
    return { user, member, agent, type };
  }

  async uniqueHandle(source) {
    let base = handleFrom(source) || "user";
    if (!HANDLE.test(base)) base = "user";
    for (let number = 1; ; number++) {
      const suffix = number === 1 ? "" : `-${number}`;
      const candidate = `${base.slice(0, 20 - suffix.length).replace(/-+$/g, "")}${suffix}`;
      if (!RESERVED.has(candidate) && !this.ctx.storage.sql.exec("SELECT 1 FROM users WHERE handle=?", candidate).toArray()[0]) return candidate;
    }
  }

  async identify(provider, sub, { email = null, name = null, suggested = null } = {}) {
    const sql = this.ctx.storage.sql;
    const identity = sql.exec("SELECT user_id FROM identities WHERE provider=? AND sub=?", provider, String(sub)).toArray()[0];
    if (identity) return this.user(identity.user_id);
    let user = email ? sql.exec("SELECT id,handle,email,name,created FROM users WHERE lower(email)=lower(?)", email).toArray()[0] : null;
    if (!user) {
      const id = `u_${id16()}`, handle = await this.uniqueHandle(suggested || email || name || "user"), created = Date.now();
      sql.exec("INSERT INTO users(id,handle,email,name,created) VALUES(?,?,?,?,?)", id, handle, email, name || handle, created);
      user = { id, handle, email, name: name || handle, created };
    } else if (email && !user.email) {
      sql.exec("UPDATE users SET email=? WHERE id=?", email, user.id);
      user.email = email;
    }
    sql.exec("INSERT INTO identities(provider,sub,user_id) VALUES(?,?,?)", provider, String(sub), user.id);
    return user;
  }

  async sessionResponse(user, next) {
    const token = randomToken("ps_");
    this.ctx.storage.sql.exec("INSERT INTO sessions(hash,user_id,created,expires) VALUES(?,?,?,?)", await sha256hex(token), user.id, Date.now(), Date.now() + 30 * DAY);
    return redirect(safeNext(next), { "set-cookie": `pipe_sid=${token}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax` });
  }

  async startEmail(request, host) {
    if (!this.authConfig().email) return json({ ok: false, error: "email sign-in is unavailable" }, 503);
    const body = await requestBody(request), email = String(body?.email || "").trim().toLowerCase(), next = safeNext(body?.next);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "invalid email" }, 400);
    const now = Date.now(), sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM email_sends WHERE ts<?", now - 3_600_000);
    if (sql.exec("SELECT count(*) AS n FROM email_sends WHERE email=? AND ts>?", email, now - 3_600_000).toArray()[0].n >= 5) return json({ ok: false, error: "too many sign-in emails" }, 429);
    const token = randomToken("pm_");
    sql.exec("INSERT INTO magic(hash,email,next,expires,used) VALUES(?,?,?,?,0)", await sha256hex(token), email, next, now + 900_000);
    sql.exec("INSERT INTO email_sends(email,ts) VALUES(?,?)", email, now);
    const link = `${host}/auth/email/verify?token=${encodeURIComponent(token)}`;
    try {
      await this.env.EMAIL.send({ from: this.env.AUTH_EMAIL_FROM, to: email, subject: "Sign in to Chute", text: `Open this link to continue signing in: ${link}`, html: `<p>Open this link to continue signing in:</p><p><a href="${link}">Continue to Chute</a></p>` });
    } catch { return json({ ok: false, error: "could not send sign-in email" }, 502); }
    return json({ ok: true });
  }

  async finishEmail(request) {
    const body = await requestBody(request), token = String(body?.token || ""), sql = this.ctx.storage.sql;
    const row = sql.exec("SELECT hash,email,next,expires,used FROM magic WHERE hash=?", await sha256hex(token)).toArray()[0];
    if (!row || row.used || row.expires <= Date.now()) return json({ error: "invalid or expired sign-in link" }, 400);
    sql.exec("UPDATE magic SET used=1 WHERE hash=?", row.hash);
    const user = await this.identify("email", row.email, { email: row.email, name: row.email.split("@")[0], suggested: row.email });
    return this.sessionResponse(user, row.next);
  }

  async oauthStart(provider, url) {
    if (!this.authConfig()[provider]) return json({ error: `${provider} sign-in is unavailable` }, 404);
    const state = randomToken("os_"), verifier = randomToken("ov_"), next = safeNext(url.searchParams.get("next"));
    this.ctx.storage.sql.exec("DELETE FROM oauth_states WHERE expires<?", Date.now());
    this.ctx.storage.sql.exec("INSERT INTO oauth_states(state,provider,verifier,next,expires) VALUES(?,?,?,?,?)", state, provider, verifier, next, Date.now() + 600_000);
    const callback = `${url.origin}/auth/${provider}/callback`;
    let target;
    if (provider === "google") {
      const params = new URLSearchParams({ client_id: this.env.GOOGLE_CLIENT_ID, redirect_uri: callback, response_type: "code", scope: "openid email profile", state, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256" });
      target = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
    } else {
      const params = new URLSearchParams({ client_id: this.env.GITHUB_CLIENT_ID, redirect_uri: callback, scope: "read:user user:email", state });
      target = `https://github.com/login/oauth/authorize?${params}`;
    }
    return Response.redirect(target, 302);
  }

  async oauthCallback(provider, url) {
    const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "", sql = this.ctx.storage.sql;
    const saved = sql.exec("SELECT state,verifier,next,expires FROM oauth_states WHERE state=? AND provider=?", state, provider).toArray()[0];
    if (!saved || saved.expires <= Date.now() || !code) return json({ error: "invalid OAuth state" }, 400);
    sql.exec("DELETE FROM oauth_states WHERE state=?", state);
    const callback = `${url.origin}/auth/${provider}/callback`;
    try {
      let profile;
      if (provider === "google") {
        const tokenResponse = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: this.env.GOOGLE_CLIENT_ID, client_secret: this.env.GOOGLE_CLIENT_SECRET, redirect_uri: callback, grant_type: "authorization_code", code_verifier: saved.verifier }) });
        if (!tokenResponse.ok) throw new Error("token exchange failed");
        const tokens = await tokenResponse.json();
        const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${tokens.access_token}` } });
        profile = await response.json();
        if (!response.ok || !profile.email_verified) throw new Error("verified email required");
        profile = { sub: profile.sub, email: profile.email, name: profile.name, suggested: profile.given_name || profile.email };
      } else {
        const tokenResponse = await fetch("https://github.com/login/oauth/access_token", { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "chute" }, body: new URLSearchParams({ client_id: this.env.GITHUB_CLIENT_ID, client_secret: this.env.GITHUB_CLIENT_SECRET, code, redirect_uri: callback }) });
        if (!tokenResponse.ok) throw new Error("token exchange failed");
        const tokens = await tokenResponse.json(), headers = { authorization: `Bearer ${tokens.access_token}`, accept: "application/vnd.github+json", "user-agent": "chute" };
        const [userResponse, emailsResponse] = await Promise.all([fetch("https://api.github.com/user", { headers }), fetch("https://api.github.com/user/emails", { headers })]);
        const githubUser = await userResponse.json(), emails = await emailsResponse.json();
        const email = Array.isArray(emails) ? emails.find(item => item.primary && item.verified)?.email : null;
        if (!userResponse.ok || !emailsResponse.ok || !email) throw new Error("verified email required");
        profile = { sub: githubUser.id, email, name: githubUser.name || githubUser.login, suggested: githubUser.login };
      }
      const user = await this.identify(provider, profile.sub, profile);
      return this.sessionResponse(user, saved.next);
    } catch { return json({ error: `${provider} sign-in failed` }, 400); }
  }

  async testSignin(request) {
    const body = await requestBody(request), project = String(body?.project || ""), name = String(body?.name || "").trim().toLowerCase();
    const row = this.ctx.storage.sql.exec("SELECT test_signin FROM projects WHERE name=?", project).toArray()[0];
    if (!row?.test_signin || !this.env.TEST_SIGNIN_SECRET || !timingSafeEqual(body?.secret || "", this.env.TEST_SIGNIN_SECRET) || !HANDLE.test(handleFrom(name))) return json({ error: "forbidden" }, 403);
    const clean = handleFrom(name), user = await this.identify("test", `${project}:${clean}`, { name: clean, suggested: clean });
    return this.sessionResponse(user, body?.next);
  }

  async logout(request) {
    const sid = cookieValue(request, "pipe_sid");
    if (sid) this.ctx.storage.sql.exec("DELETE FROM sessions WHERE hash=?", await sha256hex(sid));
    return redirect("/", { "set-cookie": "pipe_sid=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
  }

  async me(request) {
    const auth = await this.auth(request);
    if (!auth) return json({ error: "unauthorized" }, 401);
    return json(this.meData(auth.user));
  }

  meData(user) {
    const projects = this.ctx.storage.sql.exec("SELECT p.name,m.role FROM memberships m JOIN projects p ON p.name=m.project WHERE m.user_id=? ORDER BY p.name", user.id).toArray();
    return { user: { id: user.id, handle: user.handle, email: user.email, name: user.name }, projects };
  }

  homeData(user) {
    const data = this.meData(user), row = name => this.ctx.storage.sql.exec("SELECT p.title,u.id,u.name,u.handle FROM projects p LEFT JOIN users u ON u.id=p.created_by WHERE p.name=?", name).toArray()[0];
    return { ...data, projects: data.projects.map(project => { const item = row(project.name); return { ...project, title: item.title, owner: item.id && item.id !== user.id ? firstName(item) : null }; }) };
  }

  // Your rooms with when each was last used. It asks at most 20 rooms, so a page never wakes hundreds.
  async roomsData(user) {
    const data = this.homeData(user), days = limitValue(this.env, "IDLE_ROOM_DAYS"), sql = this.ctx.storage.sql;
    const projects = await Promise.all(data.projects.map(async (project, at) => {
      const row = sql.exec("SELECT created,created_by FROM projects WHERE name=?", project.name).toArray()[0], mine = row.created_by === user.id;
      if (at >= 20) return { ...project, mine };
      try {
        const { last, online } = await (await this.space(project.name, "/internal/active", { method: "GET" })).json(), used = Math.max(last || 0, row.created);
        return { ...project, mine, last: online ? Date.now() : used, closes: days && row.created_by && !online ? used + days * DAY : null };
      } catch { return { ...project, mine }; }
    }));
    return { ...data, projects, refused: this.roomRefused(user)?.why || null };
  }

  async createProject(request) {
    const auth = await this.auth(request);
    if (!auth) return json({ error: "unauthorized" }, 401);
    // A title is a person's words ("Checkout rewrite") and always gets a free name; a name is taken as it is.
    const body = await requestBody(request), title = oneLine(body?.title, 60), name = String(body?.name || "");
    if (!title && !NAME.test(name)) return json({ error: "invalid project name" }, 400);
    const refused = this.roomRefused(auth.user);
    if (refused) return json({ error: refused.error }, 403);
    const made = title ? await this.makeNamed(handleFrom(title.replaceAll("@", " ")) || "room", auth.user, title) : await this.makeProject(name, auth.user);
    if (!made) return json({ error: "project exists" }, 409);
    if ((request.headers.get("accept") || "").includes("text/html") || !(request.headers.get("content-type") || "").includes("application/json")) return redirect(`/p/${encodeURIComponent(made)}`);
    return json({ name: made, role: "owner" }, 201);
  }

  // Why this person can't make another room, or null. Nothing waits between this check and the insert in makeProject.
  roomRefused(user) {
    if (this.isGuest(user.id)) return { why: "guest", error: "sign in with an account to make a room" };
    if (!mayMakeRooms(this.env, user)) return { why: "closed", error: `this Chute does not take new rooms; run your own: ${SOURCE}` };
    const mine = limitValue(this.env, "ROOMS_PER_PERSON"), all = limitValue(this.env, "ROOMS_TOTAL"), daily = limitValue(this.env, "NEW_ROOMS_PER_DAY");
    if (mine && this.count("projects WHERE created_by=?", user.id) >= mine) return { why: "mine", error: `you have ${mine} rooms, which is the limit here; delete one to make another` };
    if ((all && this.count("projects") >= all) || (daily && this.count("projects WHERE created>?", Date.now() - DAY) >= daily)) return { why: "full", error: `all rooms are taken right now; try again tomorrow or run your own: ${SOURCE}` };
    return null;
  }

  // Tries base, base-2, base-3 until one is free.
  async makeNamed(base, user, title) {
    base = base.slice(0, 30).replace(/-+$/, "");
    for (let number = 1; ; number++) { const made = await this.makeProject(number === 1 ? base : `${base}-${number}`, user, title); if (made) return made; }
  }

  // Returns the room's name, or null when it is taken. PRIVATE_ROOM_NAMES adds a random end, so a name never tells a
  // stranger that somebody else's room exists.
  async makeProject(name, user, title = null) {
    const sql = this.ctx.storage.sql, now = Date.now();
    if (this.env.PRIVATE_ROOM_NAMES === "1") { title ||= name; name = `${name.slice(0, 33).replace(/[-._]+$/, "")}-${joinCode().slice(0, 6)}`; }
    if (sql.exec("SELECT 1 FROM projects WHERE name=?", name).toArray()[0]) return null;
    sql.exec("INSERT INTO projects(name,created,created_by,test_signin,bridge,share_hash,title) VALUES(?,?,?,0,NULL,NULL,?)", name, now, user.id, title);
    sql.exec("INSERT INTO memberships(project,user_id,role,joined) VALUES(?,?,?,?)", name, user.id, "owner", now);
    await this.syncMember(name, user.id, user.handle, "owner");
    await this.space(name, "/internal/config", { method: "POST", body: JSON.stringify({ project: name }) });
    if (limitValue(this.env, "IDLE_ROOM_DAYS") && !await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(now + DAY);
    return name;
  }

  // ---- Deleting rooms. ----

  // Takes the room out of the hub first, so nobody can enter while the room itself is wiped.
  async deleteProject(project) {
    const sql = this.ctx.storage.sql, people = sql.exec("SELECT user_id FROM memberships WHERE project=?", project).toArray().map(row => row.user_id);
    for (const table of ["memberships", "invites", "refresh", "device"]) sql.exec(`DELETE FROM ${table} WHERE project=?`, project);
    sql.exec("DELETE FROM projects WHERE name=?", project);
    await this.space(project, "/internal/destroy", { method: "POST", body: "{}" });
    return people;
  }

  async deleteResponse(project) {
    if (!this.ctx.storage.sql.exec("SELECT 1 FROM projects WHERE name=?", project).toArray()[0]) return json({ error: "not found" }, 404);
    return json({ ok: true, project, revoked_user_ids: await this.deleteProject(project) });
  }

  async ownerDelete(request, project) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    return auth.member.role === "owner" ? this.deleteResponse(project) : json({ error: "forbidden" }, 403);
  }

  // Once a day every room drops the messages that are past their time, and rooms with no message and nobody connected for IDLE_ROOM_DAYS are deleted. Rooms an admin made
  // (no creator) are left alone.
  async alarm() {
    const days = limitValue(this.env, "IDLE_ROOM_DAYS"), sql = this.ctx.storage.sql, now = Date.now();
    if (!days) return;
    const due = "projects WHERE created_by IS NOT NULL AND COALESCE(checked,0)<?", values = [now - DAY / 2];
    for (const { name, created } of sql.exec(`SELECT name,created FROM ${due} ORDER BY COALESCE(checked,0) LIMIT 200`, ...values).toArray()) {
      sql.exec("UPDATE projects SET checked=? WHERE name=?", now, name);
      try {
        const response = await this.space(name, "/internal/active", { method: "GET" }), { last, online } = await response.json();
        if (response.ok && !online && Math.max(last, created) < now - days * DAY) await this.deleteProject(name);
      } catch {}
    }
    await this.ctx.storage.setAlarm(now + (this.count(due, ...values) ? 3_600_000 : DAY));
  }

  adminList(request) {
    if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401);
    return json({ projects: this.ctx.storage.sql.exec("SELECT p.name,p.title,p.created,u.handle AS made_by,(SELECT COUNT(*) FROM memberships m WHERE m.project=p.name) AS people FROM projects p LEFT JOIN users u ON u.id=p.created_by ORDER BY p.created DESC LIMIT 1000").toArray() });
  }

  // A blocked person is signed out, leaves every room, and the rooms they own alone are deleted.
  async adminBlock(request, encodedHandle, block) {
    if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401);
    let handle;
    try { handle = decodeURIComponent(encodedHandle); } catch { return json({ error: "not found" }, 404); }
    const sql = this.ctx.storage.sql, user = sql.exec("SELECT id FROM users WHERE handle=?", handle).toArray()[0];
    if (!user) return json({ error: "not found" }, 404);
    sql.exec("UPDATE users SET blocked=? WHERE id=?", block ? 1 : 0, user.id);
    if (!block) return json({ ok: true, blocked: false });
    sql.exec("DELETE FROM sessions WHERE user_id=?", user.id);
    const deleted = [], left = [];
    for (const { project, role } of sql.exec("SELECT project,role FROM memberships WHERE user_id=?", user.id).toArray()) {
      if ((await this.revoke(project, user.id, role)).error) { await this.deleteProject(project); deleted.push(project); } else left.push(project);
    }
    return json({ ok: true, blocked: true, deleted, left });
  }

  // ---- Join links: one short link lets one person in without an account. ----

  full(project) { const most = limitValue(this.env, "PEOPLE_PER_ROOM"); return !!most && this.count("memberships WHERE project=?", project) >= most; }
  isGuest(userId) { return !!this.ctx.storage.sql.exec("SELECT 1 FROM identities WHERE provider='guest' AND user_id=?", userId).toArray()[0]; }
  host(origin) { return String(this.env.PUBLIC_URL || origin).replace(/\/+$/, ""); }

  async makeLink(project, creatorId, body, origin) {
    const guest = oneLine(body?.name, 40), about = oneLine(body?.about, 60), ttl = Number(body?.ttl_hours ?? 72), sql = this.ctx.storage.sql;
    if (!guest) return json({ error: "say who the link is for" }, 400);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 720) return json({ error: "invalid ttl_hours" }, 400);
    const most = limitValue(this.env, "PEOPLE_PER_ROOM");
    if (most && this.count("memberships WHERE project=?", project) + this.count("invites WHERE project=? AND guest IS NOT NULL AND taken_by IS NULL AND revoked=0 AND expires>?", project, Date.now()) >= most) return json({ error: `a room here holds ${most} people, counting links that are still open` }, 403);
    if (about) sql.exec("UPDATE projects SET title=? WHERE name=?", about, project);
    const code = joinCode(), expires = Date.now() + ttl * 3_600_000;
    sql.exec("INSERT INTO invites(hash,project,role,created_by,created,expires,max_uses,uses,revoked,label,guest) VALUES(?,?,'member',?,?,?,1,0,0,?,?)", await sha256hex(code), project, creatorId, Date.now(), expires, guest, guest);
    return json({ url: `${String(this.env.SHORT_URL || this.host(origin)).replace(/\/+$/, "")}/join/${code}`, project, expires });
  }

  async createLink(request, origin) {
    const body = await requestBody(request) || {}, project = body.project ? String(body.project) : null, auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    if (this.isGuest(auth.user.id)) return json({ error: "sign in with an account to make a room" }, 403);
    if (project) return auth.member.role === "owner" ? this.makeLink(project, auth.user.id, body, origin) : json({ error: "forbidden" }, 403);
    if (!oneLine(body.name, 40)) return json({ error: "say who the link is for" }, 400);
    const about = oneLine(body.about, 60), base = (handleFrom(about.replaceAll("@", " ")) || `with-${handleFrom(body.name) || "guest"}`);
    const refused = this.roomRefused(auth.user);
    if (refused) return json({ error: refused.error }, 403);
    return this.makeLink(await this.makeNamed(base, auth.user, about || null), auth.user.id, body, origin);
  }

  async adminCreateLink(request, project, origin) {
    if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401);
    const body = await requestBody(request) || {};
    const owner = this.ctx.storage.sql.exec("SELECT m.user_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.project=? AND m.role='owner' AND u.handle=?", project, String(body.from || "")).toArray()[0];
    return owner ? this.makeLink(project, owner.user_id, body, origin) : json({ error: "from must be an owner of this project" }, 400);
  }

  // open: the link still works here. connected: this browser's person is in. host: a member of the room opened it.
  async joinData(request, code) {
    const ip = request.headers.get("cf-connecting-ip") || "", sql = this.ctx.storage.sql, now = Date.now(), auth = await this.auth(request), hash = await sha256hex(code.toLowerCase());
    sql.exec("DELETE FROM join_misses WHERE ts<?", now - 600_000);
    if (ip && sql.exec("SELECT count(*) AS n FROM join_misses WHERE ip=?", ip).toArray()[0].n >= 20) return { state: "slow" };
    const row = sql.exec("SELECT i.*,p.title FROM invites i JOIN projects p ON p.name=i.project WHERE i.hash=? AND i.guest IS NOT NULL", hash).toArray()[0];
    if (!row) { if (ip) sql.exec("INSERT INTO join_misses(ip,ts) VALUES(?,?)", ip, now); return { state: "gone" }; }
    const member = auth ? this.membership(row.project, auth.user.id) : null, mine = !!member && row.taken_by === auth.user.id;
    const data = { hash, row, auth, project: row.project, about: row.title || row.project, guest: row.guest, from: firstName(this.user(row.created_by)) };
    if (row.revoked) return { state: "gone" };
    if (member && !mine) return { ...data, state: "host" };
    if (row.connected) return mine ? { ...data, state: "connected" } : { state: "gone" };
    if (row.expires <= now) return { state: "gone" };
    if (row.taken_by && !mine && !this.canReenter(row, auth)) return { state: "gone" };
    if (!row.taken_by && this.full(row.project)) return { state: "gone" };
    return { ...data, state: "open" };
  }

  // Claude may open the consent page in another browser, so until an agent connects the same link lets its guest back in.
  // Only a guest that this link made and that is in no other room: a link never opens someone's real account.
  canReenter(row, auth) {
    const sql = this.ctx.storage.sql;
    return (!auth || this.isGuest(auth.user.id)) && !!sql.exec("SELECT 1 FROM identities WHERE provider='guest' AND sub=? AND user_id=?", row.hash, row.taken_by).toArray()[0]
      && sql.exec("SELECT count(*) AS n FROM memberships WHERE user_id=?", row.taken_by).toArray()[0].n === 1;
  }

  async joinConnect(request, code, origin) {
    // Without a cookie the worker's own origin check does not apply, and this signs the browser in.
    if (request.headers.get("origin") !== origin) return json({ error: "forbidden" }, 403);
    const body = await requestBody(request) || {}, data = await this.joinData(request, code), sql = this.ctx.storage.sql;
    if (data.state === "gone" || data.state === "slow") return redirect(`/join/${encodeURIComponent(code)}`);
    if (data.state === "host") return redirect(`/p/${encodeURIComponent(data.project)}/connect`);
    const headers = new Headers({ location: body.other ? `/p/${encodeURIComponent(data.project)}/connect` : claudeInstallLink(this.host(origin), data.project, data.about) });
    headers.append("set-cookie", roomHint(data.project));
    if (data.state === "open") {
      // Read again after every wait: another request may have taken the link meanwhile.
      const read = () => sql.exec("SELECT * FROM invites WHERE hash=?", data.hash).toArray()[0];
      let row = read(), user = data.auth?.user || null, fresh = false;
      if (!user || row.taken_by !== user.id) {
        if (row.taken_by) { if (row.connected || row.revoked || !this.canReenter(row, data.auth)) return redirect(`/join/${encodeURIComponent(code)}`); user = this.user(row.taken_by); fresh = true; }
        else {
          if (!user) { user = await this.identify("guest", data.hash, { name: row.guest, suggested: handleFrom(row.guest) || "guest" }); fresh = true; row = read(); }
          if (!row || row.revoked || (row.taken_by && row.taken_by !== user.id) || this.full(row.project)) return redirect(`/join/${encodeURIComponent(code)}`);
          sql.exec("UPDATE invites SET taken_by=?,uses=1 WHERE hash=?", user.id, data.hash);
          sql.exec("INSERT OR IGNORE INTO memberships(project,user_id,role,joined) VALUES(?,?,?,?)", row.project, user.id, row.role, Date.now());
          await this.syncMember(row.project, user.id, user.handle, row.role);
        }
      }
      if (fresh) headers.append("set-cookie", (await this.sessionResponse(user, "/")).headers.get("set-cookie"));
    }
    return new Response(null, { status: 303, headers });
  }

  async memberConnect(request, project, origin) {
    const auth = await this.auth(request, project);
    if (!auth) return redirect(`/login?next=${encodeURIComponent(`/p/${project}/connect`)}`);
    const title = this.ctx.storage.sql.exec("SELECT title FROM projects WHERE name=?", project).toArray()[0]?.title;
    return redirect(claudeInstallLink(this.host(origin), project, title), { "set-cookie": roomHint(project) });
  }

  markConnected(project, userId) { this.ctx.storage.sql.exec("UPDATE invites SET connected=1 WHERE project=? AND taken_by=?", project, userId); }

  async projectMembers(request, project) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    return json({ members: await this.memberRows(project) });
  }

  async memberRows(project, seen = null) {
    const rows = this.ctx.storage.sql.exec("SELECT u.handle,u.name,m.role,m.joined,u.id AS user_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.project=? ORDER BY m.joined,u.handle", project).toArray();
    let agents = [];
    try {
      const response = await this.space(project, "/internal/members", { method: "GET" });
      if (response.ok) { const state = await response.json(); agents = state.members || []; if (seen) seen.today = state.today || 0; }
    } catch {}
    return rows.map(row => ({ handle: row.handle, name: row.name, role: row.role, joined: row.joined, agents: agents.filter(agent => agent.user_id === row.user_id && agent.kind === "agent").map(agent => agent.name), online: agents.some(agent => agent.user_id === row.user_id && agent.online) }));
  }

  async createInvite(request, project) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    if (auth.member.role !== "owner") return json({ error: "forbidden" }, 403);
    const body = await requestBody(request) || {};
    return this.inviteResponse(project, auth.user.id, body, new URL(request.url).origin);
  }

  async inviteResponse(project, createdBy, body, host) {
    const role = body.role || "member", ttl = Number(body.ttl_hours ?? 72), maxUses = Number(body.max_uses ?? 1), label = String(body.label || "").slice(0, 120);
    if (!new Set(["owner", "member"]).has(role) || !Number.isFinite(ttl) || ttl <= 0 || ttl > 8760 || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) return json({ error: "invalid invite options" }, 400);
    const code = randomToken("pi_"), expires = Date.now() + ttl * 3_600_000;
    this.ctx.storage.sql.exec("INSERT INTO invites(hash,project,role,created_by,created,expires,max_uses,uses,revoked,label) VALUES(?,?,?,?,?,?,?,?,0,?)", await sha256hex(code), project, role, createdBy, Date.now(), expires, maxUses, 0, label);
    return json({ url: `${host}/i/${code}`, expires });
  }

  async acceptInvite(request, code) {
    const auth = await this.auth(request);
    if (!auth) return redirect(`/login?next=${encodeURIComponent(new URL(request.url).pathname.replace(/\/accept$/, ""))}`);
    const result = await this.useInvite(code, auth.user);
    if (result.error) return json({ error: result.error }, result.status || 400);
    return redirect(`/p/${encodeURIComponent(result.project)}?joined=1`);
  }

  async useInvite(code, user) {
    const hash = code.startsWith("pi_") ? await sha256hex(code) : code, sql = this.ctx.storage.sql;
    const invite = sql.exec("SELECT * FROM invites WHERE hash=?", hash).toArray()[0];
    if (!invite || invite.revoked || invite.expires <= Date.now() || invite.uses >= invite.max_uses) return { error: "invite is expired, used, or invalid", status: 404 };
    const existing = this.membership(invite.project, user.id);
    if (!existing) {
      if (this.full(invite.project)) return { error: "this room is full", status: 403 };
      sql.exec("INSERT INTO memberships(project,user_id,role,joined) VALUES(?,?,?,?)", invite.project, user.id, invite.role, Date.now());
      sql.exec("UPDATE invites SET uses=uses+1 WHERE hash=?", hash);
      await this.syncMember(invite.project, user.id, user.handle, invite.role);
    }
    return { project: invite.project, role: existing?.role || invite.role };
  }

  async removeMember(request, project, encodedHandle) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    if (auth.member.role !== "owner") return json({ error: "forbidden" }, 403);
    let handle;
    try { handle = decodeURIComponent(encodedHandle); } catch { return json({ error: "not found" }, 404); }
    const target = this.ctx.storage.sql.exec("SELECT u.id,u.handle,m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.project=? AND u.handle=?", project, handle).toArray()[0];
    if (!target) return json({ error: "not found" }, 404);
    const result = await this.revoke(project, target.id, target.role);
    return result.error ? json({ error: result.error }, 409) : json({ ok: true, revoked_user_id: target.id, project });
  }

  async leaveProject(request, project) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    const result = await this.revoke(project, auth.user.id, auth.member.role);
    return result.error ? json({ error: result.error }, 409) : json({ ok: true, revoked_user_id: auth.user.id, project });
  }

  async revoke(project, userId, role) {
    const sql = this.ctx.storage.sql;
    if (role === "owner" && sql.exec("SELECT count(*) AS n FROM memberships WHERE project=? AND role='owner'", project).toArray()[0].n <= 1) return { error: "the last owner cannot be removed" };
    sql.exec("DELETE FROM memberships WHERE project=? AND user_id=?", project, userId);
    sql.exec("UPDATE refresh SET revoked=1 WHERE project=? AND user_id=?", project, userId);
    sql.exec("UPDATE invites SET revoked=1 WHERE project=? AND taken_by=?", project, userId);
    try { await this.space(project, "/internal/revoke", { method: "POST", body: JSON.stringify({ user_id: userId }) }); } catch {}
    return { ok: true, user_id: userId, project };
  }

  async shareProject(request, project, host) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    if (auth.member.role !== "owner") return json({ error: "forbidden" }, 403);
    const body = await requestBody(request), enabled = body?.enabled === true || body?.enabled === "true" || body?.enabled === "on";
    if (!enabled) { this.ctx.storage.sql.exec("UPDATE projects SET share_hash=NULL WHERE name=?", project); return json({ url: null }); }
    const code = randomToken("psh_");
    this.ctx.storage.sql.exec("UPDATE projects SET share_hash=? WHERE name=?", await sha256hex(code), project);
    return json({ url: `${host}/s/${encodeURIComponent(project)}/${code}` });
  }

  agentName(handle, asName) {
    const clean = String(asName || "agent").toLowerCase();
    const agent = clean.startsWith(`${handle}-`) ? clean : `${handle}-${clean}`;
    return NAME.test(agent) ? agent : null;
  }

  async ciToken(request, project) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    const body = await requestBody(request), agent = this.agentName(auth.user.handle, body?.as || "agent");
    if (!agent) return json({ error: "invalid agent name" }, 400);
    const token = randomToken("pct_");
    this.ctx.storage.sql.exec("INSERT INTO refresh(hash,user_id,project,agent,client,created,last_used,revoked,ci) VALUES(?,?,?,?,?,?,?,0,1)", await sha256hex(token), auth.user.id, project, agent, "ci", Date.now(), Date.now());
    return json({ token, agent });
  }

  async deviceCode(request, host) {
    const body = await requestBody(request) || {}, project = body.project ? String(body.project) : null;
    if (project && (!NAME.test(project) || !this.ctx.storage.sql.exec("SELECT 1 FROM projects WHERE name=?", project).toArray()[0])) return json({ error: "unknown project" }, 400);
    let inviteHash = null;
    if (body.invite) {
      const raw = String(body.invite).split("/i/").pop().split(/[?#]/)[0];
      inviteHash = await sha256hex(raw);
      const invite = this.validInvite(inviteHash);
      if (!invite) return json({ error: "invalid invite" }, 400);
      if (project && invite.project !== project) return json({ error: "invite project mismatch" }, 400);
    }
    const asName = String(body.as || "agent").toLowerCase();
    if (!NAME.test(asName)) return json({ error: "invalid as" }, 400);
    this.ctx.storage.sql.exec("DELETE FROM device WHERE expires<?", Date.now());
    const device = randomToken("pdc_"), code = userCode(), expires = Date.now() + 600_000;
    this.ctx.storage.sql.exec("INSERT INTO device(device_hash,user_code,project,invite_hash,as_name,client,expires,status,user_id,agent,last_poll) VALUES(?,?,?,?,?,?,?,'pending',NULL,NULL,0)", await sha256hex(device), code, project, inviteHash, asName, String(body.client || "chute").slice(0, 80), expires);
    return json({ device_code: device, user_code: code, verification_uri: `${host}/device`, verification_uri_complete: `${host}/device?code=${code}`, expires_in: 600, interval: 3 });
  }

  validInvite(hash) {
    const row = this.ctx.storage.sql.exec("SELECT * FROM invites WHERE hash=?", hash).toArray()[0];
    return row && !row.revoked && row.expires > Date.now() && row.uses < row.max_uses ? row : null;
  }

  async deviceDecision(request, approve) {
    const auth = await this.auth(request);
    if (!auth) return json({ error: "unauthorized" }, 401);
    const body = await requestBody(request), code = String(body?.code || "").toUpperCase();
    const row = this.ctx.storage.sql.exec("SELECT * FROM device WHERE user_code=?", code).toArray()[0];
    if (!row || row.expires <= Date.now() || row.status !== "pending") return json({ error: "invalid or expired device code" }, 400);
    if (!approve) { this.ctx.storage.sql.exec("UPDATE device SET status='denied' WHERE user_code=?", code); return redirect(`/device?code=${code}`); }
    let project = row.project || String(body?.project || ""), member = project ? this.membership(project, auth.user.id) : null;
    if (row.invite_hash) {
      const invite = this.validInvite(row.invite_hash);
      if (!invite) return json({ error: "invite is no longer valid" }, 400);
      const accepted = await this.useInvite(row.invite_hash, auth.user);
      if (accepted.error) return json({ error: accepted.error }, 400);
      project = accepted.project;
      member = this.membership(project, auth.user.id);
    }
    if (!project || !member) return json({ error: "you are not a member of that project" }, 403);
    const agent = this.agentName(auth.user.handle, row.as_name);
    if (!agent) return json({ error: "invalid agent name" }, 400);
    this.ctx.storage.sql.exec("UPDATE device SET project=?,status='approved',user_id=?,agent=? WHERE user_code=?", project, auth.user.id, agent, code);
    this.markConnected(project, auth.user.id);
    return redirect(`/device?code=${code}`);
  }

  async deviceToken(request, host) {
    const body = await requestBody(request), token = String(body?.device_code || ""), sql = this.ctx.storage.sql;
    const row = sql.exec("SELECT * FROM device WHERE device_hash=?", await sha256hex(token)).toArray()[0], now = Date.now();
    if (!row || row.expires <= now) return json({ error: "expired_token" }, 400);
    if (row.last_poll && now - row.last_poll < 3000) { sql.exec("UPDATE device SET last_poll=? WHERE device_hash=?", now, row.device_hash); return json({ error: "slow_down" }, 400); }
    sql.exec("UPDATE device SET last_poll=? WHERE device_hash=?", now, row.device_hash);
    if (row.status === "pending") return json({ error: "authorization_pending" }, 400);
    if (row.status === "denied") return json({ error: "access_denied" }, 400);
    const user = this.user(row.user_id), refresh = randomToken("prt_");
    sql.exec("INSERT INTO refresh(hash,user_id,project,agent,client,created,last_used,revoked,ci) VALUES(?,?,?,?,?,?,?,0,0)", await sha256hex(refresh), row.user_id, row.project, row.agent, row.client, now, now);
    const access = await this.access(user, row.project, row.agent);
    sql.exec("DELETE FROM device WHERE device_hash=?", row.device_hash);
    return json({ access_token: access, refresh_token: refresh, expires_in: 3600, project: row.project, agent: row.agent, handle: user.handle, host });
  }

  async deviceRefresh(request) {
    const body = await requestBody(request), token = String(body?.refresh_token || ""), row = this.ctx.storage.sql.exec("SELECT r.*,u.handle,u.email,u.name,u.created FROM refresh r JOIN users u ON u.id=r.user_id WHERE r.hash=? AND r.revoked=0 AND r.ci=0", await sha256hex(token)).toArray()[0];
    if (!row || !this.membership(row.project, row.user_id)) return json({ error: "invalid_grant" }, 401);
    this.ctx.storage.sql.exec("UPDATE refresh SET last_used=? WHERE hash=?", Date.now(), row.hash);
    const user = { id: row.user_id, handle: row.handle, email: row.email, name: row.name, created: row.created };
    return json({ access_token: await this.access(user, row.project, row.agent), expires_in: 3600, project: row.project, agent: row.agent, handle: row.handle });
  }

  access(user, project, agent) {
    return signAccess(this.env.SESSION_SECRET, { u: user.id, h: user.handle, p: project, a: agent, exp: Math.floor(Date.now() / 1000) + 3600 });
  }

  adminAuth(request) {
    return !!this.env.ADMIN_TOKEN && timingSafeEqual(bearer(request), this.env.ADMIN_TOKEN);
  }

  async adminProject(request) {
    if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401);
    const body = await requestBody(request), name = String(body?.name || "");
    if (!NAME.test(name)) return json({ error: "invalid project" }, 400);
    this.ctx.storage.sql.exec("INSERT INTO projects(name,created,created_by,test_signin,bridge,share_hash) VALUES(?,?,NULL,?,NULL,NULL) ON CONFLICT(name) DO UPDATE SET test_signin=excluded.test_signin", name, Date.now(), body?.test_signin ? 1 : 0);
    await this.space(name, "/internal/config", { method: "POST", body: JSON.stringify({ project: name }) });
    return json({ name, test_signin: !!body?.test_signin });
  }

  async adminInvite(request, project, host) {
    if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401);
    if (!this.ctx.storage.sql.exec("SELECT 1 FROM projects WHERE name=?", project).toArray()[0]) return json({ error: "not found" }, 404);
    return this.inviteResponse(project, null, await requestBody(request) || {}, host);
  }

  async adminGet(request, project) {
    if (!this.adminAuth(request)) return json({ error: "unauthorized" }, 401);
    const row = this.ctx.storage.sql.exec("SELECT name,created,created_by,test_signin,share_hash IS NOT NULL AS share_enabled FROM projects WHERE name=?", project).toArray()[0];
    if (!row) return json({ error: "not found" }, 404);
    const members = this.ctx.storage.sql.exec("SELECT u.handle,m.role,m.joined FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.project=? ORDER BY m.joined", project).toArray();
    return json({ project: row, members });
  }

  async syncMember(project, userId, handle, role) {
    try { await this.space(project, "/internal/members/set", { method: "POST", body: JSON.stringify({ user_id: userId, handle, role }) }); } catch {}
  }

  space(project, path, init = {}) {
    const headers = new Headers(init.headers || {});
    headers.set("x-pipe-admin", "1");
    if (init.body) headers.set("content-type", "application/json");
    const target = path.startsWith("/internal/") ? path : `/space/${encodeURIComponent(project)}${path}`;
    return this.env.SPACE.get(this.env.SPACE.idFromName(`project:${project}`)).fetch(new Request(`https://space${target}`, { ...init, headers }));
  }

  async internal(request, url) {
    if (url.pathname === "/_resolve") return this.resolve(request, url.searchParams.get("p") || "", url.searchParams.get("share") || "");
    if (url.pathname === "/_page/login") return json({ config: this.authConfig(), testProject: await this.testProjectFor(url.searchParams.get("next") || "/") });
    if (url.pathname === "/_page/home") { const auth = await this.auth(request); return json(auth ? this.homeData(auth.user) : { user: null, projects: [] }); }
    if (url.pathname === "/_page/rooms") { const auth = await this.auth(request); return json(auth ? await this.roomsData(auth.user) : { user: null, projects: [] }); }
    if (url.pathname === "/_page/invite") return json(await this.inviteData(request, url.searchParams.get("code") || ""));
    if (url.pathname === "/_page/join") { const { state, project, about, guest, from } = await this.joinData(request, url.searchParams.get("code") || ""); return json({ state, project, about, guest, from }); }
    if (url.pathname === "/_connected") { this.markConnected(url.searchParams.get("p") || "", url.searchParams.get("user") || ""); return json({ ok: true }); }
    if (url.pathname === "/_page/project") return this.projectData(request, url.searchParams.get("p") || "");
    if (url.pathname === "/_page/device") return json(await this.deviceData(request, url.searchParams.get("code") || ""));
    if (url.pathname === "/_page/share") return this.shareData(url.searchParams.get("p") || "", url.searchParams.get("code") || "");
    return new Response("Not found", { status: 404 });
  }

  async testProjectFor(next) {
    if (!this.env.TEST_SIGNIN_SECRET) return null;
    let project = next.match(/^\/p\/([^/?#]+)/)?.[1] || null;
    const inviteCode = next.match(/^\/i\/([^/?#]+)/)?.[1];
    if (inviteCode) project = this.validInvite(await sha256hex(inviteCode))?.project || null;
    const deviceCode = new URL(next, "https://local").searchParams.get("code");
    if (next.startsWith("/device") && deviceCode) {
      const device = this.ctx.storage.sql.exec("SELECT project,invite_hash FROM device WHERE user_code=?", deviceCode).toArray()[0];
      project = device?.project || (device?.invite_hash ? this.validInvite(device.invite_hash)?.project : null);
    }
    if (!project) return null;
    try { project = decodeURIComponent(project); } catch { return null; }
    return this.ctx.storage.sql.exec("SELECT test_signin FROM projects WHERE name=?", project).toArray()[0]?.test_signin ? project : null;
  }

  async inviteData(request, code) {
    const auth = await this.auth(request), hash = await sha256hex(code), invite = this.validInvite(hash);
    if (!invite) return { error: "This invite is expired, used, or invalid." };
    const creator = invite.created_by ? this.user(invite.created_by) : null;
    return { invite: { project: invite.project, role: invite.role, expires: invite.expires, label: invite.label, created_by_handle: creator?.handle || null }, user: auth?.user || null, member: !!(auth && this.membership(invite.project, auth.user.id)), testProject: await this.testProjectFor(`/i/${code}`) };
  }

  async projectData(request, project) {
    const auth = await this.auth(request, project);
    if (!auth) return json({ error: "unauthorized" }, 401);
    const row = this.ctx.storage.sql.exec("SELECT name,title,created,created_by,test_signin,share_hash FROM projects WHERE name=?", project).toArray()[0];
    if (!row) return json({ error: "not found" }, 404);
    const seen = {}, members = await this.memberRows(project, seen), ownerCount = members.filter(member => member.role === "owner").length;
    return json({ user: auth.user, role: auth.member.role, project: row, members, ownerCount, today: seen.today || 0 });
  }

  async deviceData(request, code) {
    const auth = await this.auth(request), row = DEVICE_CODE.test(code) ? this.ctx.storage.sql.exec("SELECT * FROM device WHERE user_code=?", code).toArray()[0] : null;
    if (!auth) return { user: null, testProject: await this.testProjectFor(`/device?code=${code}`) };
    if (!row || row.expires <= Date.now()) return { user: auth.user, error: "This code is invalid or expired." };
    const invite = row.invite_hash ? this.validInvite(row.invite_hash) : null;
    const projects = this.meData(auth.user).projects;
    return { user: auth.user, device: { project: row.project || invite?.project || null, client: row.client, preview_agent: this.agentName(auth.user.handle, row.as_name) || row.as_name, invite_project: invite?.project || null, status: row.status }, projects };
  }

  async shareData(project, code) {
    const row = this.ctx.storage.sql.exec("SELECT name,share_hash FROM projects WHERE name=?", project).toArray()[0];
    if (!row || !row.share_hash || !timingSafeEqual(row.share_hash, await sha256hex(code))) return json({ error: "not found" }, 404);
    return json({ project: row, code });
  }

  async resolve(request, project, shareCode) {
    if (shareCode) {
      const row = this.ctx.storage.sql.exec("SELECT share_hash FROM projects WHERE name=?", project).toArray()[0];
      if (row?.share_hash && timingSafeEqual(row.share_hash, await sha256hex(shareCode))) return json({ user_id: "share", handle: "share", role: "viewer", member: "share", kind: "viewer" });
      return json({ error: "unauthorized" }, 401);
    }
    const auth = await this.auth(request, project, true);
    if (!auth) return json({ error: "unauthorized" }, 401);
    return json({ user_id: auth.user.id, handle: auth.user.handle, role: auth.member.role, member: auth.agent || auth.user.handle, kind: auth.agent ? "agent" : "human" });
  }
}
