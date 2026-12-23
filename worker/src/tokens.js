const encoder = new TextEncoder();
const decoder = new TextDecoder();

const b64url = bytes => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const unb64url = value => {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
};

const fixedTimeEqual = (left, right) => {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let i = 0; i < length; i++) difference |= (left[i] || 0) ^ (right[i] || 0);
  return difference === 0;
};

export function randomToken(prefix = "") {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${prefix}${b64url(bytes)}`;
}

// CLI WebSockets send their token as a "chute.bearer.<token>" subprotocol instead of in the URL.
export const protocolToken = request => (request.headers.get("sec-websocket-protocol") || "").split(",").map(item => item.trim()).find(item => item.startsWith("chute.bearer."))?.slice("chute.bearer.".length) || null;

export async function sha256hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(String(value))));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function handleFrom(value) {
  const source = String(value || "").split("@")[0].toLowerCase();
  return source.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/g, "");
}

export function userCode() {
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = [...bytes].map(byte => alphabet[byte % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

async function signature(secret, payload) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

export async function signAccess(secret, claims) {
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  const payload = b64url(encoder.encode(JSON.stringify(claims)));
  return `pat_${payload}.${b64url(await signature(secret, payload))}`;
}

export async function verifyAccess(secret, token, now = Date.now()) {
  if (!secret || typeof token !== "string" || !token.startsWith("pat_")) return null;
  const dot = token.indexOf(".", 4);
  if (dot < 5 || token.indexOf(".", dot + 1) !== -1) return null;
  const payload = token.slice(4, dot), encodedSignature = token.slice(dot + 1);
  let actual, expected, claims;
  try {
    actual = unb64url(encodedSignature);
    expected = await signature(secret, payload);
    if (!fixedTimeEqual(actual, expected)) return null;
    claims = JSON.parse(decoder.decode(unb64url(payload)));
  } catch { return null; }
  const nowSeconds = now > 10_000_000_000 ? Math.floor(now / 1000) : Math.floor(now);
  if (!claims || typeof claims !== "object" || !Number.isFinite(claims.exp) || claims.exp <= nowSeconds) return null;
  if (!["u", "h", "p", "a"].every(key => typeof claims[key] === "string" && claims[key])) return null;
  return claims;
}

export function timingSafeEqual(left, right) {
  return fixedTimeEqual(encoder.encode(String(left)), encoder.encode(String(right)));
}

// The code in a join link: short enough to read out, about 49 bits. It works for one person, for a few days, and misses
// are limited per address (hub.js).
export function joinCode() {
  const alphabet = "23456789abcdefghjkmnpqrstvwxyz", limit = 256 - 256 % alphabet.length;
  let code = "";
  while (code.length < 10) for (const byte of crypto.getRandomValues(new Uint8Array(16))) if (byte < limit && code.length < 10) code += alphabet[byte % alphabet.length];
  return code;
}
