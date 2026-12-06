const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function defaultAgentName(handle, clientName) {
  const client = String(clientName || "agent")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "agent";
  return `${String(handle || "user")}-${client}`.slice(0, 20).replace(/-+$/g, "");
}

export function validAgentName(value) {
  return NAME.test(String(value || ""));
}

export function encodeOAuthRequest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeOAuthRequest(value) {
  const raw = String(value || "");
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("invalid OAuth request");
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
  const bytes = Uint8Array.from(atob(padded), character => character.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}
