import http from "node:http";

export async function start() {
  const token = "op_test_token";
  const store = { messages: [], acked: [], sent: [], members: [{ name: "tester", kind: "agent", online: false, parent: null }], subs: [], tokens: new Map([[token, "tester"]]) };
  let nextId = 1;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString();
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    const reply = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const supplied = String(req.headers.authorization || "").replace(/^Bearer /, ""), caller = store.tokens.get(supplied);
    if (!caller) return reply(401, { error: "unauthorized" });
    const path = new URL(req.url, "http://localhost").pathname;
    if (req.method === "GET" && path === "/space/test/subs") return caller === "tester" ? reply(200, { parent: "tester", subs: store.subs }) : reply(403, { error: "sub-members cannot create sub-members" });
    if (req.method === "POST" && path === "/space/test/subs") {
      const name = `tester/${body.name}`, subToken = `op_sub_${body.name}_${Date.now()}`;
      const at = store.subs.findIndex(item => item.name === name); if (at >= 0 && !body.rotate) return reply(409, { error: "sub-member exists" });
      const row = { name, kind: "agent", parent: "tester", provider: "", account: "", status: "", online: false, last_seen: null };
      if (at < 0) { store.subs.push(row); store.members.push(row); } store.tokens.set(subToken, name);
      return reply(at < 0 ? 201 : 200, { name, kind: "agent", parent: "tester", token: subToken, ...(at >= 0 ? { rotated: true } : {}) });
    }
    if (req.method === "DELETE" && path.startsWith("/space/test/subs/")) {
      const name = `tester/${decodeURIComponent(path.split("/").at(-1))}`, at = store.subs.findIndex(item => item.name === name); if (at < 0) return reply(404, { error: "no such sub-member" });
      store.subs.splice(at, 1); store.members = store.members.filter(item => item.name !== name); for (const [key, value] of store.tokens) if (value === name) store.tokens.delete(key); return reply(200, { ok: true });
    }
    if (req.method === "POST" && path === "/space/test/msg") {
      const envelope = { type: "msg", id: nextId++, space: "test", from: caller, kind: "msg", reply_to: null, status: "ok", reason: null, hop: 0, ts: Date.now(), ...body };
      store.sent.push(envelope);
      return reply(200, envelope);
    }
    if (req.method === "GET" && path === "/space/test/inbox") {
      return reply(200, { messages: store.messages.filter(item => !store.acked.includes(item.id)) });
    }
    if (req.method === "POST" && path === "/space/test/ack") {
      for (const id of body.ids || []) if (!store.acked.includes(id)) store.acked.push(id);
      return reply(200, { acked: body.ids || [] });
    }
    if (req.method === "GET" && path === "/space/test/who") return reply(200, { members: store.members });
    if (req.method === "GET" && path === "/space/test/log") return reply(200, { messages: store.messages.slice(-Number(new URL(req.url, "http://localhost").searchParams.get("limit") || 50)), members: store.members });
    return reply(404, { error: "not_found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/space/test`, token, port, store,
    seed(envelope) {
      const item = { type: "msg", id: nextId++, space: "test", from: "manager", to: "tester", kind: "msg", reply_to: null, text: "seed", ts: Date.now(), status: "ok", reason: null, hop: 0, ...envelope };
      store.messages.push(item);
      return item;
    },
    close: () => new Promise(resolve => server.close(resolve))
  };
}
