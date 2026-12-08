// Mechanical check of the static site: serves site/public on 127.0.0.1 and loads /chute/ headless.
// Fails on: an internal link or asset under /chute/ that is not 200, horizontal overflow at 390 px,
// console errors from our own files, fonts not loaded, any CSS gradient.
// usage: node site/check.mjs   (CHECK_CHANNEL=chrome uses the installed Chrome instead of Playwright's)
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("public/", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain", ".md": "text/markdown" };

// Like the Workers assets "auto-trailing-slash" mode: /chute/ serves chute/index.html.
const server = createServer(async (req, res) => {
  let p = normalize(join(root, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!p.startsWith(normalize(root))) return res.writeHead(403).end();
  try {
    if ((await stat(p)).isDirectory()) p = join(p, "index.html");
    const body = await readFile(p);
    res.writeHead(200, { "content-type": types[extname(p)] || "application/octet-stream" }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const fail = [];
const browser = await chromium.launch({ channel: process.env.CHECK_CHANNEL || undefined });
for (const width of [1280, 390]) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.on("console", m => { if (m.type() === "error" && (m.location().url || "").startsWith(origin)) fail.push(`${width}px console: ${m.text()}`); });
  page.on("pageerror", e => fail.push(`${width}px page error: ${e.message}`));
  page.on("response", r => { if (r.url().startsWith(origin) && r.status() !== 200) fail.push(`${width}px ${r.status()} ${r.url().slice(origin.length)}`); });
  await page.goto(`${origin}/chute/`, { waitUntil: "networkidle" });

  const r = await page.evaluate(async () => {
    await document.fonts.ready;
    const loaded = [...document.fonts].filter(f => f.status === "loaded").map(f => f.family.replace(/"/g, ""));
    const urls = [...document.querySelectorAll("a[href],link[href],script[src],img[src],source[src],video[src]")]
      .map(e => new URL(e.getAttribute("href") ?? e.getAttribute("src"), location.href))
      .filter(u => u.origin === location.origin).map(u => u.pathname);
    const gradients = [...document.querySelectorAll("*")].flatMap(e => [getComputedStyle(e), getComputedStyle(e, "::before"), getComputedStyle(e, "::after")]
      .filter(s => /gradient\(/.test(s.backgroundImage + s.borderImageSource + s.maskImage)).map(() => e.tagName.toLowerCase() + (e.className ? "." + e.className : "")));
    const sheets = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules].map(r => r.cssText); } catch { return []; } }).filter(t => /gradient\(/.test(t));
    return { loaded, urls, gradients, sheets, sw: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), vw: innerWidth };
  });

  for (const fam of ["Inter", "Inter Tight", "JetBrains Mono"]) if (!r.loaded.includes(fam)) fail.push(`${width}px font not loaded: ${fam}`);
  if (r.sw > r.vw) fail.push(`${width}px horizontal overflow: ${r.sw} > ${r.vw}`);
  for (const g of new Set([...r.gradients, ...r.sheets])) fail.push(`${width}px gradient: ${g.slice(0, 120)}`);
  if (width === 1280) for (const path of new Set(r.urls.filter(p => p.startsWith("/chute/")))) {
    const res = await page.request.get(origin + path, { maxRedirects: 0 });
    if (res.status() !== 200) fail.push(`link ${res.status()} ${path}`);
  }
  await page.close();
}
await browser.close();
server.close();

if (fail.length) { console.error([...new Set(fail)].join("\n")); process.exit(1); }
console.log("site check passed: links, assets, fonts, no overflow at 390 px, no gradients, no console errors");
