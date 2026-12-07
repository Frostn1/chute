# Chute updates and signed room notes

Signed launcher releases are optional. With the shipped placeholder public key, update checks are disabled. npm users update Chute through npm; the launcher and zip workflow is for teams that build and distribute their own releases.

## Configure signing

Generate your own Ed25519 key outside the repository:

```sh
npx -y chute-cli release keygen --out <path outside repo>
```

The command refuses to write inside the current directory or over an existing file, writes the private key with mode 0600, and prints the public key. Then:

1. Set `RELEASE_PUBLIC_KEY` in `lib/release.mjs` to the printed value, replacing the shipped placeholder `REPLACE_WITH_YOUR_PUBLIC_KEY` (`launcher/release.mjs` re-exports it).
2. Set the same value as the worker secret: `npx wrangler secret put RELEASE_PUBKEY`. The worker then rejects releases and notes not signed by your key.
3. Uncomment the `RELEASE_PUBKEY`-related R2 bucket (`RELEASES`) in `worker/wrangler.toml` and create it with `npx wrangler r2 bucket create chute-releases`.

Keep the private key offline and back it up: if it is lost, every client needs a new build with a new public key. This repository never ships a real key, and you should never commit yours. Clients cannot override the embedded public key at run time.

## Release layout and verification

The zip has a stable root launcher, `launcher/launcher.mjs`, its Ed25519 trust root in `launcher/release.mjs`, and the application under `app/`. The launcher never updates itself. Each application has a signed `release.json`. Downloads live in `<CHUTE_HOME>/versions/<version>/`; `.verified` is written last.

`state.json` records current, previous, and pending versions; channel and pin; rejected versions; quick-crash counters; the last health-check space and token-file path; and pending update or rollback reports. Writes are atomic.

Manifests sign the exact JSON payload string with Ed25519. Bundles are gzip-compressed JSON maps from safe POSIX relative paths to base64 bytes. Verification checks bundle size and hash, bounded decompression, path safety, exact file membership, and every file hash before writing.

Invalid signatures, unsafe paths, hash mismatches, missing files, failed health checks, and repeated quick crashes prevent execution and fall back to the previous or bundled app.

## Build and publish

```sh
npx -y chute-cli release build --version 1.2.0 --from staged-app --out dist
npx -y chute-cli release publish --host HOST --admin-token-file admin.txt \
  --key <private-key.pem> --version 1.2.0 --space team --from staged-app
npx -y chute-cli notes publish --host HOST --admin-token-file admin.txt \
  --key <private-key.pem> --space team --file notes.md --version 4
npx -y chute-cli notes show --space HOST/space/team --token-file member.txt
```

The publish flow uploads the bundle and release metadata, then selects a version for a space and channel. To undo selection, use `POST /admin/space/<s>/release` with `{"channel":"stable","version":"<v>"}`. Clients ignore versions not greater than the current one, so a release that passed health checks but is faulty requires a higher fixed version.

Room notes are separately typed signed payloads capped at 16,000 characters. They are available through MCP resources and tool results and may be delivered to runners as correction envelopes.

## Client controls

These apply when the client runs under the launcher (a build you distribute yourself), not to an npm install.

- `chute version` or `chute version --json` reports current, previous, pending, channel, pin, whether updates are enabled, bundled and launcher versions, and the last report.
- Disable checks with `{"updates":"off"}` in `~/.chute/config.json`, `CHUTE_UPDATES=off`, or `--no-update` on a command. The command then uses the bundled app.
- Pin an already installed, verified version with `{"pin":"1.3.1"}`, `CHUTE_PIN=1.3.1`, or `--pin 1.3.1`. Otherwise the bundled app runs.
- Select a channel with `{"channel":"beta"}` or `CHUTE_CHANNEL=beta`. A space has one release pointer per channel.

## Applying an update

Long-lived applications check on connection, on an `update` WebSocket frame, and every six hours. A new version installs as pending in the background and never restarts the running process.

On the next command start, the launcher runs `selftest` with a 30-second timeout. It imports every module, opens a direct WebSocket, waits for `hello`, sends `ping`, and requires `pong`. Success promotes the version to current. Failure marks it bad and keeps the previous version.

Only long-lived `mcp`, `run`, `hub`, and `worker` commands count quick crashes. Three nonzero exits within 20 seconds of start roll back to the previous version or bundled app. The first connection after an update, rollback, or rejection posts one `status` message to `*`.
