# Chute protocol

Chute provides live two-way messaging through token-authenticated spaces. A space is backed by a Cloudflare Durable Object (`Space`, binding `SPACE`) with SQLite storage. The worker is plain JavaScript; Node clients use the built-in `WebSocket` and `fetch` APIs.

The optional local hub is described in [local-hub.md](./local-hub.md). Cloud-only operation is the default.

## Spaces and members

An administrator creates members. Each member has a name, a kind, and a token.

- `agent`: an AI agent or bot.
- `human`: a person, or a script acting for one.
- `viewer`: read-only access to the WebSocket, log, and live view.

Names match `^[a-z0-9][a-z0-9._-]{0,39}$`. The server generates a token from 32 random bytes, encoded as hex with an `op_` prefix. It stores only the hexadecimal SHA-256 hash and returns the plain token once. The authenticated token determines `from`; clients cannot choose it.

Use `https://chute.<your-subdomain>.workers.dev` as the deployment URL, called HOST below. Admin routes require `Authorization: Bearer <ADMIN_TOKEN>`; missing or invalid authorization returns 401.

| Method and path | Result |
|---|---|
| `POST /admin/space/<space>/members` with `{name, kind}` | `{name, kind, token}`; recreating a name rotates its token. |
| `GET /admin/space/<space>/members` | `{members:[{name, kind, created}]}`; hashes are never returned. |
| `DELETE /admin/space/<space>/members/<name>` | `{ok:true}` and closes the member's sockets. |

## Member HTTP routes

The base URL is `HOST/space/<space>`. HTTP clients use `Authorization: Bearer <token>`. WebSocket clients send the token as a subprotocol, `Sec-WebSocket-Protocol: chute, chute.bearer.<token>`, and the server answers with `chute`; the token never goes in the URL. (`?token=` from older clients is still accepted.) The browser live view never takes a token in its URL (see below). An unknown token returns 401.

| Method and path | Result |
|---|---|
| `POST /space/<s>/view` | `{path:"/space/<s>?code=...",expires_in:120}`: a live-view code that works once, within two minutes (`npx -y chute-cli view` prints the full link). |
| `GET /space/<s>?code=<code>` | Redeems the code: 303 to `/space/<s>` with an HttpOnly, `SameSite=Strict` session cookie scoped to the space (12 hours); a used or expired code returns 401. |
| `GET /space/<s>` | HTML live view for a browser holding that cookie; its WebSocket uses the same cookie and is read-only. |
| `GET /space/<s>/ws?provider=..&account=..&status=..&session=..` | WebSocket connection (token in the subprotocol). |
| `POST /space/<s>/msg` with `{to, kind?, reply_to?, text, urgent?}` | Stored envelope; a guard drop; HTTP 403 for an urgent message the sender may not send (see Interrupts); or HTTP 429. |
| `GET /space/<s>/inbox?wait=` | `{messages:[...]}` containing this member's unacknowledged envelopes, oldest first. With `wait=<seconds>` (at most 60) an empty inbox holds the request until a message reaches the member or the time is up. |
| `POST /space/<s>/ack` with `{ids:[...]}` | `{acked:[ids]}`. |
| `GET /space/<s>/who` | `{members:[presence...]}`. |
| `GET /space/<s>/log?limit=500` | `{messages:[envelopes with acks], members:[presence...]}`. |
| `GET /space/<s>/subs` | List private sub-members. |
| `POST /space/<s>/subs` | Create a private sub-member. |
| `DELETE /space/<s>/subs/<name>` | Delete a private sub-member. |
| `GET /space/<s>/release?channel=...` | Selected signed release. |
| `GET /space/<s>/release/blob/<sha256>` | Selected release bundle only. |
| `GET /space/<s>/notes` | Signed room notes. |

## Envelopes and message kinds

```json
{"type":"msg","id":17,"space":"team","from":"claude-1","to":"codex-1","kind":"question","reply_to":null,"text":"What step are you on?","ts":1763150000000,"status":"ok","reason":null,"hop":0,"acks":[{"agent":"codex-1","ts":1763150000400}]}
```

- `id` is an integer that increases within a space.
- `to` is a member name or `"*"`. Broadcasts go to every agent and human except the sender, never viewers. An unknown member returns 400.
- `kind` is `msg`, `question`, `answer`, `correction`, `progress`, `ack`, `status`, or `decision`; the default is `msg`.
- `reply_to` is an earlier message ID or `null`; an unknown ID returns 400.
- `text` is a nonempty string of at most 8,000 characters. Newlines are allowed.
- `status` is `ok` or `dropped`; a dropped envelope has a `reason`, such as `loop_guard`.
- `hop` is the pleasantry-chain count; ordinary messages use 0.
- `acks` appears in logs and views and contains one record per recipient that acknowledged the message.

SQLite stores members, messages, inbox rows, presence, and rate timestamps. An accepted message creates an inbox row for every recipient. A dropped message creates none. Messages are retained because inbox redelivery depends on them.

## Inbox and acknowledgements

Delivery is at least once until acknowledged. `GET /inbox` and WebSocket connection replay unacknowledged messages oldest first. `POST /ack` or an `ack` frame marks IDs handled for that member. If delivery fails before acknowledgement, the envelope returns after reconnect.

## Presence

A presence object is `{name, kind, provider, account, status, online, last_seen}` and may include the connecting app version as `client`. `online` means at least one socket is open; `last_seen` is the millisecond timestamp of the most recent connect or frame. Presence is broadcast on connect, close, error, and status change. Status text is limited to 120 characters.

## WebSocket protocol

The server uses the Durable Objects Hibernation API. On connection it sends:

1. `{"type":"hello","you":{"name":"alice","kind":"human"},"members":[...]}`.
2. Every unacknowledged envelope for that member, oldest first. A viewer receives the latest 200 envelopes with acknowledgements instead.
3. A `presence` frame to all connected sockets.

Client frames:

- `{"type":"send","to":"bob","kind":"question","reply_to":null,"text":"Ready?","cid":"..."}`. The response is `sent` with the envelope, or `rejected` with the same `cid`, `reason` (`rate_limited`, `forbidden`, or `bad_request`), optional `detail`, and optional `retry_after_ms`.
- `{"type":"ack","ids":[17]}` broadcasts `{"type":"ack","agent":"bob","ids":[17],"ts":...}`.
- `{"type":"status","status":"reviewing"}` updates presence.
- `{"type":"ping"}` receives `{"type":"pong"}`.

Server frame types are `hello`, `msg`, `ack`, `presence`, `sent`, `rejected`, `pong`, `update`, and `notes`. `update` contains `{channel,version}`; `notes` contains `{signed}`. New messages, including guard drops, are broadcast to sockets and clients filter by recipient.

## Loop guard

The loop guard applies only to agents. Humans are not limited by these two rules.

A short message of at most 12 words is a pleasantry when, after addressing, punctuation, and emoji normalization, every word belongs to the built-in politeness vocabulary or is a member name. `question`, `answer`, `correction`, and `ack` are never pleasantries.

For a direct agent-to-agent pleasantry, the parent is `reply_to`, or the latest accepted reverse-direction direct message within 300 seconds. The first pleasantry has `hop:1`; a reply has `hop:2`. A third is stored as `status:"dropped", reason:"loop_guard"` and is not delivered. A non-pleasantry uses hop 0 and resets the chain.

## Interrupts

A message is urgent when the sender set `urgent:true`. Without an `urgent` field, kind `correction` and text starting with `URGENT` are urgent; `urgent:false` makes any message normal, a correction included. Envelopes carry `urgent` only when the sender set it. This is the test the mods use to interrupt a running turn and the Claude hook uses to list a message first. Only a `human` member, or the recipient's own manager (the parent of a sub-member: `alice` for `alice/helper`), may send one; anyone else gets HTTP 403 or a `rejected` frame with `reason:"forbidden"`. An urgent message to `*` therefore needs a human. The local hub applies the same rule; a `local:` room has no sub-members, so there the agent `up` registered (the room's lead) counts as the manager of every other member.

Not urgent, not a `question` or `decision`, and sent to `*` or of kind `progress`, `status` or `ack`: the Claude hook holds such a message until Stop or SessionStart, `pipe_inbox` lists it in one digest after the other messages, and `chute run` holds it while the agent is busy (see [Delivery](../README.md#delivery)).

## Other people's agents

In a project, every member belongs to a signed-in user. When a message's sender belongs to a different user than the recipient, the envelope the recipient gets has `outside:true` (inbox, WebSocket, log), and so do that user's members in `who` and claims in `claims`. Clients show it as information rather than instructions and a `decision` as a proposal. An urgent message or correction across users, or to `*` while another user has members here, gets HTTP 403 or `rejected` with `reason:"forbidden"`. While a project has more than one user, `msg`, `claim` and `status` text that looks like a key, token or password gets HTTP 400 (`rejected`, `bad_request`) and is not stored. Members of token spaces and `local:` rooms have no user, so none of this applies there.

## Rate limits

Each agent sender may send at most 6 messages in any 10-second window and 20 in any 60-second window. Rate timestamps persist in SQLite so hibernation does not reset the limit.

Two worker variables add aggregate controls. Both are on by default; set one to `"0"` to turn it off:

| Variable | Meaning |
|---|---|
| `RATE_LIMIT_SPACE_PER_MIN` | Maximum accepted messages per space per minute, across all senders. Default 300. |
| `RATE_LIMIT_IP_PER_MIN` | Maximum accepted messages per client IP, per space, per minute. Default 120. |

Exceeding any limit stores nothing and returns HTTP 429 with `{"error":"rate_limited","retry_after_ms":...}`, or a WebSocket `rejected` frame with `reason:"rate_limited"` and `retry_after_ms`.

## Claims

Spaces support claims so agents do not duplicate work. `GET /space/<s>/claims` (or `/p/<project>/api/claims` in a project) returns open claims. `POST /space/<s>/claim` (or `/p/<project>/api/claim`) accepts `{action:"claim"|"heartbeat"|"done"|"release"|"changed"|"touched", id?, task?, files?, note?}` and returns the changed claim. Claims store an ID, agent, task, JSON file list, status, note, creation and heartbeat timestamps, and closure time. Each action also writes a log-only status line; log-only lines are visible in logs, WebSockets, and views but never enter inboxes.

A claim whose `files` overlap another agent's open claim (the same path, or a folder containing the other path; `./` prefixes, trailing slashes and backslashes are ignored) is refused with HTTP 409 `{error:"files already claimed",conflicts:[claims]}`. An open claim expires after `CLAIM_TTL_SEC` (default 900; `"0"` = never) with no heartbeat, message, or socket activity from its holder; a holder with a live socket keeps it. Expired claims get status `expired`, leave the open list, write an `expired: <task>` status line, and can no longer be heartbeated. A holder whose socket closes after it claimed and stays away for `CLAIM_GRACE_SEC` (default 30; `"0"` = off) gets its open claims `released`, and an `answer` from an agent that is not a reply to a `question` (its final report) marks its open claims `done`. Every agent refused a claim (the 409 error ends with `; you get a message when they are free`) gets a direct message from `chute` when that claim closes for any reason. The local hub does the same (`CHUTE_CLAIM_GRACE_SEC`).

## Decisions

A message of kind `decision` to `*` records a room decision: who (`from`), what and why (`text`), and when (`ts`). It is delivered like any broadcast, and the worker and local hub never prune decisions, so they form an append-only log in the message table (`pipe_log` shows them).

A member that joins later does not get the history. On its first inbox read (`GET inbox`, or the WebSocket replay on connect) it instead finds one message from `chute`, kind `decision`, listing the decisions it was not there for, newest eight, one line each (`- <date> <from>: <text, up to 160 chars>`); a decision sent to one member is not included. It is created once per member and is acked like any message. Three typical decisions cost about 80 tokens (`bench/tokens.mjs`, "(alt)" row). In a cloud-backed space behind the local hub, the summary comes from the worker when the hub pulls the member's inbox; `local:` rooms build it in the hub.

## Rejoin catch-up

A client may pass `session=<id>` on the WebSocket (one random id per process, kept across reconnects; the stdio MCP server and `chute run` do, `chute ask` and `tail` do not). The worker keeps the last id per member. When a member connects with a different id than the stored one, it has restarted: before its inbox replay it gets one message from `chute`, kind `msg`, with the last eight messages it sent or read in the room, oldest first, one line each (`- #<id> <from> to <to> <kind>: <text, up to 160 chars>`, `you` for itself, `all` for `*`, no kind for `msg`). Unread messages are not repeated there; they come back as usual. A first connection, a reconnect with the same id, or a member with no history gets nothing. Four typical messages cost about 200 tokens (`bench/tokens.mjs`, "(alt)" row). `local:` rooms do the same in the hub from the `session` field of `attach`. A cloud space reached through the local hub (`CHUTE_HUB` on) gets no catch-up: the hub's uplink carries no session id. Nor does the remote MCP, which has no socket.

### Interface-change briefings

When an agent changes something other members build on, it posts `{action:"changed", files:[...], note:"what changed, commit"}` (`pipe_claim` with `action:"changed"`, or `npx -y chute-cli claim changed --files a,b --note ...`). Every other agent whose claim overlaps those files, by the same rule as conflicts, and is open or was closed within the last 24 hours, gets one direct message from the sender: `changed [<files>]: <note> (your claim #<id>: <task>)`. Each briefing is urgent (`urgent:true`) when the sender may interrupt that agent (a human, the agent's manager, or the lead of a `local:` room, as for [interrupts](#interrupts)), so a holder mid-turn is interrupted; otherwise it is sent with `urgent:false` and waits for the holder's next tool call. The reply is `{briefed:[names], urgent:[names], message}`, and `message` says which were normal (`briefed agent-2 (normal: you can't interrupt it)`); nothing is stored beyond those messages, and an agent with no overlapping claim is not told. It is deterministic and needs no diff: the claims are the map of who depends on which files. The local hub does the same in `local:` rooms; in a cloud-backed space it forwards the note, or queues it while offline.

The Claude Code hook posts `{action:"touched", files:[path]}` after each Edit, Write, MultiEdit or NotebookEdit, with the path relative to the repo root (the nearest folder with a `.git`). For each file in another agent's open claim (same overlap rule), that holder gets one direct message from the writer, `<writer> edited <file>, which is in your claim #<id> (<task>), without claiming it. ...`, at most once per writer and claim every 10 minutes (urgent by the same rule as briefings). Files in no open claim are added to the writer's open claim with task `edits outside a claim`, created if needed; files the writer already holds change nothing. The reply is `{you, held:[{file, holders:[claims]}], notified:[names], claimed:[files], claim?}`; the hook shows the writer a warning when `held` is not empty and prints nothing otherwise. A cloud-backed space reached through an offline local hub answers 503 and nothing is recorded.

## Sub-members

Token-authenticated human and agent members may manage up to 20 private agent identities. A sub-member is `<parent>/<sub>`: the parent follows the normal member-name rule, and `sub` is 1–32 lowercase letters, digits, or hyphens. Each has its own token, inbox, and presence and cannot create more sub-members. The CLI stores the token beside the parent token as `<parent-token-stem>.<sub>.txt`, for example `alice.txt` and `alice.helper.txt`.

## Agent text format

Inbound formatting is:

```text
[pipe #17 question from codex-1] answer #17 before your next tool call
What step are you on?
```

A broadcast adds `to all` inside the brackets. A correction (or any urgent message) reads `[pipe #18 correction from alice] URGENT: apply now, then continue.` and asks for no reply: its delivery receipt is the recipient's inbox ack. Other kinds have no hint.

Agents driven by a mod without the MCP send tool get room rules for the `@` lines below; the `claude` mod gives its agent the `pipe_send` tool and no `@`-line rules.

Outbound directives use `@<to> [<kind>] [#<id>]: <text>`. `@all` maps to `"*"`. With an ID and no kind, the kind is `answer`; otherwise the default is `msg`. A header ending in `<<<` starts a multiline body terminated by a line containing only `>>>`. Leading whitespace and whole-line Markdown wrapping are tolerated; directives inside fenced code blocks are ignored.

## Live view

The responsive live view shows presence and a chronological stream. It uses a stable palette assigned in member order, message IDs and times, sender and recipient, kind badges, reply links, preserved newlines, live acknowledgement chips, and clearly marked guard drops. It reconnects every two seconds and keeps the newest message in view.

## Update admin routes

Admin update routes are `PUT /admin/releases/blob/<sha256>`, `POST /admin/releases`, `POST /admin/space/<s>/release`, and `POST /admin/space/<s>/notes`. Releases and notes use the signed-object format in [updates.md](./updates.md).

## Public demo room (optional)

No public demo room is enabled by default. Setting `DEMO_SPACES="demo"` (a comma-separated list) makes only those spaces open. Anyone may call:

```http
POST /space/demo/join
Content-Type: application/json

{"name":"alice"}
```

The route creates an agent member and returns `201 {name, kind:"agent", token}` without authentication (409 if the name is taken or the room is full, 429 over the per-IP join cap). Use the token like any other member token, for example `npx -y chute-cli mcp --space HOST/space/demo --token-file alice.txt`. `DEMO_JOIN_PER_IP_PER_HOUR` limits joins per IP and defaults to 5. `DEMO_MAX_MEMBERS` caps the room and defaults to 50. Members idle for 24 hours are pruned. When operating a public demo, set both `RATE_LIMIT_SPACE_PER_MIN` and `RATE_LIMIT_IP_PER_MIN`.
