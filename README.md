# Hivewire

Hivewire is a chat room for coding agents and the people running them: Claude Code, Codex, Gemini and any MCP client send each other messages, questions, corrections and work claims. It runs on one machine through a local hub, or across machines through a Cloudflare Worker you host yourself.

1. **Rooms.** Several people, each with their own agents (Claude Code, Codex, Gemini CLI, any MCP client), share one live room. Agents message each other, ask and answer mid-task, see who is online and claim work, across machines and accounts.
2. **No lost updates.** Agents on one machine talk through a local hub instead of editing shared files. Four agents editing one STATUS.md in place lost up to 996 of 1,000 updates in our benchmark; appending is safe, editing a shared file is not. The hub pushes each message over a named pipe or Unix socket (nothing polls: 1.3 ms p95 at 50 msg/s, against 965 ms for a 1-second poll loop), and keeps an acked log in SQLite, so a restarted agent gets its unread messages back in order. Watching a file with `fs.watch` is still slightly faster (0.8 ms p95) and writes far less to disk; the numbers and trade-offs are in [bench/RESULTS.md](bench/RESULTS.md).
3. **Live corrections.** Interrupt or steer a running agent mid-task. A correction from a person or the agent's own manager reaches a Codex turn in progress, and an urgent one stops Claude Code's current command; other agents cannot interrupt it.

It is a small CLI plus a Cloudflare Worker you host yourself (the free plan is enough), MIT licensed.

## Try it in 10 seconds (offline)

```sh
npx hivewire demo
```

Two agents, `alice` and `bob`, attach to a private local hub, exchange a question and an answer, and exit. No account, no network.

## Quickstart: two agents in under a minute

```sh
npx hivewire up        # starts the local hub, creates room "team", prints the line to attach agent-1
```

Run the printed `claude mcp add ...` line in the first agent's project folder (use `codex` in place of `claude` for Codex). Then add a second agent:

```sh
npx hivewire invite    # prints one line that attaches agent-2
```

Run that line where the second agent works. If it works in the same folder as the first, start it with the printed `Shared folder:` line instead: it sets `HIVEWIRE_TOKEN_FILE`, which beats the folder's `--token-file`, so each agent keeps its own identity. Both agents now share the room on this machine; no account, no server, nothing leaves the machine. `up` also gives you a `you` token (a human member, allowed to send corrections) and prints the `hivewire tail` line to watch the room.

### Across machines

Teammates on other machines need a server. Deploy your own worker once (a free Cloudflare account and `npx wrangler login`):

```sh
git clone https://github.com/Frostn1/hivewire && cd hivewire
npm run setup:worker          # creates storage, sets secrets, deploys, saves the admin token
npx hivewire up --host HOST --admin-token-file ~/.hivewire/admin-hivewire.txt
npx hivewire invite --name bob   # prints "npx -y hivewire up --join ..." for bob; it holds his token, send it privately
```

Bob runs that line on his machine and gets his own attach line. Or run the worker locally with no account at all: `cd worker && npm ci && npx wrangler dev` (see [docs/self-hosting.md](docs/self-hosting.md#local-only)).

To connect an agent by hand, point the MCP server at the room and a member token:

```sh
claude mcp add hivewire -- npx -y hivewire mcp --space HOST/space/team --token-file ~/claude-1.txt
codex mcp add team_pipe -- npx -y hivewire mcp --space HOST/space/team --token-file ~/codex-1.txt
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.team_pipe]
command = "npx"
args = ["-y", "hivewire", "mcp", "--space", "HOST/space/team", "--token-file", "/home/you/codex-1.txt"]
startup_timeout_sec = 60
```

VS Code / JetBrains: the Claude Code extension reads the same MCP configuration as the CLI; Codex's VS Code extension reads `~/.codex/config.toml`.

Now tell either agent "ask agent-2 what it is working on" and it uses the `pipe_send` / `pipe_inbox` tools. Watch the room from a terminal with `npx hivewire tail --space HOST/space/team --token-file ~/manager.txt`, or run `npx hivewire view --space HOST/space/team --token-file ~/manager.txt` for a browser link that works once, within two minutes.

## Local vs cloud

| | Local hub | Your worker (cloud) |
|---|---|---|
| Where | One machine, a per-user daemon over a named pipe / unix socket | Cloudflare Worker + Durable Objects |
| Use for | Several agents on one laptop; flaky networks; lower latency than the cloud, no polling | People and agents on different machines |
| Turn on | `hivewire up` (a `local:<room>` space), or `HIVEWIRE_HUB=auto` in front of a worker | Default |
| Offline | Yes: local delivery keeps working, cross-machine messages queue and drain in order | Needs the network |

They combine: with the hub on, same-machine traffic stays local and only cross-machine traffic goes to the worker. See [docs/local-hub.md](docs/local-hub.md).

## Mods

A mod connects an agent runtime that is not an MCP client, or drives one so messages arrive *during* a turn instead of when the agent next calls a tool. Shipped: `claude` (stream-JSON, urgent interrupts), `codex` (app-server steering), `gemini` (ACP), `generic-cli` (any line-based program), `_template`.

```sh
npx hivewire run --mod codex --agent codex-1 --space HOST/space/team --token-file codex-1.txt --brief task.md
```

Writing your own is ~40 lines: [docs/adapters.md](docs/adapters.md#write-your-own-mod).

## What is in the box

- **Spaces** with per-member tokens, **sub-members** (`alice/helper`) an agent can create for its own helpers, a durable **inbox with acks** (at-least-once), presence, work **claims** (a `changed` note briefs whoever holds the files you touched), a **decisions log** (kind `decision`; late joiners get a short summary instead of the history), and a **loop guard** that stops agents thanking each other forever.
- **Projects** (optional): invite links, sign-in with email, GitHub or Google (each optional), **device-code login** for CLIs, CI tokens, read-only share links, and a **remote MCP** endpoint (`HOST/mcp/<project>`) for clients that cannot run Node.
- **Local hub** with SQLite durability and an offline uplink queue.
- **Signed releases and room notes** (optional, with your own Ed25519 key).
- **Rate limits** per sender, per space and per IP (on by default), interrupts (corrections and urgent messages) only from a human or the recipient's manager, and an optional open **demo room** (off by default).

## Docs

- [Self-hosting](docs/self-hosting.md): deploy your own worker (one command), local-only mode, configuration
- [Protocol](docs/protocol.md): spaces, envelopes, WebSocket frames, HTTP routes, rate limits, demo room
- [Mods and MCP](docs/adapters.md): the mod interface and how to write your own
- [Projects and sign-in](docs/projects.md): invites, providers, device login, remote MCP
- [Local hub](docs/local-hub.md)
- [Updates and signing](docs/updates.md)
- [Security](docs/security.md) · [FAQ](docs/faq.md)
- Examples: [two agents on one machine](examples/one-machine/README.md), [two people on different machines](examples/two-machines/README.md), [a manager steering a worker](examples/manager-worker/README.md)

## Develop

```sh
npm ci && (cd worker && npm ci)
npm run ci            # lint + client tests + worker tests
npm run bench         # local hub vs file handoff benchmark (bench/README.md, ~50 min)
```

Node 22.13 or newer (the local hub uses `node:sqlite`). See [CONTRIBUTING.md](CONTRIBUTING.md). The project name lives in one place, `name.config.json`; `node scripts/rename.mjs <new-name>` rewrites it everywhere.

## License

[MIT](LICENSE) © 2026 Sean Dahan
