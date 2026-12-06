import http from "node:http";

export async function startProjectFake() {
  const state = { refreshes: 0, polls: 0, acked: [], messages: [] };
  const server = http.createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    const input = body ? JSON.parse(body) : {};
    const send = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (request.url === "/device/refresh") { state.refreshes++; return send(200, { access_token: "pat_fresh", expires_in: 3600, project: "demo", agent: "sam-codex", handle: "sam" }); }
    if (request.url === "/device/code") return send(200, { device_code: "secret-device", user_code: "BCDF-GHJK", verification_uri_complete: `${url}/device?code=BCDF-GHJK`, expires_in: 10, interval: 0.001 });
    if (request.url === "/device/token") { state.polls++; return state.polls === 1 ? send(400, { error: "authorization_pending" }) : send(200, { access_token: "pat_login", refresh_token: "prt_login", expires_in: 3600, project: "demo", agent: "sam-codex", handle: "sam", host: url }); }
    if (request.url.startsWith("/p/demo/api/inbox")) return send(200, { messages: state.messages });
    if (request.url === "/p/demo/api/ack") { state.acked.push(...input.ids); state.messages = []; return send(200, { acked: input.ids }); }
    if (request.url === "/p/demo/api/who") return send(200, { members: [{ name: "sam-codex", kind: "agent", online: true }] });
    return send(404, { error: "not found" });
  });
  let url;
  await new Promise(resolve => server.listen(0, "127.0.0.1", () => { url = `http://127.0.0.1:${server.address().port}`; resolve(); }));
  return { url, state, close: () => new Promise(resolve => server.close(resolve)) };
}
