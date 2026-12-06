import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import create, { manifest } from "../adapters/gemini.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup(extra = {}) {
  const emitted = [];
  const logs = [];
  const ctx = {
    brief: "BRIEF", cwd: path.resolve(here, ".."),
    options: { cmd: `node "${path.join(here, "mock-acp-agent.mjs")}"`, ...extra },
    emit: text => emitted.push(text), log: (kind, data) => logs.push({ kind, data }),
    format: env => `[pipe #${env.id} ${env.kind} from ${env.from} to you]\n${env.text}`
  };
  return { mod: create(ctx), emitted, logs };
}

test("gemini ACP queues, cancels, grants permission, and emits directives", async t => {
  assert.deepEqual(manifest, { name: "gemini", version: "1.0.0", provider: "google", needs: ["gemini"] });
  const { mod, emitted } = setup();
  t.after(() => mod.stop());
  await mod.start();
  assert.equal(mod.status().prompts, 1);
  await delay(450);
  assert.match(emitted.join(""), /BRIEF/);

  await mod.deliver({ id: 1, kind: "msg", from: "manager", text: "SLOW" });
  const queuedAt = Date.now();
  const queued = mod.deliver({ id: 2, kind: "msg", from: "manager", text: "after slow" });
  assert.equal(mod.status().queued, 1);
  await queued;
  assert.ok(Date.now() - queuedAt >= 2500);
  await delay(350);
  assert.match(emitted.join(""), /after slow/);

  await mod.deliver({ id: 3, kind: "msg", from: "manager", text: "SLOW again" });
  const correctedAt = Date.now();
  await mod.deliver({ id: 4, kind: "correction", from: "manager", text: "fix now" });
  assert.ok(Date.now() - correctedAt < 1500);
  await delay(450);
  assert.match(emitted.join(""), /interrupted by this correction/);

  await mod.deliver({ id: 5, kind: "question", from: "manager", text: "TOOL" });
  await delay(450);
  const output = emitted.join("");
  assert.match(output, /optionId.*allow/);
  assert.match(output, /@manager answer #5: mock got it/);
});
