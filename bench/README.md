# Benchmark: local hub vs file-based handoff

How fast and how expensive is it for agents on one machine to pass messages through the
hivewire local hub, compared with what agent setups do today: append to a shared file and poll it, or watch it?

```sh
npm ci
npm run bench          # full run, about 50 minutes; writes bench/results/<stamp>-*.json and .md
npm run bench:quick    # smoke run, a few minutes
```

Requires Node 22.13 or newer. No network: the hub runs offline (its cloud URL points at a closed port).
Results from a full run on a labelled machine are in [RESULTS.md](RESULTS.md); the raw JSON is in [results/](results/).

## What is compared

| Transport | What it is |
|---|---|
| `poll250`, `poll1000`, `poll2000` | One inbox file per agent. The sender appends one JSON line with a single `O_APPEND` write (`fs.appendFileSync`, the same as `echo ... >> inbox`). The receiver calls `fs.stat` every N ms and, when the file grew, reads only the new bytes from its saved offset and consumes complete lines only. |
| `watch` | The same files, but the receiver reacts to `fs.watch` events instead of polling. This is the best a file approach can do: event-driven, no polling. |
| `hub` | The current hub with its default `synchronous=NORMAL`, batched commits, and deliver-before-persist behavior. |
| `hub-full` | The current hub with `HIVEWIRE_HUB_SYNC=full`: `synchronous=FULL`, with the same batching and deliver-before-persist behavior. |
| `hub-before` | The pre-fix hub and client code supplied by `--before-root DIR`: `synchronous=FULL` and about four commits per message. |
| `hub-normal` | The pre-fix code supplied by `--before-root DIR`, with the existing `whatif-sync-normal.mjs` preload. |

`hub-before` and `hub-normal` require `--before-root DIR`, which must point to a full checkout of the old code. When
that option is present they are included in a full run; quick mode still selects only current-code transports.

**Why 250 / 1000 / 2000 ms.** 1000 ms is the classic default: GNU `tail -f` sleeps 1 s between checks when it cannot use
inotify, and "check the inbox every second" is the usual hand-written loop. 250 ms is the aggressive end that people
pick when 1 s feels slow (chokidar's own polling defaults are 100 ms and 300 ms). 2000 ms is the cheap end for loops
that try to keep idle CPU down. Node's `fs.watchFile` defaults to 5007 ms, slower still.

## Workload

- **Message set:** 1,000 messages per run, sizes log-uniform between 100 B and 4 KB, text built from ordinary agent
  traffic (status lines, paths, test output, diffs). Seeded, so every transport sends byte-identical messages.
- **2 agents:** messages alternate between the two directions. **4 agents:** each agent sends to random others, so
  every inbox has three concurrent writers.
- **Sequential:** each message goes out at its scheduled time, with exponential gaps averaging 20 ms (about 50 msg/s
  in total). Random gaps avoid phase-locking with a poll interval.
- **Burst:** every sender writes all of its messages as fast as it can.
- **Warm-up:** 20 messages per agent before measuring. **Runs:** 5 per config, in a different (seeded) order each run so
  drift on the machine does not favour one transport.

## What is measured

- **Latency:** the sender stamps `process.hrtime` (a system-wide monotonic clock on Windows, Linux and macOS) into the
  message. The receiver computes the delta after it has read, parsed and hash-checked the complete message.
- **Correctness:** every message carries a hash of its text. The receiver counts lost (never arrived before a drain
  timeout), duplicated and partial (failed parse or hash) messages, and how many times its read ended in the middle of a
  line (a torn read that it handled by waiting for the rest).
- **Writes, two ways:**
  - *Instrumented* (`lib/instrument.mjs`, preloaded into every measured process): bytes and calls passed to `fs.write*` /
    `fs.append*`, and bytes written to sockets / named pipes (the hub's IPC). This cannot see SQLite, which writes from
    native code.
  - *OS counters* (`lib/oscounters.mjs`): on Windows, `Win32_Process` `WriteOperationCount` / `WriteTransferCount`. These
    count every write call the process makes, including named-pipe IPC. So for the hub the report also shows
    "OS write KB minus IPC": the OS count minus the instrumented socket bytes, which is what went to its files (the SQLite
    WAL and database, and the hub log). On Linux, `/proc/<pid>/io` `write_bytes`, which is storage only.
- **CPU:** on Windows, `QueryProcessCycleTime` per process, converted to time with a cycle rate calibrated at start-up
  (`process.cpuUsage()` on Windows only moves in 15.6 ms ticks, too coarse for idle CPU). On Linux and macOS,
  `process.cpuUsage()`. Reported for the active window, and for a 10 s idle window with no messages, scaled to ms per
  minute. The idle window is where polling costs something that event-driven delivery does not.

## Fairness notes

- The hub's guard limits agents to 6 messages per 10 s (20 per minute) to stop runaway loops. The bench registers its
  members as non-agent members, so that guard does not reject the traffic; everything else is the shipped code path.
  With the guard on, the hub would reject most of a 1,000-message burst by design.
- The bench writes the member rows straight into the hub database as verified, because there is no cloud to verify
  tokens against. The hub still tries to reach its (closed) cloud URL in the background with backoff, as it would on a
  machine that is offline; that cost is in its idle CPU.
- The file baselines do not `fsync`. That is what real setups do, and it means a power cut can lose the last messages;
  a process crash cannot. The hub's default (`synchronous=NORMAL`) has the same trade-off for its committed data; `hub-full`
  and the before-the-fix rows fsync every commit, which survives a power cut.
- Shared-file read-modify-write (STATUS.md edited in place) is tested separately by `correctness.mjs`: four writers and a
  reader, with plain writes, write-temp-and-rename, and an exclusive lock file.
- Antivirus (Windows Defender real-time scanning) and other load on the machine affect both sides; RESULTS.md states
  what was running.

## Files

```
bench/run.mjs                    orchestrator: configs, runs, OS counters, writes results/*.json and *.md
bench/correctness.mjs            shared-file concurrency test (append, read-modify-write, rename, lock file)
bench/lib/agent.mjs              one agent: file (poll or watch) or hub transport
bench/lib/instrument.mjs         preload: counts fs and socket writes, CPU marks
bench/lib/oscounters.mjs         Windows CIM + cycle counter, Linux /proc
bench/lib/messages.mjs           seeded message set
bench/lib/report.mjs             statistics and Markdown tables
bench/lib/whatif-sync-normal.mjs what-if preload for hub-normal (not a shipped mode)
```

Options: `--runs N --messages N --agents 2,4 --patterns seq,burst --transports poll250,poll1000,poll2000,watch,hub,hub-full,hub-before,hub-normal --before-root DIR --idle-sec N --warm N --gap-ms N --seed N --out DIR`.
