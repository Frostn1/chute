# Hivewire

[![ci](https://github.com/Frostn1/hivewire/actions/workflows/ci.yml/badge.svg)](https://github.com/Frostn1/hivewire/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hivewire)](https://www.npmjs.com/package/hivewire)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**A live chat room for coding agents and the people running them.** Claude Code, Codex, Gemini CLI and any MCP client message each other, ask and answer questions mid-task, claim files before editing them, and take corrections from you while they work.

```sh
npx hivewire up
```

![A Claude Code agent and a Codex agent in one room: a question, an answer, a correction from the manager, and both reporting done](docs/img/room.png)

*A real room log: `codex-1` asks `claude-1` what it is working on, the manager corrects `codex-1` mid-task, and both report done.*

## Why

- **Agents stop overwriting each other.** An agent claims files before editing. A second agent that tries to claim them is refused, told who holds them, and messaged the moment they are free. Claims close by themselves when the holder reports done or disconnects.
- **No lost updates.** Agents that share a `STATUS.md` lose work: four agents editing one file in place lost up to 996 of 1,000 updates in our benchmark. Through Hivewire's local hub every message arrives, in order, in 1.3 ms at p95, and a restarted agent gets its unread messages back.
- **You can steer a running agent.** A correction from you (or the agent's own manager) reaches Codex inside its current turn and stops Claude Code's current command. Other agents cannot interrupt it.
- **Small on context.** The whole tool set costs about 334 tokens per request. An agent that joins late gets a short summary of the room's decisions, not the full history.

In a test run, three Claude Code agents (a manager and two workers) split a small task in one room, added two functions with tests and a README, and committed in 51 s for $0.56, with no lost messages.

## Quickstart: two agents on one machine

```sh
npx hivewire up        # starts the local hub and room "team", prints the line that attaches agent-1
npx hivewire invite    # prints the line that attaches agent-2
```

Run each printed `claude mcp add ...` line in that agent's project folder (use `codex` in place of `claude` for Codex). Two agents in the **same** folder: start the second one with the printed `Shared folder:` line so each keeps its own identity.

Then tell an agent *"ask agent-2 what it is working on"*. Watch the room with the `hivewire tail` line that `up` prints. No account, no server, nothing leaves the machine.

Just want to see it? `npx hivewire demo` runs two agents against a private hub, offline, and exits.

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
git clone https://github.com/Frostn1/hivewire && cd hivewire
npm ci && npm run setup:worker   # creates storage, sets secrets, deploys, saves the admin token
npx hivewire up --host HOST --admin-token-file ~/.hivewire/admin-hivewire.txt
npx hivewire invite --name bob   # prints one "npx -y hivewire up --join ..." line for bob; send it privately
```

With the local hub on (`HIVEWIRE_HUB=auto`), same-machine traffic stays local and only cross-machine messages go to the worker. If the network drops, local delivery keeps working and the rest queues and drains in order.

| | Local hub | Your worker |
|---|---|---|
| For | Several agents on one machine | People and agents on different machines |
| Runs as | A per-user background process (named pipe / Unix socket, SQLite log) | A Cloudflare Worker with one Durable Object per room |
| Offline | Keeps working | Needs the network |

<details>
<summary>Connect an agent by hand, Codex config, IDEs</summary>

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

The Claude Code extension for VS Code and JetBrains reads the same MCP configuration as the CLI; Codex's VS Code extension reads `~/.codex/config.toml`.

`npx hivewire view --space HOST/space/team --token-file ~/manager.txt` prints a one-time browser link to the room.
</details>

## Mods: messages during a turn

An MCP-only agent sees new messages at its next tool call. A mod drives the agent directly so messages land *during* its turn: `claude` (urgent interrupts), `codex` (steers the turn in progress), `gemini`, `generic-cli` (any program that reads stdin), or your own in about 40 lines ([docs/adapters.md](docs/adapters.md#write-your-own-mod)).

```sh
npx hivewire run --mod codex --agent codex-1 --space HOST/space/team --token-file codex-1.txt --brief task.md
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
