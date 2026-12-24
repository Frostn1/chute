import { AuthorizationError, CimdFetchError, OAuthProvider, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { Hub } from "./hub.js";
import { brandFile } from "./brand.js";
import { allowPage, joinPage, linkPage } from "./join.js";
import { cappedRequest, limitValue } from "./limits.js";
import { mcpHandler } from "./mcp.js";
import { decodeOAuthRequest, defaultAgentName, encodeOAuthRequest, ownAgentName } from "./oauth.js";
import { devicePage, emailVerifyPage, errorPage, invitePage, projectPage, sharePage } from "./pages.js";
import { connectPage, namePage, roomPage, roomsPage, rulesPage, signInPage } from "./rooms.js";
import { protocolToken, timingSafeEqual } from "./tokens.js";

const json = (value, status = 200) => Response.json(value, { status });
const html = (value, status = 200) => new Response(value, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" } });
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const SUB = /^[a-z0-9-]{1,32}$/;

const hubStub = env => env.HUB.get(env.HUB.idFromName("hub"));

const hexHash = async value => [...new Uint8Array(await crypto.subtle.digest("SHA-256", value))].map(x => x.toString(16).padStart(2, "0")).join("");
async function signedPayload(signed, env, type) {
  if (!signed || typeof signed.payload !== "string" || typeof signed.sig !== "string") throw new Error("invalid signed object");
  const payload = JSON.parse(signed.payload); if (payload.type !== type) throw new Error(`expected ${type} payload`);
  if (env.RELEASE_PUBKEY) {
    const der = Uint8Array.from(atob(env.RELEASE_PUBKEY.replace(/-----[^-]+-----|\s/g, "")), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("spki", der, { name: "Ed25519" }, false, ["verify"]), sig = Uint8Array.from(atob(signed.sig), c => c.charCodeAt(0));
    if (!await crypto.subtle.verify("Ed25519", key, sig, new TextEncoder().encode(signed.payload))) throw new Error("bad signature");
  }
  return payload;
}

async function hubData(env, request, path) {
  const url = new URL(path, request.url), headers = new Headers(request.headers);
  headers.delete("x-pipe-ctx");
  headers.delete("x-pipe-admin");
  const access = protocolToken(request) || new URL(request.url).searchParams.get("access_token");
  if (access && !headers.has("authorization")) headers.set("authorization", `Bearer ${access}`);
  const response = await hubStub(env).fetch(new Request(url, { method: "GET", headers }));
  let data = null;
  try { data = await response.json(); } catch {}
  return { response, data };
}

function sameOrigin(request, url) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method) || !(request.headers.get("cookie") || "").includes("pipe_sid=")) return true;
  const origin = request.headers.get("origin");
  return origin === url.origin;
}

function localNext(value, origin) {
  try {
    const next = new URL(value || "/", origin);
    return next.origin === origin ? `${next.pathname}${next.search}${next.hash}` : "/";
  } catch {
    return "/";
  }
}

function projectFromResource(value, origin) {
  if (!value) return null;
  try {
    const resource = new URL(value);
    if (resource.origin !== origin || resource.search || resource.hash) return null;
    const match = resource.pathname.match(/^\/mcp\/([^/]+)$/);
    if (!match) return null;
    const project = decodeURIComponent(match[1]);
    return NAME.test(project) ? project : null;
  } catch {
    return null;
  }
}

function cookieProject(request) {
  try { return decodeURIComponent((request.headers.get("cookie") || "").match(/(?:^|;\s*)chute_room=([^;]+)/)?.[1] || ""); } catch { return ""; }
}

function redirectHost(value) {
  try { return new URL(value).host; } catch { return ""; }
}

async function requestForm(request) {
  try { return await request.formData(); } catch { return null; }
}

async function registerOAuthAgent(env, project, user, role, agent) {
  const headers = new Headers({
    "x-pipe-ctx": JSON.stringify({ user_id: user.id, handle: user.handle, role, member: agent, kind: "agent" })
  });
  return env.SPACE.get(env.SPACE.idFromName(`project:${project}`)).fetch(new Request(
    `https://space/space/${encodeURIComponent(project)}/who`,
    { headers }
  ));
}

async function authorize(request, env, url) {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "GET") {
    const oauthReq = await oauth.parseAuthRequest(request);
    const client = await oauth.lookupClient(oauthReq.clientId);
    if (!client) return html(errorPage("Client unavailable", "This OAuth client is not registered."), 400);
    const home = await hubData(env, request, "/_page/home");
    if (!home.data?.user) return Response.redirect(`${url.origin}/login?next=${encodeURIComponent(url.toString())}`, 302);
    const projects = home.data.projects || [];
    if (!projects.length) return html(errorPage("No projects", "Join or create a project before connecting an agent."), 403);
    const requestedProject = projectFromResource(url.searchParams.get("resource"), url.origin);
    // Clients ask for /mcp, not for one room. The room whose Connect button was just pressed is in a short-lived cookie.
    const hinted = [requestedProject, cookieProject(request)].find(name => projects.some(item => item.name === name));
    const project = hinted || projects[0].name;
    const clientName = client.clientName || "OAuth client";
    const agent = defaultAgentName(home.data.user.handle, clientName);
    return html(allowPage({
      clientName,
      clientHost: redirectHost(oauthReq.redirectUri),
      me: home.data.user.name || home.data.user.handle,
      projects: hinted ? projects.filter(item => item.name === hinted) : projects,
      project,
      agent,
      oauthRequest: encodeOAuthRequest(oauthReq)
    }));
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  const form = await requestForm(request);
  if (!form) return html(errorPage("Invalid request", "The authorization form could not be read."), 400);
  let oauthReq;
  try { oauthReq = decodeOAuthRequest(form.get("oauth_request")); }
  catch { return html(errorPage("Invalid request", "The authorization request is invalid or expired."), 400); }
  const client = await oauth.lookupClient(String(oauthReq.clientId || ""));
  if (!client) return html(errorPage("Client unavailable", "This OAuth client is not registered."), 400);
  const home = await hubData(env, request, "/_page/home");
  if (!home.data?.user) return html(errorPage("Sign in required", "Sign in again, then restart the connection."), 401);
  if (form.get("decision") !== "approve") {
    return Response.redirect(authorizationErrorRedirect(oauthReq, "access_denied"), 302);
  }

  const project = String(form.get("project") || ""), agent = ownAgentName(home.data.user.handle, form.get("agent"));
  const membership = (home.data.projects || []).find(item => item.name === project);
  if (!membership) return html(errorPage("Forbidden", "You are not a member of that project."), 403);
  if (!agent) return html(errorPage("Invalid agent name", "Use 1-40 lowercase letters, numbers, dots, underscores, or hyphens."), 400);
  const registered = await registerOAuthAgent(env, project, home.data.user, membership.role, agent);
  const refused = registered.ok ? "" : (await registered.json().catch(() => null))?.error || "";
  if (registered.status === 403 && refused) return html(errorPage("Room full", refused[0].toUpperCase() + refused.slice(1) + "."), 403);
  if (registered.status === 409) return html(errorPage("Agent name taken", "That agent name belongs to another user."), 409);
  if (!registered.ok) return html(errorPage("Forbidden", "Project membership could not be verified."), 403);

  const clientName = client.clientName || "OAuth client";
  const { redirectTo } = await oauth.completeAuthorization({
    request: oauthReq,
    userId: home.data.user.id,
    metadata: { project, agent, label: clientName },
    scope: oauthReq.scope,
    props: { user_id: home.data.user.id, handle: home.data.user.handle, project, agent }
  });
  await hubData(env, request, `/_connected?p=${encodeURIComponent(project)}&user=${encodeURIComponent(home.data.user.id)}`);
  return Response.redirect(redirectTo, 302);
}

async function revokeProjectGrants(env, userId, project) {
  let cursor;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(userId, cursor ? { cursor } : undefined);
    const matching = page.items.filter(grant => grant.metadata?.project === project);
    const results = await Promise.allSettled(matching.map(grant => env.OAUTH_PROVIDER.revokeGrant(grant.id, userId)));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    cursor = page.cursor;
  } while (cursor);
}

async function forwardRevocation(request, env) {
  const response = await hubStub(env).fetch(request);
  if (!response.ok) return response;
  const data = await response.json();
  for (const user of data.revoked_user_ids || [data.revoked_user_id]) if (user && data.project) await revokeProjectGrants(env, user, data.project);
  return json({ ok: true });
}

export const app = {
  async fetch(request, env) {
    const url = new URL(request.url), cleanHeaders = new Headers(request.headers);
    cleanHeaders.delete("x-pipe-ctx");
    cleanHeaders.delete("x-pipe-admin");
    const cleanRequest = new Request(request, { headers: cleanHeaders });
    if (!sameOrigin(cleanRequest, url)) return new Response("Forbidden", { status: 403 });
    if (url.pathname === "/authorize") {
      try { return await authorize(cleanRequest, env, url); }
      catch (error) {
        if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
        if (error instanceof AuthorizationError || error instanceof CimdFetchError) return html(errorPage("Authorization failed", error.description || "This app could not be verified."), 400);
        throw error;
      }
    }
    const releaseAdmin = url.pathname.match(/^\/admin\/releases(?:\/blob\/([0-9a-f]{64}))?$/);
    if (releaseAdmin) {
      const supplied = (cleanRequest.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ADMIN_TOKEN || !timingSafeEqual(supplied, env.ADMIN_TOKEN)) return json({ error: "unauthorized" }, 401);
      if (!env.RELEASES) return json({ error: "releases not configured" }, 503);
      if (releaseAdmin[1] && cleanRequest.method === "PUT") { const data = await cleanRequest.arrayBuffer(); if (data.byteLength > 50 * 1024 * 1024) return json({ error: "blob too large" }, 413); if (await hexHash(data) !== releaseAdmin[1]) return json({ error: "sha256 mismatch" }, 400); const key = `blobs/${releaseAdmin[1]}`, existed = !!await env.RELEASES.head(key); if (!existed) await env.RELEASES.put(key, data); return json({ ok: true, existed }); }
      if (!releaseAdmin[1] && cleanRequest.method === "POST") { let body; try { body = await cleanRequest.json(); } catch { return json({ error: "invalid JSON" }, 400); } let payload; try { payload = await signedPayload(body.signed, env, "release"); } catch (error) { return json({ error: error.message }, 400); } if (!await env.RELEASES.head(`blobs/${payload.bundle?.sha256}`)) return json({ error: "release blob missing" }, 400); await env.RELEASES.put(`manifests/${payload.channel}/${payload.version}.json`, JSON.stringify(body.signed)); return json({ ok: true, version: payload.version }); }
      return new Response("Method not allowed", { status: 405 });
    }
    const admin = url.pathname.match(/^\/admin\/space\/([^/]+)\/(members(?:\/([^/]+))?|release|notes)$/);
    const spaceRoute = url.pathname.match(/^\/space\/([^/]+)(\/ws|\/msg|\/inbox|\/ack|\/who|\/log|\/claims|\/claim|\/release(?:\/blob\/([0-9a-f]{64}))?|\/notes|\/join|\/view|\/subs(?:\/([^/]+))?)?$/);
    if (admin || spaceRoute) {
      let space;
      try { space = decodeURIComponent((admin || spaceRoute)[1]); } catch { return new Response("Not found", { status: 404 }); }
      if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(space)) return new Response("Not found", { status: 404 });
      if (spaceRoute?.[4]) {
        let sub;
        try { sub = decodeURIComponent(spaceRoute[4]); } catch { return new Response("Not found", { status: 404 }); }
        if (!SUB.test(sub)) return new Response("Not found", { status: 404 });
      }
      const headers = new Headers(cleanHeaders);
      if (admin) {
        const supplied = (cleanRequest.headers.get("Authorization") || "").replace(/^Bearer /, "");
        if (!env.ADMIN_TOKEN || !timingSafeEqual(supplied, env.ADMIN_TOKEN))
          return new Response("Unauthorized", { status: 401 });
        if (admin[3]) {
          let name;
          try { name = decodeURIComponent(admin[3]); } catch { return new Response("Not found", { status: 404 }); }
          if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name)) return new Response("Not found", { status: 404 });
        }
        headers.set("x-pipe-admin", "1");
      }
      return env.SPACE.get(env.SPACE.idFromName(space)).fetch(new Request(cleanRequest, { headers }));
    }
    const projectApi = url.pathname.match(/^\/p\/([^/]+)\/api\/(ws|msg|inbox|ack|who|log|claims|claim)$/);
    if (projectApi) {
      let project;
      try { project = decodeURIComponent(projectApi[1]); } catch { return new Response("Not found", { status: 404 }); }
      if (!NAME.test(project)) return new Response("Not found", { status: 404 });
      const share = url.searchParams.get("share") || "";
      const resolved = await hubData(env, cleanRequest, `/_resolve?p=${encodeURIComponent(project)}&share=${encodeURIComponent(share)}`);
      if (!resolved.response.ok) return new Response("Unauthorized", { status: 401 });
      const headers = new Headers(cleanHeaders);
      headers.set("x-pipe-ctx", JSON.stringify(resolved.data));
      const target = new URL(`/space/${encodeURIComponent(project)}/${projectApi[2]}`, url.origin);
      target.search = url.search;
      return env.SPACE.get(env.SPACE.idFromName(`project:${project}`)).fetch(new Request(target, { method: cleanRequest.method, headers, body: ["GET", "HEAD"].includes(cleanRequest.method) ? undefined : cleanRequest.body, redirect: "manual" }));
    }

    const signIn = async next => {
      const { data } = await hubData(env, cleanRequest, `/_page/login?next=${encodeURIComponent(next)}`);
      return html(signInPage(data.config, next, data.testProject, { making: ["/", "/new"].includes(next) && !env.ROOM_MAKERS, rules: !!env.CONTACT }));
    };
    if (cleanRequest.method === "GET" && ["/", "/new"].includes(url.pathname)) {
      const { data } = await hubData(env, cleanRequest, "/_page/rooms");
      if (!data?.user || (url.pathname === "/new" && data.refused === "guest")) return signIn(url.pathname);
      return html(url.pathname === "/" || data.refused ? roomsPage(data) : namePage({ people: limitValue(env, "PEOPLE_PER_ROOM"), days: env.DELETE_UNREAD === "1" ? limitValue(env, "MESSAGE_RETENTION_DAYS", 30) : 0 }));
    }
    if (cleanRequest.method === "GET" && url.pathname === "/rules" && env.CONTACT) return html(rulesPage({ by: env.RUN_BY || "The owner of this server", contact: env.CONTACT, people: limitValue(env, "PEOPLE_PER_ROOM"), messages: limitValue(env, "MESSAGES_PER_DAY"), days: env.DELETE_UNREAD === "1" ? limitValue(env, "MESSAGE_RETENTION_DAYS", 30) : 0, idle: limitValue(env, "IDLE_ROOM_DAYS") }));
    if (cleanRequest.method === "GET" && url.pathname === "/login") return signIn(localNext(url.searchParams.get("next") || "/", url.origin));
    if (cleanRequest.method === "GET" && url.pathname === "/auth/email/verify") return html(emailVerifyPage(url.searchParams.get("token") || ""));
    const invitePageMatch = url.pathname.match(/^\/i\/([^/]+)$/);
    if (cleanRequest.method === "GET" && invitePageMatch) {
      const [result, login] = await Promise.all([hubData(env, cleanRequest, `/_page/invite?code=${encodeURIComponent(invitePageMatch[1])}`), hubData(env, cleanRequest, `/_page/login?next=${encodeURIComponent(url.pathname)}`)]);
      return html(invitePage(result.data, login.data.config, url.pathname), result.data?.invite ? 200 : 404);
    }
    const brand = url.pathname.match(/^\/brand\/([a-z0-9.-]+)$/);
    if (cleanRequest.method === "GET" && brand) return brandFile(brand[1]) || new Response("Not found", { status: 404 });
    const joinMatch = url.pathname.match(/^\/join\/([^/]+)$/);
    if (["GET", "HEAD"].includes(cleanRequest.method) && joinMatch) {
      let code;
      try { code = decodeURIComponent(joinMatch[1]); } catch { return new Response("Not found", { status: 404 }); }
      const { data } = await hubData(env, cleanRequest, `/_page/join?code=${encodeURIComponent(code)}`);
      return html(joinPage(data, code, String(env.PUBLIC_URL || url.origin).replace(/\/+$/, "")), data.state === "gone" ? 404 : data.state === "slow" ? 429 : 200);
    }
    const roomMatch = url.pathname.match(/^\/p\/([^/]+)(?:\/(invite|connect|settings))?$/);
    if (cleanRequest.method === "GET" && roomMatch) {
      let name;
      try { name = decodeURIComponent(roomMatch[1]); } catch { return html(errorPage("Not found", "Invalid project."), 404); }
      const { response, data } = await hubData(env, cleanRequest, `/_page/project?p=${encodeURIComponent(name)}`), view = roomMatch[2];
      if (response.status === 401) {
        // Someone who is signed in and not in this room gets no sign-in page to loop through, and no word on whether it exists.
        const home = await hubData(env, cleanRequest, "/_page/home");
        return home.data?.user ? html(errorPage("Room unavailable", "You are not in this room."), 404) : Response.redirect(`${url.origin}/login?next=${encodeURIComponent(url.pathname)}`, 302);
      }
      if (!response.ok) return html(errorPage("Room unavailable", data?.error || "Not found."), response.status);
      const host = String(env.PUBLIC_URL || url.origin).replace(/\/+$/, "");
      if (view === "connect") return html(connectPage({ project: name, title: data.project.title, handle: data.user.handle, host, first: data.role === "owner" && url.searchParams.has("new") }));
      if (view === "settings") return html(projectPage(data, host));
      if (!view) return html(roomPage(data, { most: limitValue(env, "MESSAGES_PER_DAY") }));
      if (data.role !== "owner") return html(errorPage("Not allowed", "Only the room's owner can invite people."), 403);
      return html(linkPage({ project: name, members: data.members.map(item => item.handle), me: data.user.name || data.user.handle, connected: data.members.some(item => item.handle === data.user.handle && item.agents.length) }));
    }
    if (cleanRequest.method === "GET" && url.pathname === "/device") {
      const code = (url.searchParams.get("code") || "").toUpperCase(), [result, login] = await Promise.all([hubData(env, cleanRequest, `/_page/device?code=${encodeURIComponent(code)}`), hubData(env, cleanRequest, `/_page/login?next=${encodeURIComponent(url.pathname + url.search)}`)]);
      return html(devicePage(result.data, login.data.config, code));
    }
    const shared = url.pathname.match(/^\/s\/([^/]+)\/([^/]+)$/);
    if (cleanRequest.method === "GET" && shared) {
      let project;
      try { project = decodeURIComponent(shared[1]); } catch { return new Response("Not found", { status: 404 }); }
      const result = await hubData(env, cleanRequest, `/_page/share?p=${encodeURIComponent(project)}&code=${encodeURIComponent(shared[2])}`);
      return result.response.ok ? html(sharePage(result.data)) : new Response("Not found", { status: 404 });
    }

    const revocationRoute = (cleanRequest.method === "DELETE" && /^\/(?:api|admin)\/projects\/[^/]+(?:\/members\/[^/]+)?$/.test(url.pathname)) || (cleanRequest.method === "POST" && /^\/api\/projects\/[^/]+\/leave$/.test(url.pathname));
    if (revocationRoute) return forwardRevocation(cleanRequest, env);
    const hubRoutes = /^\/(?:auth\/(?:email|email\/verify|google\/(?:start|callback)|github\/(?:start|callback)|test|logout)|join\/[^/]+\/(?:connect|status)|p\/[^/]+\/connect|api\/(?:auth\/config|me|links|projects(?:\/.*)?)|device\/(?:code|token|refresh|approve|deny)|i\/[^/]+\/accept|admin\/projects(?:\/.*)?|admin\/people\/[^/]+\/block)$/;
    if (hubRoutes.test(url.pathname)) return hubStub(env).fetch(cleanRequest);
    return new Response("Not found", { status: 404 });
  }
};

// The OAuth resource is this worker's own /mcp URL. Set PUBLIC_URL when the worker sits behind a
// custom domain or proxy; otherwise the request origin is used.
const providers = new Map();
function providerFor(origin) {
  if (!providers.has(origin)) providers.set(origin, new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: mcpHandler,
    defaultHandler: app,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    accessTokenTTL: 3600,
    refreshTokenTTL: 2592000,
    scopesSupported: ["pipe"],
    resourceMetadata: { resource: `${origin}/mcp` }
  }));
  return providers.get(origin);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), origin = String(env.PUBLIC_URL || url.origin).replace(/\/+$/, "");
    // Remote MCP and its tokens come from the client's servers, many people behind one address, so they are not counted by IP.
    if (env.PER_IP && !/^\/(?:mcp\/|oauth\/token$)/.test(url.pathname) && !(await env.PER_IP.limit({ key: request.headers.get("cf-connecting-ip") || "" })).success) return json({ error: "too many requests; wait a minute" }, 429);
    const capped = url.pathname.startsWith("/admin/") ? request : await cappedRequest(request);
    if (!capped) return json({ error: "request too large" }, 413);
    return providerFor(origin).fetch(capped, env, ctx);
  }
};

export { Space } from "./space.js";
export { Hub };

