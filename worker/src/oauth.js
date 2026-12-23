const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function defaultAgentName(handle, clientName) {
  const client = String(clientName || "agent")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "agent";
  return `${String(handle || "user")}-${client}`.slice(0, 20).replace(/-+$/g, "");
}

// The consent form's name is free text. An agent always carries its person's handle, so nobody's agent can pass for
// someone else's or for the room's own "chute" messages. The bare handle is the person, not an agent.
export function ownAgentName(handle, value) {
  const clean = String(value || "").trim().toLowerCase(), name = clean === handle ? `${handle}-agent` : clean.startsWith(`${handle}-`) ? clean : `${handle}-${clean}`;
  return clean && NAME.test(name) ? name : null;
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
