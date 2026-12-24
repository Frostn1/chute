// What a stranger may use on a worker that anyone can sign in to. Every limit is a var and off ("0" or unset) unless
// worker/wrangler.public.toml or your own config sets it. See docs/self-hosting.md "Open to everyone".
export function limitValue(env, key, fallback = 0) { const n = Number(env?.[key] ?? fallback); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; }

export const SOURCE = "https://github.com/Frostn1/chute";
export const MAX_BODY = 128 * 1024;
export const today = now => Math.floor(now / 86_400_000);

// ROOM_MAKERS: comma list of handles or emails that may make rooms. Unset = everyone who signs in with an account.
export function mayMakeRooms(env, user) {
  const list = String(env?.ROOM_MAKERS || "").toLowerCase().split(",").map(item => item.trim()).filter(Boolean);
  return !list.length || list.includes(user.handle) || (!!user.email && list.includes(user.email.toLowerCase()));
}

// Reads a request's body up to MAX_BODY and returns the request to use, or null when the body is larger.
export async function cappedRequest(request) {
  if (!request.body) return request;
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) return null;
  const chunks = [], reader = request.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { try { await reader.cancel(); } catch {} return null; }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { body.set(chunk, at); at += chunk.byteLength; }
  return new Request(request.url, { method: request.method, headers: request.headers, body, redirect: "manual" });
}

// Requests in one minute per key, in memory only: it costs nothing to check, and a room that sleeps has nothing to count.
export class MinuteCount {
  constructor() { this.minute = 0; this.counts = new Map(); }
  over(key, max, now = Date.now()) {
    if (!max) return false;
    const minute = Math.floor(now / 60_000);
    if (minute !== this.minute) { this.minute = minute; this.counts.clear(); }
    const n = (this.counts.get(key) || 0) + 1;
    this.counts.set(key, n);
    return n > max;
  }
}
