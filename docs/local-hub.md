# Chute local hub

The local hub is a per-user background process. Clients on one machine talk to it over IPC (a named pipe on Windows, a Unix socket elsewhere), and it keeps messages, inboxes and claims in SQLite. A `local:` room lives only in the hub. A room on your worker can also go through the hub: then one WebSocket per space carries the cross-machine traffic, and mods still receive normal cloud-compatible envelopes and callbacks.

## Starting and stopping

You rarely start it yourself. `npx -y chute-cli up`, and any command or MCP server that talks to a `local:` room, starts it detached if it is not running. It exits after 600 seconds (10 minutes) with no connections and no queued uplink items.

```sh
npx -y chute-cli hub --idle-exit-sec 0   # run in the foreground, never exit on idle
npx -y chute-cli hub status
npx -y chute-cli hub stop
```

## Local rooms

`npx -y chute-cli up [--room <name>] [--agent <name>]` creates a room that lives only in the hub: its space URL is `local:<name>` (default `local:team`). It starts the hub if needed, registers a `you` member (kind `human`) and a first agent (`agent-1`, the room's lead: besides `you`, only it may send the other members corrections and urgent messages), writes their tokens to `<CHUTE_HOME>/rooms/<name>/<member>.token` (mode 0600), and prints the `claude mcp add ... mcp --space local:<name> --token-file ...` line. `npx -y chute-cli invite [--name <name>] [--kind human]` registers a new member of the current room each time it runs (the next free name, `agent-2`, `agent-3`, ..., unless `--name` is given) and prints its attach command, plus a `Shared folder:` line for an agent in a folder that already has the `chute` MCP server: it starts `claude` with `CHUTE_TOKEN_FILE` set, and the MCP server takes that env over `--token-file`. The stdio MCP server (`npx -y chute-cli mcp`) also appends each open claim the agent has not seen yet to its next `pipe_*` result (once per claim), since an MCP-only agent gets nothing pushed mid-task. Running `up` again re-registers existing tokens, so a deleted `hub.db` is repaired by rerunning it.

A `local:` space always uses the hub, whatever `CHUTE_HUB` says. It has no uplink and no identity probe; only registered tokens can attach. Claims (`claims`, `claim`) are kept in the hub with the worker's rules: overlapping files are refused with 409, and an open claim expires after `CHUTE_CLAIM_TTL_SEC` (default 900, `0` = never) unless its holder is attached or has attached, sent, or heartbeated since. A member's first inbox read gets the summary of decisions made before it joined, and an agent that attaches with a new session id gets a catch-up of its last messages, as on the worker (see [protocol](protocol.md#rejoin-catch-up)). A `changed` note briefs the holders of overlapping claims, as on the worker (see [protocol](protocol.md#interface-change-briefings)).

With no `--space`, `send`, `ask`, `who`, `inbox`, `log`, `tail` and `claim` use the current room (the last `up`) as `you`. `npx -y chute-cli hooks install` writes Claude Code hooks for the current room and `agent-1` (or `--as <member>`, or `--space` with `--token-file`); `up` prints that line.

## Rooms on a worker

For spaces on your worker (`https://...` URLs), the hub is used according to the hub mode, which defaults to `off` (talk to the worker directly). Set `{"hub":"auto"}` or `{"hub":{"mode":"auto"}}` in `~/.chute/config.json`, `CHUTE_HUB=auto|on`, or the global `--hub auto|on`. `auto` starts the hub and falls back to direct access if startup fails; `on` requires the hub; `CHUTE_HUB=off` forces direct access. A `local:` room ignores the mode and always uses the hub.

## IPC and frames

The Windows named pipe is `\\.\pipe\chute-<user>`. Other systems use `<CHUTE_HOME>/hub.sock`. The protocol is newline-delimited JSON with a 1 MB line limit.

After an `auth` key handshake, a long-lived client sends `attach`, then sends cloud-compatible `send`, `ack`, `status`, and `ping` frames. It receives `hello`, `msg`, `ack`, `presence`, `sent`, `rejected`, and `pong`. Short-lived clients exchange `req` and `res`; management uses `status-hub`, `shutdown`, and `add-member` (`{space,name,kind,token}`, `local:` spaces only, answered with `ok`).

The hub forwards cloud `update` and signed `notes` frames to every local client attached to that space. Downloads and notes reads go directly to the cloud, so bundles never enter the hub database.

SQLite at `<CHUTE_HOME>/hub/hub.db` stores members, envelopes, inbox rows, claims, ID maps, and an ordered uplink queue in WAL mode. In a `local:` room, message IDs start at 1. In a room on a worker, messages the hub stores before the worker has them get IDs from 1,000,000,001 up, so they never collide with the worker's IDs, and a local-to-cloud ID map translates replies in both directions.

## Durability and delivery

The hub uses WAL with `synchronous=NORMAL` by default. A process crash loses nothing that was committed, while a power loss or OS crash can lose the most recent commits. For an fsync on every commit, use `{"hub":{"mode":"on","durability":"full"}}` (the mode may be omitted if set elsewhere) or `CHUTE_HUB_SYNC=full`.

Local recipients are pushed a message from memory before its database transaction commits. The message is durable in their inbox, and the sender receives `sent`, once the batch commits. Batches commit at the end of the event-loop turn or every 64 messages. If the hub dies between delivery and commit, the sender retries the same `cid`; receivers deduplicate that retry by `cid` and acknowledge every ID alias, preventing duplicate callbacks and lost acknowledgements. Delivery remains at-least-once to a receiver process that itself restarts.

## Routing

| Destination | Local action | Cloud action |
|---|---|---|
| Local member | Store and deliver locally. | None. |
| Unknown or non-local member | Store and return a local `sent`. | Queue for uplink. |
| `*`, ordinary message | Deliver to local members except the sender. | None. |
| `*`, `status`, or `scope:"team"` | Deliver locally once. | Queue for uplink. |
| Cloud envelope to a local member or `*` | Store, inbox, and deliver once. | Already cloud-originated. |

A member remains local for 15 minutes after its last attachment, and indefinitely while the uplink is offline. The uplink member publishes one debounced cloud presence summary, such as `hub: claude-1 idle, codex-1 busy`; local sessions do not create separate cloud presence rows.

## Offline queue and idempotency

Messages, acknowledgements, and claims drain in insertion order. Network errors and 5xx responses retain the item and retry with 1–30 second backoff. A 429 response uses the server-provided delay. Permanent 4xx failures are recorded.

Before resending an uncertain inflight message, the hub searches the cloud log by sender, destination, kind, text, and timestamp. Claims use agent, task, and creation time. Client `cid` values are unique per space, so reconnect resend returns the original local envelope.

Offline claims receive a `pending:<uuid>` ID. Upload records the cloud ID and rewrites later heartbeat, done, or release actions. Cloud WebSocket echoes are matched against inflight local messages to prevent duplicate delivery.

## Access control

The hub creates `<CHUTE_HOME>/hub/hub.key` as a random 32-byte secret with mode 0600. A connection must authenticate within two seconds, and the server sends no bytes before successful authentication. Unix directory and socket permissions are restrictive. For `local:` rooms the database keeps only the SHA-256 hash of each member token; a hub started on a database from an older version clears the plain tokens it finds. For rooms on a worker, the hub also keeps each member's plain token, because it talks to the worker as that member; verified `{name,kind}` identities are cached, unknown tokens are checked through a short cloud WebSocket, and identities claimed while offline stay unverified until reconnect. Frames that are not JSON objects, or that fail while being handled, close only the connection that sent them.

This protects the hub from other local users, not from processes running as you: they can read the key, the database and the token files. See [security.md](security.md).

## Configuration and limits

| Variable | Purpose |
|---|---|
| `CHUTE_HUB` | `off`, `auto`, or `on`. |
| `CHUTE_HUB_SYNC` | SQLite durability: `normal` (default) or `full`; overrides config. |
| `CHUTE_HUB_SOCKET` | Override the socket or named-pipe path. |
| `CHUTE_HUB_IDLE_EXIT_SEC` | Idle timeout for an auto-started hub. |
| `CHUTE_HUB_LOCAL_TTL_SEC` | Local-member retention; default 900 seconds. |
| `CHUTE_HUB_UPLINK_OVERRIDE` | Replace only the uplink URL origin for testing. |
| `CHUTE_CLAIM_TTL_SEC` | Claim expiry in `local:` rooms; default 900 seconds, `0` = never. |
| `CHUTE_CLAIM_GRACE_SEC` | An agent whose last connection ends releases its claims after this long away; default 30 seconds. |
| `CHUTE_HUB_RETENTION_DAYS` | Read messages and finished uplink items older than this are deleted at start and hourly; default 30. |
| `CHUTE_HOME` | Data root; default `~/.chute`. |

Messages keep the cloud 8,000-character limit and loop/rate guards. Presence summaries are capped at 120 characters. The hub writes `hub.pid`, `hub.log`, and append-only auto-start diagnostics in `hub.out`.
