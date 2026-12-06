# Results: local hub vs file-based handoff

**Machine:** AMD Ryzen 7 9700X (8 cores / 16 threads), 31 GB RAM, Crucial P310 1 TB NVMe SSD (CT1000P310SSD8), Windows 11 Home 10.0.26200, power plan Balanced, Windows Defender real-time protection **on**. Node **v22.23.5**. The same machine as the earlier run (below).
**Run:** 2026-11-15, 07:24–08:15 UTC. 5 runs per config, 1,000 messages per run (100 B–4 KB), 2 and 4 agents, sequential (~50 msg/s) and burst. Config order shuffled per run. Same script, message sets, seeds and settings as the earlier run. Command: `node bench/run.mjs --before-root <checkout of aac1139>`, then `node bench/correctness.mjs` (what `npm run bench` runs, plus the before-the-fix rows). Method: [README.md](README.md).
**Background load:** the machine was not idle. The stress-test loops from the earlier run were gone, but several desktop applications, about 30 Claude Code processes and a Codex CLI were running; total CPU load was about 20% when the run started. This affects every transport alike.
**Raw data:** [results/2026-11-15T07-24-17-win32-node22.json](results/2026-11-15T07-24-17-win32-node22.json) (every run, every latency sample, every counter). Correctness: [results/2026-11-15T08-14-54-win32-node22-correctness.json](results/2026-11-15T08-14-54-win32-node22-correctness.json).

Cells show the median of 5 runs, with [min–max] across runs. Only claims that hold in every run are made in the summary.

**What changed in the hub** (between the earlier run and this one):

- Messages are group-committed: one SQLite transaction holds the id, the envelope, the inbox rows and acks of everything that arrived in one event-loop turn (at most 64 messages), instead of about four separate commits per message.
- A connected recipient gets the message pushed from memory before the transaction commits, so delivery no longer waits for the disk. The sender's `sent` confirmation, and the inbox row, come when the batch commits.
- The default is now `synchronous=NORMAL` (WAL). `{"hub":{"durability":"full"}}` or `HIVEWIRE_HUB_SYNC=full` keeps an fsync on every commit.
- Two unindexed table scans per message are gone (rate-limit lookup, reply-parent lookup), prepared statements are cached, and broadcast frames are serialized once.

The "before the fix" rows below were re-measured in this same session from a checkout of the previous commit (`aac1139`), so before and after ran under the same conditions. The earlier run's full results are kept at the end of this file.

## Summary

Two agents, sequential traffic at about 50 msg/s, 1,000 messages:

| | p50 | p95 | idle CPU, all processes | written per message |
|---|---|---|---|---|
| file + poll 2000 ms | 1012 ms | 1912 ms | 212 ms/min | 1.1 KB, 1 write |
| file + poll 1000 ms | 527 ms | 965 ms [957–978] | 206 ms/min | 1.1 KB, 1 write |
| file + poll 250 ms | 140 ms | 263 ms | 282 ms/min | 1.1 KB, 1 write |
| file + fs.watch | **0.53 ms** | **0.82 ms** [0.74–0.86] | **194 ms/min** | 1.1 KB, 1 write |
| **hub (new default: NORMAL, batched, deliver-first)** | 0.68 ms [0.65–0.76] | 1.26 ms [1.19–1.39] | 318 ms/min (agents 183 + hub 135) | ~43 KB to disk |
| hub, durability=full | 0.86 ms [0.65–1.22] | 4.72 ms [3.20–24.65] | 334 ms/min | ~43 KB to disk, fsynced |
| before the fix: hub (FULL, ~4 commits per message) | 11.5 ms [7.2–21.5] | 42 ms [22–1131] | 330 ms/min | ~41 KB to disk, fsynced |
| before the fix: what-if, NORMAL | 1.71 ms | 7.50 ms [6.88–9.92] | 352 ms/min | ~41 KB to disk |

Bursts (1,000 messages at once), p95:

| agents | fs.watch | poll 250 ms | poll 1000 ms | **hub (new default)** | hub, durability=full | before the fix: hub | before the fix: what-if NORMAL |
|---|---|---|---|---|---|---|---|
| 2 | 69 ms [64–89] | 198 ms | 442 ms | **95 ms** [88–104] | 127 ms [101–185] | 6.4 s [5.4–13.0] | 1.1 s |
| 4 | 91 ms [73–107] | 177 ms | 346 ms | **95 ms** [82–110] | 121 ms [104–138] | 6.6 s [5.8–15.5] | 0.93 s |

**What holds in every run:**

- **The fix cut the hub's latency 12–17× at p50 and 22–34× at p95 at 50 msg/s, and about 70× in bursts.** Two agents at 50 msg/s: p50 11.5 → 0.68 ms, p95 42 → 1.26 ms. Bursts: p95 6.4 s → 95 ms. The hub's own CPU for 1,000 sequential messages dropped from 2.7 s to 0.65 s, and for a burst from 2.1 s to 0.1 s.
- **fs.watch is still faster than the hub on raw latency, but the gap is now a fraction of a millisecond.** p50 0.53 vs 0.68 ms and p95 0.82 vs 1.26 ms with 2 agents (0.57 vs 0.72 and 0.84 vs 1.38 with 4). The slowest fs.watch run was faster than the fastest hub run, at both percentiles and both agent counts. In bursts fs.watch also had the lower median p95 (69 vs 95 ms with 2 agents, 91 vs 95 ms with 4), but there the ranges overlap.
- **The hub beats every poll loop, in every run and in both patterns.** Its worst sequential p95 was 1.53 ms; a 250 ms loop was never better than 250 ms. Its worst burst p95 was 110 ms, against at least 136 ms for a 250 ms loop.
- **With `durability=full` the hub is still far ahead of the old code**: p95 4.7 ms instead of 42 ms, bursts 127 ms instead of 6.4 s. Batching amortises the fsync, and delivery does not wait for it. The extra cost against the default is the fsync blocking the hub's event loop for ~2 ms at a time, which shows in the p95.
- **Files still write far less.** At 50 msg/s every message commits on its own, and a WAL commit writes whole 4 KB pages for the table and its indexes: about 43 KB per message, ~39× an appended line. In bursts the batches share pages: about 11 KB per message, ~10×.
- **Nothing was lost, duplicated or torn** in any of the 160 runs, for any transport.

**Durability, plainly.** The default (`synchronous=NORMAL` in WAL mode) loses nothing on a crash of the hub process: everything that was committed survives. A power cut or an OS crash can lose the last commits. `durability=full` fsyncs every commit, which survives a power cut, at the cost shown above. In both modes a message is in the recipient's inbox, and the sender gets `sent`, once its batch commits (at the end of the event-loop turn, or every 64 messages). If the hub dies after pushing a message but before the commit, the sender has no `sent` yet and resends with the same client id; the receiver recognises the id and does not deliver it twice, and its ack covers both copies. A test kills the hub in exactly that window (`test/hub.test.mjs`, "crash between delivery and commit loses nothing and duplicates nothing").

## Where files win

- **Raw latency with fs.watch:** about 0.15 ms lower p50 and 0.4–0.5 ms lower p95 than the hub. Bursts: lower median p95 too, with overlapping ranges.
- **Disk:** about 39× fewer bytes at a steady rate, about 10× in bursts.
- **Idle CPU:** fs.watch needs no extra process. The hub adds one Node process that idles at about 135 ms of CPU per minute.
- **Simplicity and debuggability:** `cat inbox.jsonl` shows you everything. There is no daemon, no socket and no database.

## Where the hub wins

- **No lost updates.** Real setups often keep one STATUS.md that agents edit in place. In-place edits lost up to 996 of 1,000 updates (next section). The hub never has two writers on one file. Appending to files is safe; editing a shared one is not.
- **No polling, and far below any poll loop.** See the summary.
- **Acks and replay.** A receiver that restarts gets its unacked messages again, in order. Files have none of this unless you build it.
- **One protocol for local and cloud.** Messages for agents on other machines queue in the same log and go out in order.

## Shared STATUS.md under concurrency (`correctness.mjs`)

Four writer processes make 250 updates each to one file while a reader reads the whole file in a loop. There were 3 runs per mode, and the table shows the worst run:

| mode | runs | updates | lost (worst run) | duplicated | corrupt lines | writer errors (retried) | reader: torn views / reads | reader: file shrank | wall ms (median) |
|---|---|---|---|---|---|---|---|---|---|
| append | 3 | 1000 | 0 | 0 | 0 | 0 | 0 / 38350 | 0 | 65 |
| rmw | 3 | 1000 | 996 | 0 | 0 | 0 | 5 / 41250 | 2361 | 1641 |
| rmw-rename | 3 | 1000 | 23 | 0 | 0 | 2679 | 0 / 52800 | 185 | 15568 |
| rmw-lock | 3 | 1000 | 0 | 0 | 0 | 0 | 243 / 39900 | 523 | 11005 |

- **append** (one `O_APPEND` write per line) is safe, and it is what the latency benchmark uses.
- **rmw** (read the file, add a line, write it back) is what an agent's Edit or Write tool does to a shared status file. It lost **996 of 1,000** updates in the worst run (991 in the earlier run), and the reader saw truncated files.
- **rmw-rename** (write a temp file, rename it over the original) still lost 23 updates; renaming over a file another process has open fails on Windows (EPERM) and was retried about 2,700 times.
- **rmw-lock** (an exclusive lock file) lost nothing but was about 7× slower than plain rmw, and a reader that does not take the lock still saw torn and truncated views.

## Full tables

#### Latency, 2 agents, sequential (~50 msg/s) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 140 [139–140] | 263 [250–263] | 265 [264–265] | 266 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 527 [495–528] | 965 [957–978] | 1008 [1004–1285] | 1472 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 1012 [1011–1025] | 1912 [1902–1922] | 1992 [1977–2000] | 2014 | 0 | 0 | 0 | 0 |
| file + fs.watch | 0.53 [0.50–0.58] | 0.82 [0.74–0.86] | 1.10 [0.96–1.53] | 82 | 0 | 0 | 0 | 0 |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 0.68 [0.65–0.76] | 1.26 [1.19–1.39] | 1.66 [1.50–2.61] | 141 | 0 | 0 | 0 | 0 |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 0.86 [0.65–1.22] | 4.72 [3.20–24.65] | 6.28 [4.39–263] | 366 | 0 | 0 | 0 | 0 |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 11.48 [7.23–21.48] | 42.45 [22.41–1131] | 74.37 [42.57–1522] | 1710 | 0 | 0 | 0 | 0 |
| before the fix: what-if hub with synchronous=NORMAL | 1.71 [1.50–2.07] | 7.50 [6.88–9.92] | 11.82 [9.59–17.55] | 26 | 0 | 0 | 0 | 0 |

#### Latency, 2 agents, burst (all at once) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 168 [94.31–213] | 198 [136–259] | 201 [142–263] | 265 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 326 [117–527] | 442 [308–554] | 448 [311–557] | 1009 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 1357 [1247–1541] | 1387 [1285–1569] | 1390 [1289–1572] | 1573 | 0 | 0 | 0 | 0 |
| file + fs.watch | 37.90 [34.42–49.81] | 69.40 [63.72–89.14] | 72.54 [67.27–92.59] | 94 | 0 | 0 | 0 | 0 |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 88.72 [36.05–99.62] | 95.35 [87.93–104] | 95.36 [88.03–104] | 104 | 0 | 0 | 0 | 0 |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 114 [57.39–184] | 127 [101–185] | 127 [101–186] | 186 | 0 | 0 | 0 | 0 |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 3994 [2301–7196] | 6386 [5372–13026] | 6386 [5372–13027] | 13027 | 0 | 0 | 0 | 0 |
| before the fix: what-if hub with synchronous=NORMAL | 1118 [1064–1798] | 1120 [1066–1800] | 1120 [1066–1801] | 1801 | 0 | 0 | 0 | 0 |

#### Latency, 4 agents, sequential (~50 msg/s) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 140 [139–141] | 262 [251–263] | 264 [263–265] | 271 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 527 [497–528] | 963 [960–977] | 1008 [1003–1009] | 1013 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 1021 [1010–1024] | 1903 [1892–1936] | 1992 [1986–1999] | 2017 | 0 | 0 | 0 | 0 |
| file + fs.watch | 0.57 [0.55–0.61] | 0.84 [0.78–0.96] | 1.05 [0.96–1.51] | 44 | 0 | 0 | 0 | 0 |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 0.72 [0.67–0.80] | 1.38 [1.21–1.53] | 1.78 [1.57–1.93] | 105 | 0 | 0 | 0 | 0 |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 0.81 [0.75–0.88] | 3.56 [3.19–23.79] | 4.50 [3.94–132] | 368 | 0 | 0 | 0 | 0 |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 8.92 [7.03–18.98] | 30.58 [20.73–818] | 58.45 [31.23–1052] | 1253 | 0 | 0 | 0 | 0 |
| before the fix: what-if hub with synchronous=NORMAL | 1.69 [1.39–1.84] | 7.54 [6.62–8.38] | 12.68 [10.28–15.46] | 500 | 0 | 0 | 0 | 0 |

#### Latency, 4 agents, burst (all at once) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 130 [109–151] | 177 [151–245] | 191 [159–256] | 268 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 305 [185–396] | 346 [251–442] | 349 [261–449] | 450 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 1340 [1098–1389] | 1386 [1184–1428] | 1393 [1204–1440] | 1442 | 0 | 0 | 0 | 0 |
| file + fs.watch | 50.98 [38.85–56.95] | 91.44 [72.78–107] | 95.35 [76.50–111] | 113 | 0 | 0 | 0 | 0 |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 59.41 [50.24–101] | 95.33 [82.31–110] | 95.50 [82.59–110] | 110 | 0 | 0 | 0 | 0 |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 118 [55.69–134] | 121 [104–138] | 122 [104–138] | 138 | 0 | 0 | 0 | 0 |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 3697 [3386–10262] | 6570 [5805–15540] | 6570 [5806–15540] | 15540 | 0 | 0 | 0 | 0 |
| before the fix: what-if hub with synchronous=NORMAL | 900 [185–1010] | 929 [839–1015] | 930 [840–1015] | 1015 | 0 | 0 | 0 | 0 |

#### Writes during the active window (all processes), median of runs [min–max]

| transport | agents | pattern | fs write calls | fs write KB | IPC socket KB | OS write ops | OS write KB | hub OS write KB minus IPC |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 250 ms | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 250 ms | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 250 ms | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 1000 ms | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 1000 ms | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 1000 ms | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 1000 ms | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 2000 ms | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 2000 ms | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 2000 ms | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 2000 ms | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + fs.watch | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + fs.watch | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + fs.watch | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + fs.watch | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 4 | burst | 0 [0–0] | 0 [0–0] | 8276 [8256–8279] | 5409 [3513–7265] | 20013 [16181–23936] | 11734 [7905–15657] |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 2 | burst | 0 [0–0] | 0 [0–0] | 5499 [5430–5499] | 4714 [3580–7091] | 16262 [13872–21135] | 10832 [8373–15705] |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 2 | seq | 0 [0–0] | 0 [0–0] | 5499 [5499–5499] | 26636 [26264–26729] | 48854 [48142–49063] | 43354 [42643–43564] |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 4 | seq | 0 [0–0] | 0 [0–0] | 8323 [8323–8323] | 30552 [30346–30804] | 52608 [52057–53183] | 44284 [43733–44859] |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 4 | burst | 0 [0–0] | 0 [0–0] | 8250 [8250–8323] | 5261 [3756–6189] | 19881 [16665–21634] | 11630 [8341–13384] |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 4 | seq | 0 [0–0] | 0 [0–0] | 8323 [8323–8323] | 30491 [29621–30529] | 52408 [51319–52647] | 44084 [42995–44323] |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 2 | burst | 0 [0–0] | 0 [0–0] | 5430 [5430–5499] | 5161 [3762–7392] | 17336 [14153–21676] | 11905 [8722–16245] |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 2 | seq | 0 [0–0] | 0 [0–0] | 5499 [5499–5499] | 26459 [25807–26657] | 48624 [48028–49076] | 43125 [42529–43576] |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 4 | burst | 0 [0–0] | 0 [0–0] | 8083 [8082–8104] | 19910 [19824–20094] | 50260 [50099–50650] | 42177 [42016–42566] |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 4 | seq | 0 [0–0] | 0 [0–0] | 8104 [8103–8104] | 28734 [26327–29190] | 50236 [49458–50449] | 42132 [41354–42345] |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 2 | seq | 0 [0–0] | 0 [0–0] | 5368 [5368–5368] | 25124 [23774–25583] | 46822 [46730–46979] | 41455 [41362–41611] |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 2 | burst | 0 [0–0] | 0 [0–0] | 5298 [5298–5298] | 19065 [18980–19245] | 45719 [45565–46069] | 40420 [40266–40770] |
| before the fix: what-if hub with synchronous=NORMAL | 2 | seq | 0 [0–0] | 0 [0–0] | 5368 [5367–5368] | 25877 [25848–25926] | 46806 [46706–46875] | 41438 [41338–41507] |
| before the fix: what-if hub with synchronous=NORMAL | 2 | burst | 0 [0–0] | 0 [0–0] | 5299 [5299–5299] | 19713 [19646–19801] | 47106 [46973–47283] | 41807 [41674–41984] |
| before the fix: what-if hub with synchronous=NORMAL | 4 | burst | 0 [0–0] | 0 [0–0] | 8056 [8031–8104] | 19909 [19854–19974] | 50260 [50171–50448] | 42156 [42140–42392] |
| before the fix: what-if hub with synchronous=NORMAL | 4 | seq | 0 [0–0] | 0 [0–0] | 8104 [8104–8104] | 29734 [29549–29757] | 50095 [49470–50179] | 41991 [41366–42075] |

#### CPU time, median of runs [min–max]

| transport | agents | idle: agents ms/min | idle: hub ms/min | idle fs.stat calls/min | active seq: agents ms | active seq: hub ms | active burst: agents ms | active burst: hub ms |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 2 | 282 [267–300] | – | 455 [449–457] | 529 [500–555] | – | 143 [135–207] | – |
| file + poll 1000 ms | 2 | 206 [203–227] | – | 116 [116–118] | 488 [468–509] | – | 147 [131–212] | – |
| file + poll 2000 ms | 2 | 212 [200–230] | – | 58 [58–59] | 513 [485–530] | – | 143 [139–188] | – |
| file + fs.watch | 2 | 194 [163–208] | – | 0 [0–0] | 642 [624–723] | – | 151 [143–188] | – |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 2 | 183 [171–203] | 135 [124–148] | 0 [0–0] | 575 [520–606] | 650 [602–711] | 33 [33–38] | 105 [95–117] |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 2 | 199 [170–229] | 135 [100–155] | 0 [0–0] | 679 [527–791] | 1011 [797–1136] | 34 [32–39] | 105 [96–132] |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 2 | 192 [176–204] | 138 [129–150] | 0 [0–0] | 559 [459–721] | 2690 [2172–3389] | 38 [32–78] | 2085 [1758–3832] |
| before the fix: what-if hub with synchronous=NORMAL | 2 | 202 [189–229] | 150 [132–156] | 0 [0–0] | 563 [512–683] | 2032 [1748–2450] | 33 [29–45] | 1084 [1072–1702] |
| file + poll 250 ms | 4 | 516 [482–565] | – | 901 [898–912] | 599 [579–681] | – | 269 [242–298] | – |
| file + poll 1000 ms | 4 | 422 [400–440] | – | 232 [230–235] | 579 [553–585] | – | 274 [256–312] | – |
| file + poll 2000 ms | 4 | 367 [349–408] | – | 116 [115–117] | 558 [544–563] | – | 250 [203–319] | – |
| file + fs.watch | 4 | 367 [358–423] | – | 0 [0–0] | 779 [752–816] | – | 272 [218–307] | – |
| hub (default: synchronous=NORMAL, batched, deliver-first) | 4 | 373 [345–391] | 138 [122–157] | 0 [0–0] | 851 [792–994] | 713 [635–785] | 46 [42–62] | 111 [101–131] |
| hub, durability=full (synchronous=FULL, batched, deliver-first) | 4 | 393 [378–426] | 140 [134–144] | 0 [0–0] | 1028 [950–1117] | 1012 [958–1124] | 46 [41–55] | 113 [101–126] |
| before the fix: hub (synchronous=FULL, ~4 commits per message) | 4 | 391 [373–427] | 148 [129–190] | 0 [0–0] | 894 [800–1021] | 2311 [1937–2592] | 88 [48–127] | 1796 [1578–2056] |
| before the fix: what-if hub with synchronous=NORMAL | 4 | 419 [360–447] | 160 [139–192] | 0 [0–0] | 970 [838–1018] | 1872 [1649–1940] | 43 [42–48] | 916 [844–1015] |


Notes on the tables:

- **"OS write KB"** is the Windows per-process I/O counter, which also counts named-pipe IPC. **"hub OS write KB minus IPC"** subtracts the instrumented socket bytes, which leaves what the hub wrote to its files. **"fs write"** counts are instrumented and cannot see SQLite, which writes from native code.
- **CPU** comes from `QueryProcessCycleTime`, converted with a calibrated 3745 cycles/µs. Idle is measured over 10 s with no messages, and agents are summed.
- **Bench members are registered as non-agent members**, so the hub's 6-messages-per-10-s guard for agents does not reject bench traffic. Everything else is the shipped code path.
- **The "before the fix" rows** run the hub and the client (`lib/bus.mjs`) from a checkout of `aac1139`; the what-if row adds the `whatif-sync-normal.mjs` preload to that old code. The new rows run the current code. The file rows use the same, unchanged code as in the earlier run.
- **Tails (p99, worst max) are wide for every transport** on this loaded machine: fs.watch had a worst single message at 82 ms, the new hub at 141 ms. Medians and p95 across runs are the numbers to rely on.

## Before the fix: the earlier run (2026-11-15, 05:48–06:28 UTC)

These are the results that were published before the hub change, unchanged. "hub (shipped)" there is the code now labelled "before the fix".


**Machine:** AMD Ryzen 7 9700X (8 cores / 16 threads), 31 GB RAM, Crucial P310 1 TB NVMe SSD (CT1000P310SSD8), Windows 11 Home 10.0.26200, power plan Balanced, Windows Defender real-time protection **on**. Node **v22.23.5**.
**Run:** 2026-11-15, 05:48–06:28 UTC. 5 runs per config, 1,000 messages per run (100 B–4 KB), 2 and 4 agents, sequential (~50 msg/s) and burst. Config order shuffled per run. Command: `npm run bench`. Method: [README.md](README.md).
**Background load:** the machine was not idle. Unrelated stress-test shell loops were keeping about 6 of the 16 hardware threads busy for the whole run. This affects every transport alike, and it is part of why the spread columns matter.

### Summary

Two agents, sequential traffic at about 50 msg/s, 1,000 messages:

| | p50 | p95 | idle CPU, all processes | written per message |
|---|---|---|---|---|
| file + poll 2000 ms | 997 ms | 1912 ms | 220 ms/min | 1.1 KB, 1 write |
| file + poll 1000 ms | 500 ms | 976 ms [952–994] | 233 ms/min | 1.1 KB, 1 write |
| file + poll 250 ms | 139 ms | 251 ms | 281 ms/min | 1.1 KB, 1 write |
| file + fs.watch | **0.63 ms** | **1.2 ms** [0.75–24] | **209 ms/min** | 1.1 KB, 1 write |
| **hub (shipped)** | 10.8 ms [7.8–17] | 62 ms [24–596] | 358 ms/min (agents 212 + hub 146) | ~41 KB to disk, fsynced |
| what-if: hub, synchronous=NORMAL (not shipped) | 2.4 ms | 12 ms [7.6–14] | 335 ms/min | ~41 KB to disk |

**What holds in every run:**

- **The hub beats polling for normal traffic.** At 50 msg/s its p95 was at most 596 ms in the worst run, and 62 ms in the median run. A 1 s poll loop was never better than 952 ms, and a 250 ms loop never better than 250 ms. With the hub the receiver gets a push over a named pipe, and nothing polls.
- **fs.watch beats the hub on latency.** p50 0.6 ms vs 11 ms, p95 1.2 ms vs 62 ms, with 2 and with 4 agents.
- **Files beat the hub on bursts.** 1,000 messages at once: fs.watch p95 103 ms, poll 250 ms p95 144 ms, hub p95 9.5 s (6.2–41 s). The hub is limited by fsync: about four fsynced SQLite commits per message (id counter, envelope, inbox row, ack), at about 2.2 ms each on this SSD.
- **Files write far less.** One append is about 1.1 KB and one write call. The hub writes about 41 KB per message to its SQLite WAL and database: about 37× the bytes, with an fsync on every commit. Those writes are what make it durable (below).
- **Nothing was lost, duplicated or torn** in any of the 120 runs, for any transport, including four agents with three concurrent writers per inbox. Single `O_APPEND` writes of up to 4 KB were atomic here, and an offset-tracking reader never saw a partial line.

**What the hub's disk writes buy.** The hub stores every message, every inbox row and every ack in SQLite (WAL mode, `synchronous=FULL`, the SQLite default). A receiver that restarts gets its unacked messages again, in order. A power cut loses nothing that was acknowledged as sent. Plain appended files without fsync survive a process crash but not necessarily a power cut, and an in-memory read offset is lost on restart. So "in memory" would be false. The hub is a **local process instead of shared files**: it pushes messages to the receiver and keeps a durable log on disk.

**The what-if row** shows where the hub's latency goes. The same code with `synchronous=NORMAL`, which fsyncs only at checkpoints, has a p50 of 2.4 ms and a p95 of 12 ms. It still writes the same bytes. That mode is **not shipped**. In WAL mode it keeps the database consistent and loses nothing on a process crash, but a power cut can drop the last commits.

### Where files win

- **Latency with fs.watch:** about 17× lower p50 than the shipped hub, and 50× lower p95.
- **Burst throughput:** the hub's fsync-per-commit caps it at roughly 100–160 messages per second here.
- **Disk:** about 37× fewer bytes. The OS counted about 25× fewer write calls, though the hub's count includes its pipe IPC.
- **Idle CPU:** fs.watch needs no extra process. The hub adds one Node process, which idles at about 146 ms of CPU per minute (an idle Node process on this machine costs about 100 ms/min by the cycle counter). Polling every 250 ms costs only about 70 ms/min more than fs.watch for two agents, so idle polling is cheap. Its real cost is latency.
- **Active CPU:** for 1,000 sequential messages, files used 0.5–0.8 s of CPU in total, the hub 3.6 s (2.9 s of it in the hub's SQLite work).
- **Simplicity and debuggability:** `cat inbox.jsonl` shows you everything. There is no daemon, no socket and no database.

### Where the hub wins

- **No polling, and far below any poll loop in latency.** See the summary.
- **Durability, acks and replay.** See above. Files have none of these unless you build them.
- **Safe for shared status files.** Real setups often keep one STATUS.md that agents edit in place. That breaks under concurrency (next section). The hub never shares a file between writers.
- **One protocol for local and cloud.** Messages for agents on other machines queue in the same log and go out in order.

### Shared STATUS.md under concurrency (`correctness.mjs`)

Four writer processes make 250 updates each to one file while a reader reads the whole file in a loop. There were 3 runs per mode, and the table shows the worst run:

| mode | runs | updates | lost (worst run) | duplicated | corrupt lines | writer errors (retried) | reader: torn views / reads | reader: file shrank | wall ms (median) |
|---|---|---|---|---|---|---|---|---|---|
| append | 3 | 1000 | 0 | 0 | 0 | 0 | 0 / 25650 | 0 | 108 |
| rmw | 3 | 1000 | 991 | 0 | 0 | 0 | 11 / 35300 | 2285 | 2133 |
| rmw-rename | 3 | 1000 | 42 | 0 | 0 | 3088 | 0 / 39498 | 0 | 19645 |
| rmw-lock | 3 | 1000 | 0 | 0 | 0 | 0 | 245 / 32350 | 520 | 13794 |

- **append** (one `O_APPEND` write per line) is safe, and it is what the latency benchmark uses.
- **rmw** (read the file, add a line, write the file back) is what an agent's Edit or Write tool does to a shared status file. It lost **991 of 1,000** updates in the worst run, and the reader saw truncated files.
- **rmw-rename** (write a temp file, rename it over the original) never showed a torn file, but it still lost 42 updates. On Windows, renaming over a file that another process has open fails (EPERM), and it was retried about 3,000 times.
- **rmw-lock** (an exclusive lock file around read-modify-write) lost nothing, but it was about 6× slower than plain rmw. A reader that does not take the lock still saw torn and truncated views.

### Full tables

##### Latency, 2 agents, sequential (~50 msg/s) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 139 [128–140] | 251 [250–378] | 266 [265–782] | 2303 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 500 [481–513] | 976 [952–994] | 1010 [1004–1117] | 1226 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 997 [994–1009] | 1912 [1897–1930] | 1994 [1976–2001] | 2015 | 0 | 0 | 0 | 0 |
| file + fs.watch | 0.63 [0.52–0.68] | 1.23 [0.75–23.60] | 2.06 [0.98–70.62] | 180 | 0 | 0 | 0 | 0 |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 10.79 [7.81–17.25] | 61.54 [23.82–596] | 112 [40.49–983] | 1175 | 0 | 0 | 0 | 0 |
| what-if: hub with synchronous=NORMAL (not shipped) | 2.36 [1.68–2.68] | 12.40 [7.64–13.58] | 23.61 [11.44–452] | 553 | 0 | 0 | 0 | 0 |

##### Latency, 2 agents, burst (all at once) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 107 [70.28–183] | 144 [124–248] | 252 [135–257] | 260 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 227 [107–285] | 267 [164–337] | 271 [173–344] | 345 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 1312 [1067–1350] | 1353 [1135–1390] | 1357 [1140–1396] | 1398 | 0 | 0 | 0 | 0 |
| file + fs.watch | 54.47 [37.59–79.43] | 103 [80.33–141] | 109 [84.22–146] | 149 | 0 | 0 | 0 | 0 |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 3883 [2320–12613] | 9513 [6168–40914] | 9513 [6168–40914] | 40914 | 0 | 0 | 0 | 0 |
| what-if: hub with synchronous=NORMAL (not shipped) | 1782 [1255–2531] | 2531 [1255–4069] | 2531 [1255–4069] | 4069 | 0 | 0 | 0 | 0 |

##### Latency, 4 agents, sequential (~50 msg/s) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 140 [137–140] | 262 [250–433] | 267 [265–692] | 944 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 512 [500–515] | 967 [954–981] | 1011 [1008–1012] | 1015 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 996 [979–1011] | 1908 [1883–1930] | 1995 [1992–2004] | 2131 | 0 | 0 | 0 | 0 |
| file + fs.watch | 0.73 [0.56–0.82] | 1.37 [0.79–149] | 3.89 [0.97–367] | 1019 | 0 | 0 | 0 | 0 |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 10.48 [9.74–14.53] | 72.85 [33.27–291] | 110 [47.61–1012] | 1294 | 0 | 0 | 0 | 0 |
| what-if: hub with synchronous=NORMAL (not shipped) | 2.02 [1.51–2.21] | 12.22 [6.63–12522] | 24.79 [10.80–13459] | 13840 | 0 | 0 | 0 | 0 |

##### Latency, 4 agents, burst (all at once) — ms, median of runs [min–max]

| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 142 [74.38–185] | 239 [129–273] | 253 [135–346] | 477 | 0 | 0 | 0 | 0 |
| file + poll 1000 ms | 311 [110–678] | 359 [199–721] | 380 [334–1002] | 1010 | 0 | 0 | 0 | 0 |
| file + poll 2000 ms | 1171 [612–1313] | 1244 [727–1361] | 1261 [1195–1367] | 1368 | 0 | 0 | 0 | 0 |
| file + fs.watch | 57.89 [48.13–80.24] | 115 [90.38–149] | 122 [94.66–159] | 164 | 0 | 0 | 0 | 0 |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 4013 [3282–22013] | 7596 [6291–22018] | 7596 [6291–22019] | 22020 | 0 | 0 | 0 | 0 |
| what-if: hub with synchronous=NORMAL (not shipped) | 1666 [1021–1926] | 1672 [1025–1932] | 1673 [1025–1932] | 1932 | 0 | 0 | 0 | 0 |

##### Writes during the active window (all processes), median of runs [min–max]

| transport | agents | pattern | fs write calls | fs write KB | IPC socket KB | OS write ops | OS write KB | hub OS write KB minus IPC |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 250 ms | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 250 ms | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 250 ms | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 1000 ms | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 1000 ms | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 1000 ms | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 1000 ms | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 2000 ms | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 2000 ms | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + poll 2000 ms | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + poll 2000 ms | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + fs.watch | 2 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + fs.watch | 2 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1006 [1006–1006] | 1114 [1114–1114] | 0 [0–0] |
| file + fs.watch | 4 | seq | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| file + fs.watch | 4 | burst | 1000 [1000–1000] | 1114 [1114–1114] | 0 [0–0] | 1012 [1012–1012] | 1115 [1115–1115] | 0 [0–0] |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 4 | burst | 0 [0–0] | 0 [0–0] | 8056 [8030–8104] | 19904 [19703–20050] | 50256 [49691–50561] | 42200 [41660–42457] |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 2 | burst | 0 [0–0] | 0 [0–0] | 5298 [5298–5298] | 19068 [18834–19208] | 45757 [45287–46031] | 40459 [39988–40732] |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 2 | seq | 0 [0–0] | 0 [0–0] | 5368 [5367–5368] | 24964 [24479–25409] | 46605 [46500–46943] | 41237 [41132–41575] |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 4 | seq | 0 [0–0] | 0 [0–0] | 8104 [8104–8104] | 28364 [27722–28597] | 50191 [49534–50239] | 42087 [41430–42135] |
| what-if: hub with synchronous=NORMAL (not shipped) | 4 | burst | 0 [0–0] | 0 [0–0] | 8030 [7985–8056] | 19824 [19728–19953] | 50126 [49874–50404] | 42070 [41843–42414] |
| what-if: hub with synchronous=NORMAL (not shipped) | 4 | seq | 0 [0–0] | 0 [0–0] | 8104 [8104–8104] | 29546 [26032–29620] | 49393 [49329–50192] | 41289 [41225–42087] |
| what-if: hub with synchronous=NORMAL (not shipped) | 2 | burst | 0 [0–0] | 0 [0–0] | 5299 [5298–5299] | 19707 [19676–19762] | 47102 [47029–47211] | 41803 [41731–41912] |
| what-if: hub with synchronous=NORMAL (not shipped) | 2 | seq | 0 [0–0] | 0 [0–0] | 5368 [5368–5368] | 25743 [25688–25797] | 46657 [46641–46673] | 41289 [41273–41306] |

##### CPU time, median of runs [min–max]

| transport | agents | idle: agents ms/min | idle: hub ms/min | idle fs.stat calls/min | active seq: agents ms | active seq: hub ms | active burst: agents ms | active burst: hub ms |
|---|---|---|---|---|---|---|---|---|
| file + poll 250 ms | 2 | 281 [168–322] | – | 451 [223–454] | 523 [486–631] | – | 236 [177–272] | – |
| file + poll 1000 ms | 2 | 233 [208–248] | – | 115 [114–116] | 527 [488–585] | – | 207 [182–237] | – |
| file + poll 2000 ms | 2 | 220 [198–226] | – | 58 [57–58] | 533 [491–590] | – | 213 [155–260] | – |
| file + fs.watch | 2 | 209 [179–221] | – | 0 [0–0] | 760 [656–806] | – | 225 [172–249] | – |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 2 | 212 [175–237] | 146 [144–184] | 0 [0–0] | 692 [681–886] | 2896 [2676–4233] | 67 [33–92] | 2324 [1915–3966] |
| what-if: hub with synchronous=NORMAL (not shipped) | 2 | 203 [189–227] | 132 [130–177] | 0 [0–0] | 774 [588–806] | 2854 [1915–3144] | 39 [35–57] | 1476 [1264–2465] |
| file + poll 250 ms | 4 | 550 [489–596] | – | 909 [881–916] | 620 [614–734] | – | 329 [283–358] | – |
| file + poll 1000 ms | 4 | 416 [394–467] | – | 229 [229–233] | 609 [537–658] | – | 308 [296–337] | – |
| file + poll 2000 ms | 4 | 380 [337–417] | – | 114 [113–116] | 565 [536–663] | – | 317 [309–338] | – |
| file + fs.watch | 4 | 418 [355–425] | – | 0 [0–0] | 855 [780–952] | – | 308 [279–332] | – |
| hub (shipped default: SQLite WAL, synchronous=FULL) | 4 | 433 [418–443] | 169 [99.4–184] | 0 [0–0] | 1213 [1145–1281] | 3321 [2548–3949] | 126 [50–157] | 2153 [1732–3202] |
| what-if: hub with synchronous=NORMAL (not shipped) | 4 | 399 [354–440] | 140 [127–161] | 0 [0–0] | 1056 [720–1224] | 1862 [1710–2621] | 68 [51–70] | 1670 [1022–1802] |


Notes on the tables:

- **"OS write KB"** is the Windows per-process I/O counter, which also counts named-pipe IPC. **"hub OS write KB minus IPC"** subtracts the instrumented socket bytes, which leaves what the hub wrote to its files. **"fs write"** counts are instrumented and cannot see SQLite, which writes from native code.
- **CPU** comes from `QueryProcessCycleTime`, converted with a calibrated 3714 cycles/µs. That calibration includes a few ms of IPC, so CPU times may read about 2% high, equally for every transport. Idle is measured over 10 s with no messages, and agents are summed.
- **Bench members are registered as non-agent members**, so the hub's 6-messages-per-10-s guard for agents does not reject bench traffic. Everything else is the shipped code path.
- **The tail spread (p99 / worst max) is wide for every transport.** On this loaded machine single stalls of hundreds of ms happened everywhere: fs.watch had a worst message at 1,019 ms, and the what-if hub one run at 12.5 s. Medians and p95 across runs are the numbers to rely on.
