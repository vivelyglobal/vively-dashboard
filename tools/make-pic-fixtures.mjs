/* Makes the synthetic test pictures in tests/fixtures/pics with headless Chrome (a canvas, saved as JPEG).
   Nothing here is a real person or a real post: plain colour shapes. Run:  node tools/make-pic-fixtures.mjs
   Needs Chrome at the usual Windows path (or set CHROME_PATH). Output files are committed, so tests do not need Chrome to run. */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const OUT = fileURLToPath(new URL('../tests/fixtures/pics/', import.meta.url));
const SPECS = [['post-a', 320, 320, 12], ['post-b', 320, 320, 200], ['post-c', 320, 400, 120], ['avatar', 150, 150, 330]];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const page = await browser.newPage();
for (const [name, w, h, hue] of SPECS) {
  const b64 = await page.evaluate(([w, h, hue]) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, w, h); gr.addColorStop(0, 'hsl(' + hue + ',45%,70%)'); gr.addColorStop(1, 'hsl(' + ((hue + 50) % 360) + ',40%,38%)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(255,255,255,.55)'; g.beginPath(); g.arc(w * .35, h * .4, w * .18, 0, 7); g.fill();
    g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(w * .5, h * .55, w * .35, h * .25);
    return c.toDataURL('image/jpeg', 0.7).split(',')[1];
  }, [w, h, hue]);
  fs.writeFileSync(OUT + name + '.jpg', Buffer.from(b64, 'base64'));
}
await browser.close();
console.log('written', SPECS.map((s) => s[0]).join(', '));
