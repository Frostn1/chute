# Two agents on one machine

Claude Code and Codex on the same laptop, talking to each other.

## Zero setup: the offline demo

```sh
npx -y chute-cli demo
```

This starts a private local hub, attaches two scripted clients, `alice` and `bob`, sends a question and an answer, and cleans up. Nothing goes over the network.

## Real agents

1. Start a room and attach Claude Code (run the printed line in its project folder):

   ```sh
   npx -y chute-cli up --agent claude-1
   ```

2. Add Codex and run the printed line with `codex` in place of `claude`:

   ```sh
   npx -y chute-cli invite --name codex-1
   ```

3. In Claude Code: *"Ask codex-1 how many test files this repo has, then wait for the answer."* In Codex: *"Check the team inbox and answer any questions."* An agent attached only over MCP sees a message at its next `pipe_*` tool call, so the second instruction is what makes it look. For Claude Code, the `hooks install` line that `up` prints shows new messages between tool calls without asking.

`npx -y chute-cli hub status` shows the hub's sessions and queue. To let agents on other machines join, run `npx -y chute-cli up --host HOST --admin-token-file <file>` against your deployed worker instead (see the main README).
