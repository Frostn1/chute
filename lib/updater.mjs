import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { atomicJson, pipeHome, readConfig } from "./creds.mjs";

const json = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
const tokenValue = (token, tokenFile) => token || (tokenFile ? readFileSync(resolve(tokenFile), "utf8").trim() : "");

export async function startUpdater({ space, token, tokenFile, bus }) {
  const launcherDir = process.env.HIVEWIRE_LAUNCHER_DIR;
  if (!launcherDir) return { onFrame() {}, close() {} };
  const config = await readConfig();
  if ((process.env.HIVEWIRE_UPDATES || config.updates) === "off" || process.env.HIVEWIRE_PIN || config.pin) return { onFrame() {}, close() {} };
  const release = await import(pathToFileURL(join(launcherDir, "release.mjs")));
  if (!release.RELEASE_PUBKEY_PEM) return { onFrame() {}, close() {} };
  const versions = join(pipeHome(), "versions"), stateFile = join(versions, "state.json"); mkdirSync(versions, { recursive: true });
  const save = state => atomicJson(stateFile, state);
  let stopped = false, running = false;
  const waitMe = async () => { for (let i = 0; i < 300 && !bus?.me && !stopped; i++) await new Promise(r => setTimeout(r, 50)); return bus?.me || "member"; };
  const report = async () => {
    const state = json(stateFile);
    if ((state.reports || []).some(item => !item.reported)) await waitMe();
    for (const item of state.reports || []) if (!item.reported && bus?.send) {
      const reason = String(item.reason || "").slice(0, 200), who = bus.me || "member", text = item.kind === "updated" ? `client ${who}: updated ${item.from} -> ${item.to}` : item.kind === "rejected" ? `client ${who}: rejected release ${item.to} (${reason})` : `client ${who}: rolled back ${item.from} -> ${item.to} (${reason})`;
      try { await bus.send({ to: "*", kind: "status", text }); item.reported = true; await save(state); } catch {}
    }
  };
  const check = async frame => {
    if (stopped || running || (frame?.channel && frame.channel !== (process.env.HIVEWIRE_CHANNEL || config.channel || "stable"))) return;
    running = true;
    try {
      const state = { current: null, previous: null, pending: null, channel: process.env.HIVEWIRE_CHANNEL || config.channel || "stable", bad: {}, crashes: {}, reports: [], ...json(stateFile) };
      state.health = { space, tokenFile: tokenFile ? resolve(tokenFile) : null }; await save(state);
      const auth = { Authorization: `Bearer ${tokenValue(token, tokenFile)}` }, base = space.replace(/\/$/, ""), response = await fetch(`${base}/release?channel=${encodeURIComponent(state.channel)}`, { headers: auth });
      if (response.status === 404) return; if (!response.ok) throw new Error(`release ${response.status}`);
      const { signed } = await response.json();
      const reject = async (version, error) => { const fresh = { ...state, ...json(stateFile) }; fresh.bad ||= {}; fresh.reports ||= []; if (!fresh.bad[version]) { fresh.bad[version] = `rejected: ${error.message}`; fresh.reports.push({ ts: Date.now(), kind: "rejected", from: current, to: version, reason: error.message, reported: false }); await save(fresh); void report(); } console.error(`pipe updater: rejected release ${version}: ${error.message}`); };
      let claimed = "?"; try { claimed = JSON.parse(signed?.payload || "{}").version || "?"; } catch {}
      const current = state.current || process.env.HIVEWIRE_APP_VERSION;
      let manifest; try { manifest = release.verifySigned(signed, { type: "release" }); } catch (error) { if (state.bad?.[claimed]) return; return await reject(claimed, error); }
      if (manifest.channel !== state.channel || manifest.min_launcher > 1 || release.compareVersions(manifest.version, current) <= 0 || state.bad?.[manifest.version] || state.pending === manifest.version) return;
      const blobResponse = await fetch(`${base}/release/blob/${manifest.bundle.sha256}`, { headers: auth }); if (!blobResponse.ok) throw new Error(`release blob ${blobResponse.status}`);
      let files; try { files = release.unpackBundle(Buffer.from(await blobResponse.arrayBuffer()), manifest); } catch (error) { return await reject(manifest.version, error); }
      const temp = join(versions, `${manifest.version}.tmp-${process.pid}`), final = join(versions, manifest.version);
      rmSync(temp, { recursive: true, force: true }); mkdirSync(temp, { recursive: true });
      for (const [path, data] of files) { const file = join(temp, ...path.split("/")); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); }
      writeFileSync(join(temp, "release.json"), JSON.stringify(signed)); writeFileSync(join(temp, ".verified"), `${Date.now()}\n`);
      if (!existsSync(final)) renameSync(temp, final); else rmSync(temp, { recursive: true, force: true });
      const fresh = { ...state, ...json(stateFile) }; fresh.pending = manifest.version; await save(fresh); console.error(`pipe updater: installed ${manifest.version} (applies on next start)`);
    } catch (error) { console.error(`pipe updater: ${String(error.message || error).replace(/\s+/g, " ")}`); }
    finally { running = false; }
  };
  await report(); void check(); const timer = setInterval(check, 6 * 60 * 60 * 1000); timer.unref?.();
  return { onFrame(frame) { if (frame.type === "update") void check(frame); }, close() { stopped = true; clearInterval(timer); } };
}
