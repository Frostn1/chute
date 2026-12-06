export const manifest = { name: "mcp", version: "1.0.0", provider: "any", needs: [], kind: "server" };
export { main } from "./server.mjs";

export default function create() {
  throw new Error("mcp is a server mod: run node pipe.mjs mcp ... from your agent's MCP config");
}
