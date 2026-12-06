#!/usr/bin/env node
// Correctness of shared-file handoff under concurrency: what goes wrong, and what locking fixes.
// Four writer processes and one reader process hit one shared file at full speed.
//   append        each writer appends one line per update with a single O_APPEND write (`echo >> file`)
//   rmw           STATUS.md style: read the whole file, add a line, write the whole file back (what an
//                 agent's Edit/Write tool does to a shared status file)
//   rmw-rename    the same, but write to a temp file and rename over the original (atomic replace)
//   rmw-lock      the same as rmw, inside an exclusive lock file (open "wx"; the usual lockfile recipe)
// The reader reads the whole file in a loop and counts torn views: a last line without its newline,
// a line that is not a whole record, or a file that got shorter than one it already saw.
// Usage: node bench/correctness.mjs [--updates N] [--bytes N] [--out DIR]
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2), opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RECORD = /^w(\d) (\d+) [a-z]+$/;

if (process.env.BENCH_ROLE) {
  const { mode, file, name, updates, bytes } = JSON.parse(process.env.BENCH_ROLE);
  const out = { name, errors: 0, retries: 0, lockWaitMs: 0, torn: 0, shrank: 0, badLines: 0, reads: 0 };
  const line = k => `${name} ${k} ${"x".repeat(Math.max(1, bytes - name.length - String(k).length - 3))}\n`;
  if (name === "reader") {
    let maxLines = 0; const end = Date.now() + 60_000;
    process.on("message", () => { process.send(out); process.exit(0); });
    const loop = () => {
      for (let i = 0; i < 50 && Date.now() < end; i++) {
        let text; try { text = fs.readFileSync(file, "utf8"); } catch { out.errors++; continue; }
        out.reads++;
        const lines = text.split("\n"), last = lines.pop();
        if (last !== "") out.torn++;
        for (const l of lines) if (!RECORD.test(l)) out.badLines++;
        if (lines.length < maxLines && mode !== "append") out.shrank++;
        maxLines = Math.max(maxLines, lines.length);
      }
      setImmediate(loop);
    };
    loop();
  } else {
    process.once("message", () => {
      for (let k = 0; k < updates; k++) {
        for (;;) {
          try {
            if (mode === "append") fs.appendFileSync(file, line(k));
            else if (mode === "rmw") fs.writeFileSync(file, fs.readFileSync(file, "utf8") + line(k));
            else if (mode === "rmw-rename") { const tmp = `${file}.${name}.tmp`; fs.writeFileSync(tmp, fs.readFileSync(file, "utf8") + line(k)); fs.renameSync(tmp, file); }
            else if (mode === "rmw-lock") {
              const lock = file + ".lock", t0 = Date.now(); let fd;
              for (;;) { try { fd = fs.openSync(lock, "wx"); break; } catch (e) { if (e.code !== "EEXIST" && e.code !== "EPERM") throw e; sleepSync(1); } }
              out.lockWaitMs += Date.now() - t0;
              try { fs.writeFileSync(file, fs.readFileSync(file, "utf8") + line(k)); } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
            }
            break;
          } catch { out.errors++; out.retries++; if (out.retries > 100_000) break; sleepSync(1); } // e.g. EPERM/EBUSY on Windows while another process has the file open
        }
      }
      process.send(out); setTimeout(() => process.exit(0), 20);
    });
  }
} else {
  const updates = Number(opt("updates", 250)), bytes = Number(opt("bytes", 200)), outDir = path.resolve(opt("out", path.join(here, "results")));
  const modes = ["append", "rmw", "rmw-rename", "rmw-lock"], results = [];
  for (const mode of modes) for (let run = 1; run <= 3; run++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivewire-correct-")), file = path.join(dir, "STATUS.md");
    fs.writeFileSync(file, "");
    const spawnRole = name => fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, BENCH_ROLE: JSON.stringify({ mode, file, name, updates, bytes }) }, stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
    const reader = spawnRole("reader"), writers = ["w1", "w2", "w3", "w4"].map(spawnRole);
    await new Promise(r => setTimeout(r, 500));
    const t0 = Date.now();
    const done = Promise.all(writers.map(w => new Promise(r => w.once("message", r))));
    for (const w of writers) w.send("go");
    const wr = await done; const ms = Date.now() - t0;
    const rd = await new Promise(r => { reader.once("message", r); reader.send("stop"); });
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean), keys = new Set(), expected = updates * writers.length;
    let bad = 0, dup = 0; for (const l of lines) { const m = RECORD.exec(l); if (!m) { bad++; continue; } const k = `${m[1]}:${m[2]}`; if (keys.has(k)) dup++; keys.add(k); }
    results.push({ mode, run, expected, kept: keys.size, lost: expected - keys.size, dup, corruptLines: bad, writerErrors: wr.reduce((n, w) => n + w.errors, 0), lockWaitMs: wr.reduce((n, w) => n + w.lockWaitMs, 0), ms, reads: rd.reads, tornReads: rd.torn, shrankReads: rd.shrank, badLinesSeen: rd.badLines });
    console.log(JSON.stringify(results.at(-1)));
    for (const c of [reader, ...writers]) if (c.exitCode == null) c.kill();
    for (let i = 0; i < 20; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise(r => setTimeout(r, 250)); } }
  }
  const rows = ["| mode | runs | updates | lost (worst run) | duplicated | corrupt lines | writer errors (retried) | reader: torn views / reads | reader: file shrank | wall ms (median) |", "|---|---|---|---|---|---|---|---|---|---|"];
  const med = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  for (const mode of modes) { const rs = results.filter(r => r.mode === mode); rows.push(`| ${mode} | ${rs.length} | ${rs[0].expected} | ${Math.max(...rs.map(r => r.lost))} | ${Math.max(...rs.map(r => r.dup))} | ${Math.max(...rs.map(r => r.corruptLines))} | ${Math.max(...rs.map(r => r.writerErrors))} | ${Math.max(...rs.map(r => r.tornReads))} / ${med(rs.map(r => r.reads))} | ${Math.max(...rs.map(r => r.shrankReads))} | ${med(rs.map(r => r.ms))} |`); }
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19), base = path.join(outDir, `${stamp}-${process.platform}-node${process.versions.node.split(".")[0]}-correctness`);
  fs.writeFileSync(base + ".json", JSON.stringify({ node: process.version, platform: process.platform, os: `${os.type()} ${os.release()}`, updates, bytes, writers: 4, results }) + "\n");
  fs.writeFileSync(base + ".md", rows.join("\n") + "\n");
  console.log("\n" + rows.join("\n"));
}
