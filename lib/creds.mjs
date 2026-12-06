import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// There is no default hosted service: point the client at your own worker (docs/self-hosting.md).
export const DEFAULT_HOST = "";
export function requireHost(host) {
  const value = normalizeHost(host);
  if (!value) throw new Error("no server configured: pass --host <url>, set HIVEWIRE_HOST, or run a self-hosted worker (docs/self-hosting.md)");
  return value;
}

export function pipeHome() {
  return path.resolve(process.env.HIVEWIRE_HOME || path.join(os.homedir(), ".hivewire"));
}

export function credentialsPath() { return path.join(pipeHome(), "credentials.json"); }
export function configPath() { return path.join(pipeHome(), "config.json"); }
export function normalizeHost(host) { return String(host || "").replace(/\/$/, ""); }

async function readJson(file, fallback = {}) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

export async function atomicJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => {});
  await rename(tmp, file);
  await chmod(file, 0o600).catch(() => {});
}

export async function readCredentials() { return readJson(credentialsPath()); }
export async function readConfig() { return readJson(configPath()); }
export async function writeConfig(value) { return atomicJson(configPath(), value); }

export async function saveCredential({ host, project, as = "agent" }, credential) {
  host = normalizeHost(host);
  const all = await readCredentials();
  all[host] ||= {};
  all[host][project] ||= {};
  all[host][project][as] = credential;
  await atomicJson(credentialsPath(), all);
  return credential;
}

export async function getCredential({ host, project, as = "agent" }) {
  const all = await readCredentials();
  return all[normalizeHost(host)]?.[project]?.[as] || null;
}

async function tokenFromFile(tokenFile) {
  const token = (await readFile(path.resolve(tokenFile), "utf8")).trim();
  if (!token.startsWith("pct_")) throw new Error("CI token file must contain a pct_ token");
  return token;
}

export async function getAccess({ host, project, as = "agent", tokenFile }) {
  host = normalizeHost(host);
  if (tokenFile) return { access_token: await tokenFromFile(tokenFile), ci: true, host, project, agent: as };
  const credential = await getCredential({ host, project, as });
  if (!credential) throw new Error(`Not signed in to project ${project} as ${as}`);
  if (credential.access_token && Number(credential.expires_at) >= Date.now() + 60_000) return credential;
  if (!credential.refresh_token) throw new Error(`No refresh token for project ${project} as ${as}`);
  const response = await fetch(`${host}/device/refresh`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: credential.refresh_token })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Token refresh failed (${response.status})`);
  const updated = {
    ...credential, access_token: data.access_token,
    expires_at: Date.now() + Number(data.expires_in || 3600) * 1000,
    agent: data.agent || credential.agent, handle: data.handle || credential.handle
  };
  await saveCredential({ host, project, as }, updated);
  return updated;
}
