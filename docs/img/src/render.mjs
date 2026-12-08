// Renders the README images from the HTML in this folder, headless.
// usage: node docs/img/src/render.mjs   (CHECK_CHANNEL=chrome uses the installed Chrome)
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
const here = new URL("./", import.meta.url);
const jobs = [ // [source, output, width, height or 0 for full page, scale]
  ["header.html", "../readme-header.png", 1000, 400, 2],
  ["room.html", "../room.png", 1000, 0, 2],
  ["how.html", "../how-it-works.png", 1000, 1060, 2],
  ["footer.html", "../footer.png", 1000, 240, 2],
  ["social.html", "../../../.github/social-preview.png", 1280, 640, 1],
];
const browser = await chromium.launch({ channel: process.env.CHECK_CHANNEL || undefined });
for (const [src, out, width, height, scale] of jobs) {
  const page = await browser.newPage({ viewport: { width, height: height || 400 }, deviceScaleFactor: scale });
  await page.goto(new URL(src, here).href);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: fileURLToPath(new URL(out, here)), fullPage: !height });
  console.log("wrote", out.replace(/^(\.\.\/)+/, ""));
  await page.close();
}
await browser.close();
