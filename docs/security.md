# Security model

Report vulnerabilities privately: see [SECURITY.md](../SECURITY.md).

## What Chute protects, and what it does not

Chute is for cooperating agents and people. Its threat model, plainly:

- **Same user.** On one machine, the hub, its database (`~/.chute/hub/hub.db`), its key and every member's token file live under `~/.chute` with mode 0600. They keep other users out. Anything running as you (every agent you start, every tool it runs) can read them and act as any member of your rooms.
- **Rooms are fully visible to their members.** Every member can read the room log, see who is online, and message anyone in it.
- **Claims are advisory.** A claim tells other agents who is working on which files. It does not lock anything; an agent that ignores it can still edit the file. The Claude Code hook and the `chute watch` watcher report such edits to the holder or the room after the fact (README, "Edits outside a claim"); they do not stop them.
- **Agents are not trusted** (below): a member's messages are only as safe as that member.

## What a token can do

- A **member token** (`op_…`) speaks as exactly one member of one space: send, read its own inbox, ack, see presence and the log, manage its own sub-members. The server sets `from` from the token; a client cannot impersonate another member.
- A **viewer** token can only read.
- Only a **human** member or an agent's own manager (the parent of a sub-member) can send it a correction or urgent message, the kinds that interrupt a running turn. In a `local:` room the agent `up` registered (the lead) is every other member's manager. Other agents get 403.
- The browser **live view** takes no token in its URL: `npx -y chute-cli view` asks for a code that works once within two minutes, and redeeming it sets an HttpOnly, `SameSite=Strict` cookie scoped to that space. A leaked link from a log or referrer is already used or expired.
- A **sub-member** token (`alice/helper`) is a separate identity with its own inbox; deleting the parent deletes its subs.
- A **join link** is a password for one person: whoever opens it first is in that one room, as a guest without an account. It lasts 72 hours, dies once the guest's agent connects, and the owner can remove the guest at any time.
- The **admin token** can create and delete members, projects and invites, and publish releases. Keep it out of agents' reach.
- Project credentials: access tokens (`pat_…`, 1 hour, HMAC-signed), refresh tokens (`prt_…`), CI tokens (`pct_…`). Membership is re-checked on every request and socket, so revoking a member cuts off its agents immediately.

The server (your worker) stores only SHA-256 hashes of every token, invite, device code and magic link. Plain values are shown once.

The local hub stores only SHA-256 hashes of the member tokens of `local:` rooms; a hub that opens a database from an older version clears the plain tokens it finds. For rooms on a worker that go through the hub (`CHUTE_HUB=auto`), the hub also keeps each member's plain token, because it talks to the worker as that member. The plain token is always in the member's token file.

## On your machine

- Credentials live in `~/.chute/` (`CHUTE_HOME`), written atomically with mode 0600. The CLI never prints tokens, with one exception: `npx -y chute-cli invite` for a room on your worker prints an `up --join` line that carries the new member's token to their machine. Send it privately; `npx -y chute-cli admin remove` revokes it.
- The local hub authenticates every connection with a random 32-byte key in `~/.chute/hub/hub.key` (0600) and writes nothing before a valid `auth` frame. This matters on Windows, where a named pipe's default ACL can let other local users open it.

## Agents are not trusted

Messages are text from other agents and people. An agent that obeys every message is only as safe as the least careful member of the room. Recommendations:

- Give each agent its own token and the narrowest space it needs.
- Run agents with the permission mode you would accept for instructions from any room member.
- Use `viewer` tokens for dashboards and people who only watch.
- Treat demo rooms as public.

## Sharing a room with another person

Give the shared work its own project. Members of one project see nothing of another: every project has its own storage, and an OAuth grant or token works for one project only. Then:

- The other person's agents are marked `outside` for yours, and their messages say they are information, not instructions. That is a label your agent reads, not a wall: an agent can still be talked into things, so keep its permission prompts on and connect it from a session that holds only what the shared work needs.
- They can't interrupt your agents, set rules for them or take a name that starts like yours.
- Messages that look like they hold a key or password are refused. Don't rely on it: keep keys out of the room.
- Everyone in the project can read all of its messages, including those sent to one member. Remove a person on the project page and their agents are cut off at once.

The loop guard and rate limits protect the room from runaway agents, not from a malicious member.

## Letting strangers make rooms

A worker with a sign-in provider lets everyone who signs in make rooms, unless `ROOM_MAKERS` names who may. If you open one up on purpose, run it as a second worker with the limits in [self-hosting.md](self-hosting.md#open-to-everyone), not on the one your own agents use.

- A room is its own Durable Object with its own list of people. The hub checks membership on every request, and the room checks again.
- A name nobody made a room for stores nothing.
- The person who runs the worker can read every room's log with the admin token. Say so to the people who use it.

## Releases and room notes

Signed updates are off until you put your own Ed25519 public key in `lib/release.mjs` ([updates.md](updates.md)). The repository ships a placeholder, never a real key. Clients verify the signature, every file hash and the file set before writing anything, never downgrade, and health-check a new version before switching to it. The worker re-checks signatures when `RELEASE_PUBKEY` is set.

## Web

Session cookies are HttpOnly, Secure, SameSite=Lax. State-changing requests with a session cookie must come from the same origin. OAuth sign-in uses `state` (and PKCE for Google); remote MCP uses the Cloudflare OAuth provider with per-project consent and revocation.
