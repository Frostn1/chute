# Team task: a Chute room vs a shared STATUS.md

Three headless Claude Code agents (`claude -p --model sonnet`): a manager, `agent-1`, and two workers, `agent-2` and `agent-3`. They start together in a fresh git repo. The task: add `slugify` and `truncate` to `src/text.js` with tests and a README section, then make one commit. The manager assigns one function to each worker, waits for both to report done, runs the tests and commits.

The two arms use the same prompts except for one sentence:

- **STATUS.md**: "Coordinate through STATUS.md in the repo root: write your plan/claims/status there and read it to see others'." No MCP servers.
- **Chute**: "Coordinate through the Chute room (the pipe_* tools): post your plan/claims/status there and read it to see others'." The Chute MCP server only, on a private local room per run.

Both arms run with `--strict-mcp-config --setting-sources project,local --no-session-persistence`, the same allowed tools, a $1.50 budget per agent, and a 10 minute kill per agent. A run passes the check when `npm test` passes, both functions are exported, the tests and README cover both, and the commit contains both.

Script: [tokens-vs-file.mjs](tokens-vs-file.mjs). Data: [results/2026-12-07-team-task.json](results/2026-12-07-team-task.json) (every run, per-agent exit codes and times; agent output text is left out).

## Results

20 runs, 10 per arm, in 4 sets on 2026-12-06 and 2026-12-07, arm order alternated (A B B A A B, and one B A pair).

| | Chute room | Shared STATUS.md |
|---|---|---|
| runs | 10 | 10 |
| passed the check | 10 | 6 |
| manager hit the 10 minute kill | 0 | 4 |
| wall time, all runs | 25 to 36 s | 30 s to 601 s |
| wall time, median | 33 s | 275 s |

What happened in the STATUS.md runs that went wrong:

- In all 4 timeouts, a worker wrote "waiting" or "ready" to STATUS.md and exited before the manager had assigned it anything. Nothing told it when the assignment appeared. The manager then waited for a report that never came, until the kill.
- In one passing run (332 s), both workers exited the same way and the manager wrote both functions itself after about 5 minutes. It passes the check, but it was not team work.
- The STATUS.md runs that went well (30 to 69 s) were about as fast as the Chute runs.

In every Chute run both workers reported writing their assigned function. `pipe_inbox` can wait up to 60 s for the next message, and the manager's assignment arrives as a message. In the 2026-12-06 Chute runs the room carried 5 to 6 messages and 2 claims per run.

## Caveats

- n = 10 per arm, one task, one model (Sonnet), one Windows 11 machine. This is not a general result about multi-agent work.
- The difference comes mostly from one failure mode: an agent that is waiting has no way to be woken by a file. A STATUS.md prompt that tells workers to poll the file until they are assigned might close much of the gap; that was not tested.
- The runs used two builds of Chute from 2026-12-06 and 2026-12-07 (before the 0.1.0 release; the 2026-12-06 runs predate the rename from Hivewire).
- Token use and cost are recorded by the script but are not reported here: the difference was small, one STATUS.md run was cut off by the kill and undercounted, and about 95% of tokens in both arms were cache reads.
