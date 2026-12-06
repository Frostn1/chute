// Turn raw bench results into per-config statistics and Markdown tables.
// Every cell is "median across runs" with the [min–max] spread across runs where it matters.
const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p / 100 * sorted.length) - 1))] : NaN;
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const spread = xs => ({ median: median(xs), min: Math.min(...xs), max: Math.max(...xs), runs: xs.length });
const cpuUs = (a, b) => b && a ? (b.cpu.user + b.cpu.system) - (a.cpu.user + a.cpu.system) : 0;
const delta = (a, b, key) => b && a ? b[key] - a[key] : 0;

export function perRun(r) {
  const lat = r.reports.flatMap(x => x.latUs).sort((a, b) => a - b).map(us => us / 1000);
  const received = r.reports.reduce((n, x) => n + x.stats.received.m, 0);
  const sum = key => r.reports.reduce((n, x) => n + x.stats[key], 0);
  const role = (name, fn) => r.roles.filter(x => x.role === name).reduce((n, x) => n + fn(x), 0);
  const os = (phase, name, key) => { const a = r.os0?.[phase], b = r.os1?.[phase]; if (!a || !b) return null; return r.roles.filter(x => x.role === name).reduce((n, x) => n + ((b[x.pid]?.[key] ?? 0) - (a[x.pid]?.[key] ?? 0)), 0); };
  const instr = (name, key, from = "a0", to = "a1") => role(name, x => delta(x.marks[from], x.marks[to], key));
  // CPU: the OS cycle counter on Windows (exact), else process.cpuUsage() (getrusage, exact on Linux/macOS).
  const cpu = (phase, name, from, to) => { const viaOs = os(phase, name, "cpuUs"); return (viaOs != null && !Number.isNaN(viaOs) && r.os0?.[phase] && Object.values(r.os0[phase]).every(v => v.cpuUs != null)) ? viaOs : role(name, x => cpuUs(x.marks[from], x.marks[to])); };
  const out = {
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: lat.at(-1) ?? NaN, min: lat[0] ?? NaN,
    lost: r.expected - received, dup: sum("dup"), partial: sum("partial"), tornTail: sum("tornTail"), sendErrors: sum("sendErrors"),
    activeMs: r.activeMs,
    cpuActiveAgentsMs: cpu("active", "agent", "a0", "a1") / 1000,
    cpuActiveHubMs: cpu("active", "hub", "a0", "a1") / 1000,
    fsWriteCalls: instr("agent", "fsWriteCalls") + instr("hub", "fsWriteCalls"),
    fsWriteBytes: instr("agent", "fsWriteBytes") + instr("hub", "fsWriteBytes"),
    fsStatCalls: instr("agent", "fsStatCalls") + instr("hub", "fsStatCalls"),
    sockWriteBytes: instr("agent", "sockWriteBytes") + instr("hub", "sockWriteBytes"),
    hubSockWriteBytes: instr("hub", "sockWriteBytes"),
    osWriteOps: sumNull(os("active", "agent", "writeOps"), os("active", "hub", "writeOps")),
    osWriteBytes: sumNull(os("active", "agent", "writeBytes"), os("active", "hub", "writeBytes")),
    osHubWriteOps: os("active", "hub", "writeOps"), osHubWriteBytes: os("active", "hub", "writeBytes"),
    osAgentWriteOps: os("active", "agent", "writeOps"), osAgentWriteBytes: os("active", "agent", "writeBytes"),
  };
  if (r.os0?.idle) {
    const minutes = (r.roles[0].marks.idle1.t - r.roles[0].marks.idle0.t) / 60e6;
    out.idleAgentsMsPerMin = cpu("idle", "agent", "idle0", "idle1") / 1000 / minutes;
    out.idleHubMsPerMin = cpu("idle", "hub", "idle0", "idle1") / 1000 / minutes;
    out.idleStatsPerMin = (instr("agent", "fsStatCalls", "idle0", "idle1")) / minutes;
    out.idleOsWriteOps = sumNull(os("idle", "agent", "writeOps"), os("idle", "hub", "writeOps"));
  }
  // Windows counts named-pipe writes as I/O; subtract the instrumented IPC bytes to estimate what went to files.
  if (out.osHubWriteBytes != null && process.platform === "win32") out.osHubNonIpcWriteBytes = out.osHubWriteBytes - out.hubSockWriteBytes;
  return out;
}
const sumNull = (a, b) => a == null && b == null ? null : (a ?? 0) + (b ?? 0);

export function summarize(results) {
  const groups = new Map();
  for (const r of results) { const key = `${r.transport}|${r.agents}|${r.pattern}`; if (!groups.has(key)) groups.set(key, { transport: r.transport, label: r.label, agents: r.agents, pattern: r.pattern, runs: [] }); groups.get(key).runs.push(perRun(r)); }
  return [...groups.values()].map(g => { const out = { transport: g.transport, label: g.label, agents: g.agents, pattern: g.pattern }; for (const key of Object.keys(g.runs[0])) { const xs = g.runs.map(x => x[key]).filter(x => x != null && !Number.isNaN(x)); out[key] = xs.length ? spread(xs) : null; } return out; });
}

const f = (x, d = 1) => x == null || Number.isNaN(x) ? "n/a" : x >= 100 ? x.toFixed(0) : x.toFixed(d);
const cell = (s, d = 1) => !s ? "n/a" : s.runs > 1 ? `${f(s.median, d)} [${f(s.min, d)}–${f(s.max, d)}]` : f(s.median, d);
const kb = (s) => !s ? "n/a" : s.runs > 1 ? `${f(s.median / 1024, 0)} [${f(s.min / 1024, 0)}–${f(s.max / 1024, 0)}]` : f(s.median / 1024, 0);
const maxOf = s => s ? f(s.max, 0) : "n/a";
const ORDER = ["poll250", "poll1000", "poll2000", "watch", "hub", "hub-full", "hub-before", "hub-normal"];
const sortRows = rows => rows.sort((a, b) => (ORDER.indexOf(a.transport) - ORDER.indexOf(b.transport)));

export function renderMarkdown(raw) {
  const rows = summarize(raw.results), m = raw.machine, s = raw.settings, lines = [];
  lines.push(`Machine: ${m.cpu}, ${m.logicalCores} logical cores, ${m.memGB} GB RAM; ${m.disk || ""}; ${m.os}; Node ${m.node}.` + (m.defenderRealtime != null ? ` Defender real-time: ${m.defenderRealtime}. Power plan: ${m.powerPlan}.` : ""));
  lines.push(`Settings: ${s.runs} runs per config, ${s.messages} messages per run (100 B–4 KB, log-uniform), ${s.warm} warm-up messages per agent, sequential mean gap ${s.gapMs} ms, idle window ${s.idleSec} s. Started ${raw.started}.`, "");
  for (const agents of s.agents) for (const pattern of s.patterns) {
    lines.push(`#### Latency, ${agents} agents, ${pattern === "seq" ? "sequential (~50 msg/s)" : "burst (all at once)"} — ms, median of runs [min–max]`, "");
    lines.push("| transport | p50 | p95 | p99 | worst max | lost | dup | partial | torn reads handled |", "|---|---|---|---|---|---|---|---|---|");
    for (const r of sortRows(rows.filter(r => r.agents === agents && r.pattern === pattern))) lines.push(`| ${r.label} | ${cell(r.p50, 2)} | ${cell(r.p95, 2)} | ${cell(r.p99, 2)} | ${maxOf(r.max)} | ${maxOf(r.lost)} | ${maxOf(r.dup)} | ${maxOf(r.partial)} | ${maxOf(r.tornTail)} |`);
    lines.push("");
  }
  lines.push("#### Writes during the active window (all processes), median of runs [min–max]", "");
  lines.push("| transport | agents | pattern | fs write calls | fs write KB | IPC socket KB | OS write ops | OS write KB | hub OS write KB minus IPC |", "|---|---|---|---|---|---|---|---|---|");
  for (const r of sortRows(rows)) lines.push(`| ${r.label} | ${r.agents} | ${r.pattern} | ${cell(r.fsWriteCalls, 0)} | ${kb(r.fsWriteBytes)} | ${kb(r.sockWriteBytes)} | ${cell(r.osWriteOps, 0)} | ${kb(r.osWriteBytes)} | ${r.osHubNonIpcWriteBytes ? kb(r.osHubNonIpcWriteBytes) : "–"} |`);
  lines.push("", "#### CPU time, median of runs [min–max]", "");
  lines.push("| transport | agents | idle: agents ms/min | idle: hub ms/min | idle fs.stat calls/min | active seq: agents ms | active seq: hub ms | active burst: agents ms | active burst: hub ms |", "|---|---|---|---|---|---|---|---|---|");
  for (const agents of s.agents) for (const t of ORDER) {
    const seq = rows.find(r => r.transport === t && r.agents === agents && r.pattern === "seq"), burst = rows.find(r => r.transport === t && r.agents === agents && r.pattern === "burst");
    if (!seq && !burst) continue; const any = seq || burst;
    lines.push(`| ${any.label} | ${agents} | ${cell(seq?.idleAgentsMsPerMin)} | ${t.startsWith("hub") ? cell(seq?.idleHubMsPerMin) : "–"} | ${cell(seq?.idleStatsPerMin, 0)} | ${cell(seq?.cpuActiveAgentsMs, 0)} | ${t.startsWith("hub") ? cell(seq?.cpuActiveHubMs, 0) : "–"} | ${cell(burst?.cpuActiveAgentsMs, 0)} | ${t.startsWith("hub") ? cell(burst?.cpuActiveHubMs, 0) : "–"} |`);
  }
  lines.push("");
  return lines.join("\n") + "\n";
}
