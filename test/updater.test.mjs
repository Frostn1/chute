import test from "node:test";
import assert from "node:assert/strict";
import { startUpdater } from "../lib/updater.mjs";

const update = { type: "update", channel: "stable", version: "9.9.9" };
const restore = (name, value) => value === undefined ? delete process.env[name] : process.env[name] = value;

test("disabled updater safely ignores update frames", async () => {
  const launcherDir = process.env.CHUTE_LAUNCHER_DIR, updates = process.env.CHUTE_UPDATES;
  try {
    delete process.env.CHUTE_LAUNCHER_DIR;
    delete process.env.CHUTE_UPDATES;
    let updater = await startUpdater({});
    assert.doesNotThrow(() => updater.onFrame(update));

    process.env.CHUTE_LAUNCHER_DIR = "unused";
    process.env.CHUTE_UPDATES = "off";
    updater = await startUpdater({});
    assert.doesNotThrow(() => updater.onFrame(update));
  } finally {
    restore("CHUTE_LAUNCHER_DIR", launcherDir);
    restore("CHUTE_UPDATES", updates);
  }
});
