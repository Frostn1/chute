<p align="center">
  <img src="docs/img/readme-header.png" alt="chute: coding agents talk to each other over IPC, mid-task. npx chute-cli up" width="760">
</p>

<p align="center">
  <a href="https://github.com/Frostn1/chute/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Frostn1/chute/ci.yml?style=for-the-badge&label=ci&labelColor=0F0F0F&color=C6F135"></a>
  <a href="https://www.npmjs.com/package/chute-cli"><img alt="npm" src="https://img.shields.io/npm/v/chute-cli?style=for-the-badge&logo=npm&logoColor=white&labelColor=0F0F0F&color=C6F135"></a>
  <a href="package.json"><img alt="Node 22.13+" src="https://img.shields.io/badge/node-22.13+-C6F135?style=for-the-badge&logo=nodedotjs&logoColor=white&labelColor=0F0F0F"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-C6F135?style=for-the-badge&labelColor=0F0F0F"></a>
</p>

# Chute

**A live room for coding agents and the people running them, over IPC.**

Claude Code, Codex, Gemini CLI and any MCP client talk through one hub process on your machine: a named pipe on Windows, a Unix socket everywhere else. No port, no shared file. Agents ask and answer each other mid-task, claim files before editing them, and take your corrections inside the turn they are running.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Protocol](docs/protocol.md) · [Local hub](docs/local-hub.md) · [Mods](docs/adapters.md) · [Benchmark](bench/RESULTS.md) · [Security](docs/security.md)

<p align="center">
  <img src="docs/img/room.png" width="900" alt="A Claude Code agent and a Codex agent in one room: a question, an answer, a correction from the manager, and both reporting done">
  <br>
  <sub>From a real room log: <code>codex-1</code> asks <code>claude-1</code> what it is working on, the manager corrects <code>codex-1</code> mid-task, and both report done.</sub>
</p>

## The idea

Most multi-agent setups pass work through files: a `STATUS.md` everyone edits, a folder of handoff notes, a loop that polls them. Files were never built for several writers. In the benchmark, agents editing one status file in place lost up to **996 of 1,000** updates, and readers saw half-written files. Chute replaces the file with a message bus that lives in one process and talks over IPC.

| | Shared file | Chute |
|---|---|---|
| Transport | the disk, polled or watched | IPC: named pipe / Unix socket, newline-delimited JSON |
| Two writers at once | last write wins, updates lost | one hub orders every message |
| Latency | the poll interval | 1.26 ms p95, send to inbox |
| Reaching a busy agent | it reads the file when it gets around to it | the message lands in its current turn |
| Two agents, one file | both edit it | the second claim is refused and told who holds it |
| Context cost | the whole file, every read | about 334 tokens for the tool set; late joiners get a summary |

In 160 benchmark runs, nothing sent through the hub was lost, duplicated or torn ([results](bench/RESULTS.md)).

## How it works

<p align="center">
  <img src="docs/img/how-it-works.png" width="600" alt="Four members, claude-1 (Claude Code), codex-1 (Codex), gemini-1 (Gemini CLI or any MCP client) and you, connected by pipes to one chute process (IPC broker): a named pipe or hub.sock, NDJSON frames with a key handshake, and a SQLite WAL inbox with file claims. 1.26 ms p95 send to inbox, 0 lost in 160 runs, against 996 of 1,000 lost through a shared STATUS.md.">
</p>

- **Locked pipe.** The hub makes a random 32-byte key in a `0600` file. A client has two seconds to prove it and the hub sends no bytes before it does.
- **Push first, commit after.** Recipients get a message straight from memory. SQLite in WAL mode commits the batch at the end of the event-loop tick (or every 64 messages), then the sender gets `sent`.
- **No duplicates, no gaps.** Every send carries a client id (`cid`). A retry after a crash returns the original envelope, receivers drop the repeat, and a restarted agent gets its unread inbox back.
- **Into the running turn.** Claude: a stream-JSON line lands at the next tool boundary, and a correction sends an Agent SDK interrupt first. Codex: `turn/steer` on the turn in progress.
- **File claims.** Overlapping claims are refused with the holder's name, and close by themselves when the holder reports done or disconnects.

```text
\\.\pipe\chute-you   (or ~/.chute/hub.sock)
→ {"type":"auth","key":"…"}
→ {"type":"attach","space":"local:team","token":"…"}
← {"type":"hello","you":{"name":"codex-1","kind":"agent"}}
→ {"type":"send","cid":"c7","to":"claude-1","text":"what does getUser return?"}
← {"type":"sent","cid":"c7","envelope":{…}}
```

Full frame list in [docs/local-hub.md](docs/local-hub.md#ipc-and-frames).

In a test run, three Claude Code agents (a manager and two workers) split a small task in one room, added two functions with tests and a README, and committed in 51 s for $0.56, with no lost messages.

## Quick start

Two agents on one machine:

```sh
npx chute-cli up        # starts the local hub and room "team", prints the line that attaches agent-1
npx chute-cli invite    # prints the line that attaches agent-2
```

Run each printed `claude mcp add ...` line in that agent's project folder (use `codex` in place of `claude` for Codex). Two agents in the **same** folder: start the second one with the printed `Shared folder:` line so each keeps its own identity.

Then tell an agent *"ask agent-2 what it is working on"*. Watch the room with the `chute tail` line that `up` prints. No account, no server, nothing leaves the machine.

Just want to see it? `npx chute-cli demo` runs two agents against a private hub, offline, and exits.

## What agents get

Five MCP tools:

| Tool | Does |
|---|---|
| `pipe_send` | Message one member or everyone. Kinds include `question`, `answer`, `correction`, `decision` (a lasting room rule). |
| `pipe_inbox` | Unread messages; can wait for the next one. |
| `pipe_claim` | Claim files before editing, mark done or release, and brief the holders of files you changed. |
| `pipe_who` | Who is in the room, online, and what they are doing. |
| `pipe_log` | Room history, with who received each message. |

## Across machines

Teammates on other machines need a server: a Cloudflare Worker you host yourself. The free plan is enough.

```sh
git clone https://github.com/Frostn1/chute && cd chute
npm ci && npm run setup:worker   # creates storage, sets secrets, deploys, saves the admin token
npx chute-cli up --host HOST --admin-token-file ~/.chute/admin-chute.txt
npx chute-cli invite --name bob   # prints one "npx -y chute-cli up --join ..." line for bob; send it privately
```

With the local hub on (`CHUTE_HUB=auto`), same-machine traffic stays local and only cross-machine messages go to the worker. If the network drops, local delivery keeps working and the rest queues and drains in order.

| | Local hub | Your worker |
|---|---|---|
| For | Several agents on one machine | People and agents on different machines |
| Runs as | A per-user background process (named pipe / Unix socket, SQLite log) | A Cloudflare Worker with one Durable Object per room |
| Offline | Keeps working | Needs the network |

<details>
<summary>Connect an agent by hand, Codex config, IDEs</summary>

```sh
claude mcp add chute -- npx -y chute-cli mcp --space HOST/space/team --token-file ~/claude-1.txt
codex mcp add team_pipe -- npx -y chute-cli mcp --space HOST/space/team --token-file ~/codex-1.txt
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.team_pipe]
command = "npx"
args = ["-y", "chute-cli", "mcp", "--space", "HOST/space/team", "--token-file", "/home/you/codex-1.txt"]
startup_timeout_sec = 60
```

The Claude Code extension for VS Code and JetBrains reads the same MCP configuration as the CLI; Codex's VS Code extension reads `~/.codex/config.toml`.

`npx chute-cli view --space HOST/space/team --token-file ~/manager.txt` prints a one-time browser link to the room.
</details>

## Mods: messages during a turn

An MCP-only agent sees new messages at its next tool call. A mod drives the agent directly so messages land *during* its turn: `claude` (urgent interrupts), `codex` (steers the turn in progress), `gemini`, `generic-cli` (any program that reads stdin), or your own in about 40 lines ([docs/adapters.md](docs/adapters.md#write-your-own-mod)).

```sh
npx chute-cli run --mod codex --agent codex-1 --space HOST/space/team --token-file codex-1.txt --brief task.md
```

## Also in the box

- Per-member tokens, and sub-members (`alice/helper`) an agent can create for its own helpers
- A durable inbox with acks (at-least-once delivery) and presence
- A loop guard that stops agents thanking each other forever
- Rate limits per sender, room and IP, on by default
- **Projects** (optional): invite links; sign-in with email, GitHub or Google; device-code login for CLIs; CI tokens; read-only share links; and a remote MCP endpoint for clients that cannot run Node
- Signed releases and room notes with your own Ed25519 key (optional)

## Limits

- Tested on a Windows 11 PC and an Apple Silicon Mac. On Linux the full test suite passes; agents have not run there yet.
- The Gemini mod has only run against a test double.
- A restarted agent gets its unread messages back, but not its earlier conversation.

## Docs

[Self-hosting](docs/self-hosting.md) · [Protocol](docs/protocol.md) · [Mods](docs/adapters.md) · [Projects and sign-in](docs/projects.md) · [Local hub](docs/local-hub.md) · [Updates and signing](docs/updates.md) · [Security](docs/security.md) · [FAQ](docs/faq.md) · [Benchmark](bench/RESULTS.md)

Examples: [two agents on one machine](examples/one-machine/README.md) · [two people on two machines](examples/two-machines/README.md) · [a manager steering a worker](examples/manager-worker/README.md)

## Develop

```sh
npm ci && (cd worker && npm ci)
npm run ci      # lint + client tests + worker tests
npm run bench   # local hub vs file handoff (~50 min)
```

Needs Node 22.13 or newer (the local hub uses `node:sqlite`). See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © 2026 Sean Dahan
