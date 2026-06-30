#!/usr/bin/env node
import { mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const SRC = resolve(ROOT, 'store-assets');
const OUT = resolve(ROOT, 'dist', 'store-assets');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const TARGETS = [
  { src: 'icon.html',                      out: 'icon-16.png',                       w: 16,   h: 16   },
  { src: 'icon.html',                      out: 'icon-32.png',                       w: 32,   h: 32   },
  { src: 'icon.html',                      out: 'icon-48.png',                       w: 48,   h: 48   },
  { src: 'icon.html',                      out: 'icon-128.png',                      w: 128,  h: 128  },
  { src: 'promo-large.html',               out: 'promo-large-1400.png',              w: 1400, h: 560  },
  { src: 'promo-small.html',               out: 'promo-small-440.png',               w: 440,  h: 280  },
  { src: 'screenshots/01-highlight.html',  out: 'screenshot-1-highlight-1280.png',   w: 1280, h: 800 },
  { src: 'screenshots/02-clip.html',       out: 'screenshot-2-clip-1280.png',        w: 1280, h: 800 },
  { src: 'screenshots/03-tweet.html',      out: 'screenshot-3-tweet-1280.png',       w: 1280, h: 800 },
  { src: 'screenshots/04-image.html',      out: 'screenshot-4-image-1280.png',       w: 1280, h: 800 },
];

function fmtBytes(n) {
  return n < 1024 ? `${n}B` : n < 1048576 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1048576).toFixed(2)}MB`;
}

async function main() {
  if (!existsSync(CHROME)) {
    console.error(`Chrome not found at ${CHROME}. Update scripts/build-assets.mjs to point at your Chrome.`);
    process.exit(1);
  }
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none'],
  });

  console.log('Render targets:');
  for (const t of TARGETS) {
    const page = await browser.newPage();
    await page.setViewport({ width: t.w, height: t.h, deviceScaleFactor: 1 });
    const url = `file://${resolve(SRC, t.src)}`;
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);
    // Wait for any async font swaps before screenshotting
    await new Promise((r) => setTimeout(r, 250));
    const outPath = resolve(OUT, t.out);
    const buf = await page.screenshot({ type: 'png', omitBackground: false, clip: { x: 0, y: 0, width: t.w, height: t.h } });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(outPath, buf);
    const dims = `${t.w}\u00d7${t.h}`;
    console.log(`  ${dims.padEnd(9)}  ${fmtBytes(buf.byteLength).padStart(8)}  ${t.out}`);
    await page.close();
  }

  await browser.close();
  console.log(`\nAll assets in: ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
