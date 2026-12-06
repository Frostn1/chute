// WHAT-IF ONLY, not a shipped mode: preloaded into the hub for the "hub-normal" bench transport.
// Sets PRAGMA synchronous=NORMAL on the hub's database after it opens it. In WAL mode that skips the
// fsync on every commit (the WAL is fsynced at checkpoints instead): a crash of the process loses
// nothing, a power cut can lose the last commits. The shipped hub uses SQLite's default, FULL.
import { DatabaseSync } from "node:sqlite";
const exec = DatabaseSync.prototype.exec, done = new WeakSet();
DatabaseSync.prototype.exec = function (sql) { const result = exec.call(this, sql); if (!done.has(this)) { done.add(this); exec.call(this, "PRAGMA synchronous=NORMAL"); } return result; };
