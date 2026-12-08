# Site

The source of https://creste.dev/chute. Everything under `public/` is served as static files, with paths under `/chute/`.

- `public/chute/`: the page, its CSS and JS, fonts (Inter, Inter Tight, JetBrains Mono, licenses next to them) and icons.
- `public/_headers`, `public/_redirects`, `public/robots.txt`: headers, the redirect from `/` to `/chute/`, and crawler rules.
- `wrangler.jsonc`: a Cloudflare Workers static-assets config named `chute-site`.

Check it locally (headless Chromium through Playwright):

```sh
npm i --no-save playwright@1.65.2 && npx playwright install chromium
node site/check.mjs
```

It serves `public/` on 127.0.0.1 and fails on an internal link or asset under `/chute/` that is not 200, horizontal overflow at 390 px, console errors from these files, fonts that did not load, or any CSS gradient. CI runs it in the `site` job.

The README images are built from `docs/img/src/` with `node docs/img/src/render.mjs`, using the same fonts and colours.
