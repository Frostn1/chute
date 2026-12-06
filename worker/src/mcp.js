import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { leanToolList, pipeInstructions, registerPipeTools } from "../../lib/tools.mjs";
import { PKG_VERSION } from "./install.js";

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const json = (value, status = 200) => Response.json(value, { status });

function projectFromPath(pathname) {
  const match = pathname.match(/^\/mcp\/([^/]+)$/);
  if (!match) return null;
  try {
    const project = decodeURIComponent(match[1]);
    return NAME.test(project) ? project : null;
  } catch {
    return null;
  }
}

function spaceApi(env, project, props) {
  const context = JSON.stringify({
    user_id: props.user_id,
    handle: props.handle,
    role: props.role || "member",
    member: props.agent,
    kind: "agent"
  });
  const stub = env.SPACE.get(env.SPACE.idFromName(`project:${project}`));

  async function call(method, suffix, body) {
    const headers = new Headers({ "x-pipe-ctx": context });
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await stub.fetch(new Request(`https://space/space/${encodeURIComponent(project)}/${suffix}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    }));
    let data;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) throw new Error(data?.error || `pipe request failed (${response.status})`);
    return data;
  }

  return {
    send: body => call("POST", "msg", body),
    inbox: () => call("GET", "inbox"),
    wait: ms => call("GET", `inbox?wait=${Math.ceil(ms / 1000)}`),
    ack: ids => call("POST", "ack", { ids }),
    who: () => call("GET", "who"),
    claims: () => call("GET", "claims"),
    claim: body => call("POST", "claim", body),
    log: limit => call("GET", `log?limit=${encodeURIComponent(limit)}`)
  };
}

export const mcpHandler = {
  async fetch(request, env, ctx) {
    const project = projectFromPath(new URL(request.url).pathname);
    if (!project) return json({ error: "not found" }, 404);
    const props = ctx.props || {};
    if (props.project !== project) return json({ error: "forbidden" }, 403);
    if (!props.user_id || !props.handle || !NAME.test(props.agent || "")) return json({ error: "forbidden" }, 403);

    const info = { project, agent: props.agent };
    const server = leanToolList(new McpServer(
      { name: "hivewire", version: PKG_VERSION },
      { instructions: pipeInstructions(info) }
    ));
    registerPipeTools(server, spaceApi(env, project, props), info);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }
};
