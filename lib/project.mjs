import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicJson, getAccess, normalizeHost, pipeHome, saveCredential } from "./creds.mjs";
import { bearerProtocols } from "./bus.mjs";

// A pending device code survives restarts (an MCP server is restarted on every new agent session),
// so the user approves one code and the next session picks the result up.
function pendingFile(host, project, invite, as) {
  const key = [host, project || "", invite ? "invite" : "", as].join("|").replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 150);
  return path.join(pipeHome(), "pending", key + ".json");
}
async function readPending(file) { try { const v = JSON.parse(await readFile(file, "utf8")); return v.expires_at > Date.now() + 15000 ? v : null; } catch { return null; } }
const dropPending = file => unlink(file).catch(() => {});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function jsonRequest(url, options = {}) {
  const response = await fetch(url, options);
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { error: raw || response.statusText }; }
  if (!response.ok) {
    const error = new Error(data.error || `${response.status} ${response.statusText}`);
    error.status = response.status; error.data = data;
    throw error;
  }
  return data;
}

export function projectApi({ host, project, as = "agent", tokenFile }) {
  host = normalizeHost(host);
  const base = `${host}/p/${encodeURIComponent(project)}/api`;
  const request = async (method, route, body) => {
    const credential = await getAccess({ host, project, as, tokenFile });
    return jsonRequest(base + route, {
      method, headers: { authorization: `Bearer ${credential.access_token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  };
  return {
    send: body => request("POST", "/msg", body),
    inbox: ({ peek = false } = {}) => request("GET", `/inbox${peek ? "?peek=1" : ""}`),
    ack: ids => request("POST", "/ack", { ids }),
    who: () => request("GET", "/who"),
    claims: () => request("GET", "/claims"),
    claim: body => request("POST", "/claim", body),
    log: (limit = 50) => request("GET", `/log?limit=${encodeURIComponent(limit)}`),
    async socket(extra = {}) {
      const credential = await getAccess({ host, project, as, tokenFile });
      const target = new URL(`${base}/ws`);
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== "") target.searchParams.set(key, String(value));
      return new WebSocket(target, bearerProtocols(credential.access_token));
    }
  };
}

export async function deviceLogin({ host, project, invite, as = "agent", client = "pipe-cli", openBrowser, onCode, signal }) {
  host = normalizeHost(host);
  const pending = pendingFile(host, project, invite, as);
  let created = await readPending(pending);
  const reused = Boolean(created);
  if (!created) {
    created = await jsonRequest(`${host}/device/code`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(project ? { project } : {}), ...(invite ? { invite } : {}), as, client })
    });
    created.expires_at = Date.now() + Number(created.expires_in || 600) * 1000;
    await atomicJson(pending, created);
  }
  await onCode?.(created);
  if (!reused) await openBrowser?.(created.verification_uri_complete);
  let interval = Number(created.interval || 3) * 1000, first = true;
  const deadline = created.expires_at;
  for (;;) {
    if (signal?.aborted) throw signal.reason || new Error("Login cancelled");
    if (Date.now() >= deadline) throw new Error("Device code expired");
    if (!(reused && first)) await delay(interval);
    first = false;
    let data;
    try {
      data = await jsonRequest(`${host}/device/token`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_code: created.device_code }), signal
      });
    } catch (error) {
      const code = error.data?.error;
      if (code === "authorization_pending") continue;
      if (code === "slow_down") { interval += 5000; continue; }
      if (code === "expired_token") { await dropPending(pending); throw new Error("Device code expired"); }
      if (code === "access_denied") { await dropPending(pending); throw new Error("Device login denied"); }
      throw error;
    }
    const credential = {
      refresh_token: data.refresh_token, access_token: data.access_token,
      expires_at: Date.now() + Number(data.expires_in || 3600) * 1000,
      agent: data.agent, handle: data.handle
    };
    await saveCredential({ host: data.host || host, project: data.project, as }, credential);
    await dropPending(pending);
    return { ...data, ...credential };
  }
}

export { jsonRequest };
