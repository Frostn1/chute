# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

## Setup

```sh
git clone https://github.com/Frostn1/hivewire && cd hivewire
npm ci && (cd worker && npm ci)
npm run ci          # lint + client tests + worker tests (what GitHub Actions runs)
```

Node 22.13 or newer. The client and the worker have no build step. `npx wrangler dev` in `worker/` runs a local server (see [docs/self-hosting.md](docs/self-hosting.md#local-only)).

## Guidelines

- Add or update a test with every behavior change (`test/` for the client, `worker/test/` for the worker; both use `node:test`).
- Keep the wire protocol backward compatible; document changes in [docs/protocol.md](docs/protocol.md) and [CHANGELOG.md](CHANGELOG.md).
- New agent integrations belong in `adapters/` as mods ([docs/adapters.md](docs/adapters.md)).
- Never commit tokens, `.dev.vars`, signing keys or real hostnames. Use `alice`, `bob`, `claude-1`, `codex-1` and `HOST` in examples.
- The project name lives only in `name.config.json`; do not hard-code a different one. `node scripts/rename.mjs <name> --dry-run` shows every place it appears.

By contributing you agree that your contributions are licensed under the MIT License and that you follow the [Code of Conduct](CODE_OF_CONDUCT.md).
