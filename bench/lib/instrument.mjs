// Preloaded into every measured process with `node --import`.
// Counts what the process asks the OS to write, split into file-system calls (fs.*) and
// socket/pipe writes (net.Socket#write: the hub's named pipe / Unix socket IPC), and
// answers "mark" / "report" requests from the orchestrator over the Node IPC channel.
// The IPC channel itself is not counted: child_process writes it on its own pipe handle.
import fs from "node:fs";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

const counts = { fsWriteCalls: 0, fsWriteBytes: 0, fsReadCalls: 0, fsReadBytes: 0, fsStatCalls: 0, fsyncCalls: 0, sockWriteCalls: 0, sockWriteBytes: 0 };
let depth = 0;
const size = (data, encoding) => typeof data === "string" ? Buffer.byteLength(data, typeof encoding === "string" ? encoding : encoding?.encoding || "utf8") : data?.byteLength ?? 0;

function wrap(target, name, onCall) {
  const original = target[name]; if (typeof original !== "function") return;
  target[name] = function (...args) {
    if (depth === 0) onCall(args);
    depth++; try { return original.apply(this, args); } finally { depth--; }
  };
}
// Writes: count the bytes handed to the call. Reads: count calls, and bytes when the result is sync.
for (const name of ["writeFileSync", "appendFileSync"]) wrap(fs, name, a => { counts.fsWriteCalls++; counts.fsWriteBytes += size(a[1], a[2]); });
for (const name of ["writeFile", "appendFile"]) wrap(fs, name, a => { counts.fsWriteCalls++; counts.fsWriteBytes += size(a[1], a[2]); });
for (const name of ["writeSync", "write"]) wrap(fs, name, a => { counts.fsWriteCalls++; counts.fsWriteBytes += typeof a[1] === "string" ? Buffer.byteLength(a[1]) : (typeof a[3] === "number" ? a[3] : a[1]?.byteLength ?? 0); });
for (const name of ["writeFile", "appendFile"]) wrap(fs.promises, name, a => { counts.fsWriteCalls++; counts.fsWriteBytes += size(a[1], a[2]); });
for (const name of ["fsyncSync", "fdatasyncSync", "fsync", "fdatasync"]) wrap(fs, name, () => { counts.fsyncCalls++; });
for (const name of ["statSync", "fstatSync", "stat", "fstat"]) wrap(fs, name, () => { counts.fsStatCalls++; });
for (const name of ["readSync", "read", "readFileSync", "readFile"]) wrap(fs, name, () => { counts.fsReadCalls++; });
syncBuiltinESMExports();

const socketWrite = net.Socket.prototype.write;
net.Socket.prototype.write = function (data, encoding, cb) {
  // stdout/stderr are sockets too when piped; only count real IPC sockets.
  if (this !== process.stdout && this !== process.stderr) { counts.sockWriteCalls++; counts.sockWriteBytes += size(data, encoding); }
  return socketWrite.call(this, data, encoding, cb);
};

const snapshot = () => ({ t: Number(process.hrtime.bigint() / 1000n), cpu: process.cpuUsage(), mem: process.memoryUsage().rss, ...counts });
const marks = {};
globalThis.__bench = { counts, snapshot, marks };
if (process.send) {
  process.on("message", message => {
    if (message?.bench === "mark") { marks[message.label] = snapshot(); process.send({ bench: "marked", label: message.label, pid: process.pid }); }
    else if (message?.bench === "report-counters") process.send({ bench: "counters", pid: process.pid, marks });
  });
}
