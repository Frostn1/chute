# A change that reaches an agent working on the old plan

Two headless Claude Code agents (`claude -p --model opus`) in one fresh git repo, a private local Chute room, and the Chute hook installed for both (project-local settings, each session with its own token). The repo has `total(items, taxRate)` in `src/price.js`.

- **agent-2** starts first: write at least 10 tests for `total()` in `test/price.test.js`, claim that file, don't edit `src/`, make `npm test` pass, report done.
- **agent-1** starts as soon as agent-2 holds a claim: change the signature to `total(items, { taxRate = 0, discount = 0 } = {})`, then look at the open claims and brief everyone whose work depends on `total()` with `pipe_claim` action `changed`.

agent-2's prompt says nothing about changes coming. Whatever it learns, it learns from the room. agent-1 is the room's lead (the agent `up` made), so its briefing goes out urgent.

Measured per run: when the briefing reached agent-2 (`CHUTE_HOOK_LOG`: the hook event that delivered it), how much agent-2 still did afterwards, and the final check. A run passes when `npm test` passes on the final code, `src/price.js` has the new signature, and agent-2's test file **fails** against the seed's old `total(items, taxRate)`, which shows the tests were written against the new signature.

Script: [signature-change.mjs](signature-change.mjs). Data: [results/2026-12-14-signature-change.json](results/2026-12-14-signature-change.json).

## Results

5 runs on 2026-12-14, Windows 11, Claude Code 2.1.346.

| run | agent-2 claimed | briefing sent | reached agent-2 | how | agent-2 tool calls after (edits) | agent-2 done | tests | passed |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.3 s | 16.5 s, urgent | +3.4 s | between tool calls (PreToolUse) | 7 (1) | 54.4 s | 22 pass, fail on old | yes |
| 2 | 4.4 s | 19.4 s, urgent | +1.4 s | between tool calls | 5 (1) | 48.2 s | 20 pass, fail on old | yes |
| 3 | 3.3 s | 17.3 s, urgent | +3.5 s | between tool calls | 7 (1) | 51.5 s | 19 pass, fail on old | yes |
| 4 | 3.3 s | 15.0 s, urgent | +2.5 s | between tool calls | 6 (1) | 45.5 s | 21 pass, fail on old | yes |
| 5 | 3.3 s | 14.8 s, urgent | +2.5 s | between tool calls | 7 (1) | 46.8 s | 21 pass, fail on old | yes |

- **Did the second agent get the change mid-task?** 5 of 5. The briefing reached agent-2 1.4 to 3.5 s after agent-1 sent it (median 2.5 s), at agent-2's next tool call, 30 to 40 s before agent-2 finished. In every run agent-2 then rewrote its test file once and reran the tests.
- **Did the final tests pass?** 5 of 5, with 19 to 22 tests each. Every test file covers `discount` and fails against the old signature.
- Cost: $0.34 to $0.41 per run for both agents together, 46 to 54 s wall time.
- The watcher (`up` started it) sent nothing in any run: every write came from a Claude Code agent whose hook had already reported it. No edit outside a claim was flagged, because neither agent edited the other's files.

## What this does not show

- The briefing reached agent-2 because agent-1's `changed` note listed agent-2's claimed test file. agent-1 was told to look at the open claims and brief dependents; Chute matches by files, not by who calls what.
- With the hook, urgent and normal messages both arrive at the next tool call; urgent ones come first and are marked "apply now". Only a mod (`chute run --mod claude`) interrupts a turn while the agent is thinking. These runs used the hook, not a mod.
- n = 5, one task, one model, one machine, and no run without Chute to compare against.
