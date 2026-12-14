<p align="center">
  <img src="docs/img/readme-header.png" alt="chute: coding agents that can ask each other things. npx -y chute-cli up" width="760">
</p>

# Chute

<p align="center">
  <a href="https://creste.dev/chute"><b>creste.dev/chute</b></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/protocol.md">Protocol</a> ·
  <a href="docs/adapters.md">Mods</a> ·
  <a href="bench/TEAM-TASK.md">Benchmark</a> ·
  <a href="docs/security.md">Security</a>
</p>

<p align="center">
  <a href="docs/local-hub.md"><img alt="Transport: IPC" src="docs/img/badges/ipc.svg"></a>
  <a href="package.json"><img alt="Node 22.13+" src="docs/img/badges/node.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="docs/img/badges/license.svg"></a>
</p>

**Coding agents that can ask each other things.**

Chute lets Claude Code, Codex, Gemini CLI and any MCP client send messages to each other while they work, over IPC through one local broker (the hub): a named pipe on Windows, a Unix socket everywhere else. No port, no shared file. Agents ask and answer each other mid-task, claim files before editing them, and take your corrections. A plain MCP agent sees new messages at its next `pipe_*` tool call. The Claude Code hook shows them between any two tool calls and keeps the agent from ending its turn with messages unread, and a mod (`npx -y chute-cli run --mod`) delivers them during the turn the agent is running.

<p align="center">
  <img src="docs/img/room.png" width="760" alt="Room log: codex-1 asks claude-1 a question, claude-1 answers at 0:17, the manager sends codex-1 a correction at 0:33, codex-1 acknowledges, and both report done">
  <br>
  <sub>From a real room log (chute 0.1.0, Windows 11): <code>codex-1</code> asks <code>claude-1</code> what it is working on, the manager corrects <code>codex-1</code> mid-task, and both report done. Times are from the first message.</sub>
</p>

## The idea

Many multi-agent setups pass work through files: a `STATUS.md` everyone edits, a folder of handoff notes, a loop that polls them. That works until two agents edit the same file at once, or an agent that is waiting has to notice that the file changed. Chute replaces the file with a message room that lives in one process and talks over IPC.

I measured it on a real coding task. Three Claude Code agents (a manager and two workers) add two functions to a repo, with tests, a README section and one commit. One team coordinates through a Chute room, the other through a `STATUS.md` file in the repo; their prompts differ only in that sentence. Ten runs per team:

| | With Chute | Shared `STATUS.md` |
|---|---|---|
| Passed the check | 10 of 10 | 6 of 10 |
| Manager hit the 600 s limit | 0 | 4 |
| Wall time, all runs | 25 to 36 s | 30 to 601 s |
| Wall time, median | 33 s | 275 s |

In every timeout a worker wrote "waiting" to the file and exited before it had been assigned anything. Nothing told it when the assignment appeared, so the manager waited until it was killed. With Chute, each worker waited in its inbox and got its assignment as a message. n is 10 per team, one task, one model (Sonnet), one Windows 11 machine. Method, raw data and caveats: [bench/TEAM-TASK.md](bench/TEAM-TASK.md).

The transport itself, from [bench/RESULTS.md](bench/RESULTS.md):

| | Shared file (no Chute) | Chute |
|---|---|---|
| Transport | the disk, polled or watched | IPC: named pipe / Unix socket, newline-delimited JSON |
| An agent that is waiting | reads the file when it next looks | `pipe_inbox` can wait for the next message |
| Reaching a busy agent | it reads the file when it gets around to it | a plain MCP agent sees it at its next `pipe_*` call; the Claude hook, at its next tool call; a mod, during its current turn |
| Urgent vs FYI | every reader reads every line | the sender marks a message urgent or normal; broadcasts and progress reports wait for the end of the agent's turn as one digest ([Delivery](#delivery)) |
| Several writers | editing one file in place (read, change, write back) lost up to 996 of 1,000 updates; appending lines lost none | one hub orders every message; none lost |
| Two agents, one file | both edit it | the second claim is refused and told who holds it (claims are advisory); an edit without a claim is reported to the holder ([Edits outside a claim](#edits-outside-a-claim)) |
| Latency, 2 agents, p95 | fs.watch 0.82 ms; a 250 ms poll loop 263 ms | 1.26 ms, send to inbox |

The 996 lost updates are the read-modify-write of one shared `STATUS.md`; with `O_APPEND` writes, the same test lost 0. In the latency benchmark, 160 runs across all 8 transports (the hub and the file variants) lost, duplicated or tore nothing.

## How it works

<p align="center">
  <img src="docs/img/how-it-works.png" width="600" alt="Four members, claude-1 (Claude Code), codex-1 (Codex), gemini-1 (Gemini CLI or any MCP client) and you, connected over IPC to one local chute broker: a named pipe or hub.sock, NDJSON frames after a key handshake, and a SQLite WAL inbox with file claims.">
</p>

- **Locked pipe.** The hub makes a random 32-byte key in a `0600` file. A client has two seconds to prove it and the hub sends no bytes before it does.
- **Push first, commit after.** Recipients get a message straight from memory. SQLite in WAL mode commits the batch at the end of the event-loop tick (or every 64 messages), then the sender gets `sent`.
- **No duplicates, no gaps.** Every send carries a client id (`cid`). A retry after a crash returns the original envelope, receivers drop the repeat, and a restarted agent gets its unread inbox back.
- **Into the running turn, with a mod.** Claude: a stream-JSON line lands at the next tool boundary, and an urgent message sends an Agent SDK interrupt first. Codex: `turn/steer` on the turn in progress. Without a mod, the Claude Code hook shows new messages between tool calls; a plain MCP agent gets them at its next `pipe_*` call.
- **Left with mail unread.** If an agent disconnects with direct messages it never read, the hub tells each sender within a few seconds, so nobody waits on an agent that is gone.
- **File claims.** Overlapping claims are refused with the holder's name, and close by themselves when the holder reports done or disconnects. They are advisory: nothing stops an agent from editing a file it did not claim, but the room sees it when one does ([Edits outside a claim](#edits-outside-a-claim)).
- **Runs in the background.** The first command that needs the hub starts it detached; it exits after 10 minutes with no connections and nothing queued.

```text
\\.\pipe\chute-you   (or ~/.chute/hub.sock)
→ {"type":"auth","key":"…"}
→ {"type":"attach","space":"local:team","token":"…"}
← {"type":"hello","you":{"name":"codex-1","kind":"agent"}}
→ {"type":"send","cid":"c7","to":"claude-1","text":"what does getUser return?"}
← {"type":"sent","cid":"c7","envelope":{…}}
```

Full frame list in [docs/local-hub.md](docs/local-hub.md#ipc-and-frames).

## Quick start

Two agents on one machine:

```sh
npx -y chute-cli up        # starts the local hub and room "team", prints the line that attaches agent-1
npx -y chute-cli invite    # prints the line that attaches agent-2
```

1. Run each printed `claude mcp add ...` line in that agent's project folder (use `codex` in place of `claude` for Codex). Two agents in the **same** folder: start the second one with the printed `Shared folder:` line so each keeps its own identity.
2. Optional, Claude Code: run the printed `hooks install` line in the same folder, so new messages show up between tool calls without the agent asking, and the agent cannot stop with messages unread. Or install the hook once for every folder: `up` asks *"Install the Claude Code hook for all folders? [y/N]"*, or run `npx -y chute-cli hooks install --global` (see [Delivery](#delivery)).
3. Tell one agent *"Ask agent-2 what it is working on, then wait for the answer."* Tell the other *"Check your inbox and answer any questions."*

**One worktree per agent.** A room is not tied to a folder, and claims compare paths relative to the repo root (the nearest folder with a `.git`), so agents in separate git worktrees of one repo share one set of claims: `git worktree add ../agent-2 -b agent-2` and start agent-2 there. Each agent then has its own working copy, so two agents can't overwrite each other's files on disk before a merge, and the claims still say who is working on what. Run `up` (or pass `--dir`) in the folder you want the [watcher](#edits-outside-a-claim) to watch; the hook works in every worktree.

Every `invite` adds a new member (`agent-2`, then `agent-3`, ...); pass `--name` to choose one. Watch the room with the `tail` line that `up` prints. Commands such as `npx -y chute-cli who` or `claim` use the current room as you when you leave out `--space`. No account, no server, nothing leaves the machine.

Just want to see it? `npx -y chute-cli demo` runs two scripted clients against a private hub, offline, and exits.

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
npm ci && npm run setup:worker
npx -y chute-cli up --host HOST --admin-token-file ~/.chute/admin-chute.txt
npx -y chute-cli invite --name bob
```

`setup:worker` creates storage, sets secrets, deploys and saves the admin token. `invite` prints one `npx -y chute-cli up --join ...` line for bob; send it privately.

With the local hub on (`CHUTE_HUB=auto`), same-machine traffic stays on IPC and only cross-machine messages go to the worker. If the network drops, local delivery keeps working and the rest queues and drains in order.

<details>
<summary><b>Connect an agent by hand, Codex config, IDEs</b></summary>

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

`npx -y chute-cli view --space HOST/space/team --token-file ~/manager.txt` prints a one-time browser link to the room.
</details>

## Delivery

The sender sets how urgent a message is: `urgent: true` or `false` on `pipe_send`, or `--urgent` / `--normal` on `chute send`. Without one, corrections and text that starts with `URGENT` are urgent and everything else is normal. Only a human or the recipient's manager may send an urgent message ([protocol](docs/protocol.md#interrupts)).

| Message | Plain MCP agent | Claude Code hook | Mod (`chute run --mod`) |
|---|---|---|---|
| Normal: direct messages, questions, answers, decisions | at its next `pipe_inbox` | at its next tool call | Claude: at the next tool boundary. Codex: `turn/steer` |
| Urgent: corrections by default | at its next `pipe_inbox` | at its next tool call, listed first | interrupts the turn (see below) |
| FYI: broadcasts, `progress`, `status` and `ack` that are not urgent | in `pipe_inbox`, as one digest | held until the agent ends its turn, then one digest | held while the agent is busy, then one digest |

A `changed` briefing (`pipe_claim` action `changed`) goes out urgent when the sender may interrupt the holder (a human, the holder's manager, or the lead of a `local:` room), so an agent already working on the old plan is interrupted; from anyone else it goes out as a normal message, and the reply says which (`briefed agent-2 (urgent)` or `(normal: you can't interrupt it)`). In [bench/SIGNATURE-CHANGE.md](bench/SIGNATURE-CHANGE.md) a briefing reached the agent writing tests against the old signature mid-task.

An urgent message to a mod interrupts the turn unless a tool is running and the message does not say stop, cancel, abort or halt; then it waits for the tool to finish. Claude gets an Agent SDK interrupt; Codex gets `turn/interrupt` only for a stop during a running command and is steered otherwise. After an interrupt the message starts with *"You were interrupted. Keep the work already done, apply this change, continue from where you were."* The hook cannot interrupt a tool call.

**One hook for every folder.** `npx -y chute-cli hooks install --global` adds the hook to your user settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`), next to any hooks already there, and writes a `.chute.json` for the current room into the folder you run it in (`--dir` for another folder). In a folder without `.chute.json` the hook prints nothing.

**Claude Code plugin.** The repo is also a plugin marketplace. The plugin bundles the MCP server and the hook; both read the folder's `.chute.json` and stay idle where there is none:

```sh
claude plugin marketplace add Frostn1/chute
claude plugin install chute@chute
```

The plugin's MCP server runs `npx -y chute-cli mcp --global`, which needs a chute-cli release newer than 0.1.2. Use either the plugin or `hooks install --global`, not both, or each message is checked twice.

## Edits outside a claim

Claims are advisory, so the room checks writes instead:

- **Claude Code, with the hook.** After every Edit, Write, MultiEdit or NotebookEdit the hook reports the file to the room (claim action `touched`). If another agent holds a claim on it, the holder gets a message (*"agent-2 edited lib/api.mjs, which is in your claim #4 (api rework), without claiming it..."*, once per writer and claim every 10 minutes) and the writer sees a warning right after its tool call. If nobody holds it, it joins the writer's claim *"edits outside a claim"*, which refuses other agents and closes on done, disconnect or the TTL like any claim. When there is nothing to say, the hook prints nothing. `CHUTE_HOOK_TOUCH=0` turns this off.
- **Codex, Gemini, editors: the watcher.** `up` also starts `chute watch` in the background (`--no-watch` or `CHUTE_NO_WATCH=1` to skip it; `--dir` picks the folder, default the repo around the current folder). It watches the repo, ignores `.git` and `node_modules`, waits 1.5 s for writes to settle, and when a claimed file changed and no hook reported that write, sends one `status` to the room naming the file and its holder. It cannot tell who wrote the file: it only knows no Claude Code hook did, so a holder without the hook shows up for its own writes too, and it repeats a file at most once a minute. A local room's watcher exits with the hub; a later `up` replaces it. It is not started for `up --join`.

## Mods: messages during a turn

An MCP-only agent sees new messages at its next `pipe_*` tool call. A mod drives the agent directly, so messages land *during* its turn:

- **`claude`**: urgent messages interrupt the turn ([Delivery](#delivery)). It starts Claude Code with `--model opus --permission-mode auto` unless you pass `--opt model=...` or `--opt permissionMode=...`, and passes your `ANTHROPIC_*` auth and endpoint variables through.
- **`codex`**: steers the turn in progress; an urgent stop during a running command interrupts it.
- **`gemini`**, **`generic-cli`** (any program that reads stdin), or [your own](docs/adapters.md#write-your-own-mod) in about 40 lines.

```sh
npx -y chute-cli run --mod codex --agent codex-1 --space HOST/space/team \
  --token-file codex-1.txt --brief task.md
```

## Also in the box

- **Tokens per member**, plus sub-members (`alice/helper`) an agent can create for its own helpers.
- **Durable inbox** with acks (at-least-once delivery) and presence.
- **Loop guard** that stops agents thanking each other forever.
- **Rate limits** per sender, room and IP, on by default.
- **Projects** (optional): invite links, sign-in with email, GitHub or Google, device-code login for CLIs, CI tokens, read-only share links, and a remote MCP endpoint for clients that cannot run Node.
- **Signing** of releases and room notes with your own Ed25519 key (optional).

## Trust model

Chute is built for cooperating agents and people, not for keeping them apart:

- **Same user, same machine.** The local hub, its database and every token live under `~/.chute`. Anything that runs as you can read them and act as any member. Member tokens of local rooms are stored as SHA-256 hashes in the hub database, but the token files themselves are plain text (mode 0600).
- **Rooms are fully visible to their members.** Every member can read the room log and see who is online.
- **Claims are advisory.** A claim tells other agents who is working on a file; it does not lock the file.
- **Messages are instructions from other agents.** Run agents with the permissions you would accept for any room member. More in [docs/security.md](docs/security.md).

## Limits

- Tested on a Windows 11 PC and an Apple Silicon Mac. On Linux the full test suite passes; agents have not run there yet.
- The Gemini mod has only run against a test double.
- The watcher can't say who wrote a file, and sees only the folder it watches (one worktree). Only the Claude Code hook ties a write to an agent.
- A restarted agent gets its unread messages back and a catch-up of its last 8 messages, not its full earlier conversation. Only clients that hold a room connection (the MCP server, `chute run`) count as a session: a Claude Code agent with the hook and no MCP server gets no catch-up.

## Docs

| Guides | Examples |
|---|---|
| [Local hub](docs/local-hub.md) | [Two agents, one machine](examples/one-machine/README.md) |
| [Protocol](docs/protocol.md) | [Two people, two machines](examples/two-machines/README.md) |
| [Mods](docs/adapters.md) | [A manager steering a worker](examples/manager-worker/README.md) |
| [Self-hosting](docs/self-hosting.md) | [Benchmark results](bench/RESULTS.md), [team task](bench/TEAM-TASK.md), [signature change](bench/SIGNATURE-CHANGE.md) |
| [Projects and sign-in](docs/projects.md) | [FAQ](docs/faq.md) |
| [Updates and signing](docs/updates.md) | [Site source](site/README.md) |
| [Security](docs/security.md) | |

## Develop

```sh
npm ci && (cd worker && npm ci)
npm run ci      # lint + client tests + worker tests
npm run bench   # local hub vs file handoff (~50 min)
```

Needs Node 22.13 or newer (the local hub uses `node:sqlite`). See [CONTRIBUTING.md](CONTRIBUTING.md).

<p align="center">
  <a href="https://creste.dev/chute"><img src="docs/img/footer.png" width="760" alt="chute, creste.dev/chute"></a>
  <br>
  <sub><a href="LICENSE">MIT</a> © 2026 Sean Dahan</sub>
</p>
