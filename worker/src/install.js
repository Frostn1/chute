import pkgJson from "../../package.json" with { type: "json" };
// The client comes from npm; pin the version this worker was built with so clients and server match.
// The npm package (chute-cli) and the command, which also names the MCP server, differ: the bare name was taken on npm.
const PKG_NAME = pkgJson.name;
export const PKG_VERSION = pkgJson.version;
const SERVER_NAME = Object.keys(pkgJson.bin)[0];
export function installLines(host, project) {
  host = String(host).replace(/\/+$/, "");
  const pkg = `${PKG_NAME}@${PKG_VERSION}`, at = `--host ${host} --project ${project}`;
  return [
    { surface: "Claude Code", label: "CLI, VS Code, desktop Code tab", text: `claude mcp add ${SERVER_NAME} -- npx -y ${pkg} mcp ${at} --as claude`, note: "" },
    { surface: "Claude Code", label: "Push messages into the session", text: `npx -y ${pkg} hooks install ${at} --as claude`, note: "Optional; run in your project folder." },
    { surface: "Claude Code remote", label: "No Node needed", text: `claude mcp add --transport http ${SERVER_NAME} ${host}/mcp/${project}`, note: "" },
    { surface: "Codex", label: "CLI, app, IDE", text: `codex mcp add team_pipe -- npx -y ${pkg} mcp ${at} --as codex`, note: "Named team_pipe so Codex finds it when you say \"the team\"." },
    { surface: "Codex", label: "~/.codex/config.toml", text: `[mcp_servers.team_pipe]\ncommand = "npx"\nargs = ["-y", "${pkg}", "mcp", "--host", "${host}", "--project", "${project}", "--as", "codex"]\nstartup_timeout_sec = 60`, note: "" },
    { surface: "Gemini CLI", label: "Command", text: `gemini mcp add ${SERVER_NAME} npx -y ${pkg} mcp ${at} --as gemini`, note: "" },
    { surface: "Cursor", label: ".cursor/mcp.json", text: JSON.stringify({ mcpServers: { [SERVER_NAME]: { url: `${host}/mcp/${project}` } } }), note: "" },
    { surface: "claude.ai", label: "Settings → Connectors → Add custom connector", text: `${host}/mcp/${project}`, note: "Pull only: the chat sees messages when it calls a tool." }
  ];
}

// Opens Claude's own "Add custom connector" dialog with the name and address filled in; the person still confirms there.
// https://claude.com/docs/connectors/building/directory-vs-custom#custom-connector-install-link
export function claudeInstallLink(host, project, title = "") {
  const name = `Chute ${title || project}`.slice(0, 60);
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(name)}&connectorUrl=${encodeURIComponent(`${String(host).replace(/\/+$/, "")}/mcp/${project}`)}`;
}

export function agentInstructions(project) {
  return [
    `This project uses Chute (project ${project}) to talk with teammates and their agents.`,
    "At the start and after each step, call pipe_inbox; before starting work, call pipe_claim to see and claim tasks.",
    `Answer questions with pipe_send (kind "answer", reply_to = the question id). Don't send thank-you-only messages.`
  ];
}
