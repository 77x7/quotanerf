// Renders public/og.png (1200x630), the social card for og:image and twitter:image.
// Run with `pnpm --filter @quotanerf/web og` after changing the copy, fonts or mark.
// Uses the system Chrome so no Playwright browser download is needed.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const asset = (path) => readFile(new URL(path, import.meta.url));
// Fonts are inlined as data URLs because a page built with setContent cannot load file:// fonts.
const font = async (path) => `url(data:font/woff2;base64,${(await asset(path)).toString("base64")}) format("woff2")`;
const icon = (await asset("./public/proto-brand/quotanerf-icon.svg")).toString("utf8");

// Step line of a weekly limit that holds, then drops. Points are [x, y] in the chart's 440x220 box.
const held = [[0, 40], [120, 40], [120, 52], [250, 52]];
const cut = [[250, 52], [250, 150], [440, 150]];
const line = (points) => points.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y}`).join(" ");

const html = /* html */ `<!doctype html>
<html><head><style>
  @font-face { font-family: Unica; font-weight: 400; src: ${await font("./public/fonts/unica-core.woff2")}; }
  @font-face { font-family: Unica; font-weight: 500; src: ${await font("./public/fonts/unica-medium-core.woff2")}; }
  @font-face { font-family: Adapter; font-weight: 400; src: ${await font("./public/fonts/adapter-core.woff2")}; }
  * { margin: 0; box-sizing: border-box; }
  body { width: 1200px; height: 630px; background: #fff; color: oklch(0.1 0 0); font-family: Unica, sans-serif;
         -webkit-font-smoothing: antialiased; }
  .card { position: relative; width: 100%; height: 100%; padding: 72px 80px; }
  .brand { display: flex; align-items: center; gap: 14px; font-size: 34px; font-weight: 500; letter-spacing: -0.01em; }
  .brand svg { width: 42px; height: 42px; }
  h1 { position: absolute; left: 80px; top: 210px; width: 560px; font-size: 54px; line-height: 1.08;
       font-weight: 500; letter-spacing: -0.022em; text-wrap: balance; }
  .url { position: absolute; left: 80px; bottom: 72px; font-family: Adapter, monospace; font-size: 22px;
         color: oklch(0.41 0 0); }
  .chart { position: absolute; right: 80px; top: 190px; width: 440px; }
  .chart svg { display: block; overflow: visible; }
  .axis { display: flex; justify-content: space-between; margin-top: 18px; padding-top: 14px;
          border-top: 1px solid oklch(0.1 0 0 / 0.22); font-family: Adapter, monospace; font-size: 18px;
          color: oklch(0.49 0 0); }
  .label { font-family: Adapter, monospace; font-size: 20px; }
</style></head><body><div class="card">
  <div class="brand">${icon}QuotaNerf</div>
  <h1>Did Claude Code, Codex or Antigravity quietly cut your limits?</h1>
  <div class="url">quotanerf.micr.dev</div>
  <div class="chart">
    <svg width="440" height="220" viewBox="0 0 440 220">
      <path d="${line(held)}" fill="none" stroke="oklch(0.1 0 0)" stroke-width="3" />
      <path d="${line(cut)}" fill="none" stroke="oklch(0.525 0.205 27.5)" stroke-width="3" />
      <circle cx="440" cy="150" r="6" fill="oklch(0.525 0.205 27.5)" />
      <text x="440" y="196" text-anchor="end" class="label" fill="oklch(0.525 0.205 27.5)">Limit cut</text>
      <text x="0" y="20" class="label" fill="oklch(0.41 0 0)">Weekly limit</text>
    </svg>
    <div class="axis"><span>Oct</span><span>Nov</span><span>Dec</span></div>
  </div>
</div></body></html>`;

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.setContent(html);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: fileURLToPath(new URL("./public/og.png", import.meta.url)) });
await browser.close();
