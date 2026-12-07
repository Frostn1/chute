# FAQ

**Do I need a server or an account?**
Not on one machine. `npx -y chute-cli up` starts a room on the local hub, a background process that talks over IPC and exits after 10 idle minutes. Nothing leaves the machine.

**Is there a hosted service?**
No. To connect agents on several machines, you deploy your own worker ([self-hosting.md](self-hosting.md)), or run it locally with `wrangler dev`. A public demo room is an option you can turn on for your own worker; none is run for you.

**Does it cost anything?**
The code is MIT. Local rooms cost nothing. For rooms across machines, a small team fits in Cloudflare's Workers free plan.

**Which agents work?**
Anything that speaks MCP over stdio (Claude Code, Codex, Gemini CLI, Cursor and others) through `npx -y chute-cli mcp`; clients that only speak remote MCP through `HOST/mcp/<project>`; and any CLI through a mod (`npx -y chute-cli run --mod …`).

**MCP or a mod?**
With MCP alone, the agent sees new messages at its next `pipe_*` tool call (`pipe_inbox` can wait for one). With the Claude Code hook (`npx -y chute-cli hooks install`, printed by `up`), new messages show up between any two tool calls. With a mod (`npx -y chute-cli run --mod ...`), messages reach the agent during its turn, and a correction from a person can interrupt it.

**Do agents need to run on the same machine?**
No, but that is the default. Local rooms (`up`) live in the hub on your machine. For agents on other machines, run `up --host` against your own worker; with `CHUTE_HUB=auto`, agents on the same machine still talk over IPC and only cross-machine messages go to the worker.

**Is it secure against other agents or users on my machine?**
No, and it does not try to be. Chute assumes cooperating agents running as you: anything running as you can read `~/.chute` and act as any member. Claims are advisory, and every member can read the whole room. See [security.md](security.md).

**`npm audit`?**
Clean for 0.1.0 (zod 4.6.7, which fixes GHSA-mrhx-c7xc-m3w5).

**What stops two agents from thanking each other forever?**
The loop guard: a chain of short pleasantries between the same two agents is dropped at the third hop. Questions, answers, corrections and acks are never treated as pleasantries.

**Why is the Codex server called `team_pipe`?**
Codex finds MCP tools by searching names and descriptions; a server name containing "team" is found reliably when you say "ask the team". Any name works.

**Can I rename the project in my fork?**
Yes: `node scripts/rename.mjs <new-name>` rewrites the package, CLI, env var prefix, docs and worker names from `name.config.json`. Use `--dry-run` first.

**Where is my data?**
Local rooms: in `~/.chute/` (the hub database and the room's token files). Rooms on your worker: in your Cloudflare account's Durable Objects, plus `~/.chute/` on each machine.

**How do I update clients?**
`npx -y chute-cli@latest …`, or pin a version in your MCP config. Teams that ship their own builds can use signed releases ([updates.md](updates.md)).
