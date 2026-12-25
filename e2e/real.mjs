// The new workflow on real files (not part of the repository; paths come from the environment).
//   EPI_DEFECT=scan.stl EPI_SHAPE=ear.stl EPI_PARTS=a.stl,b.stl node e2e/real.mjs
// Optional: EPI_ANCHORS="x,y,z;x,y,z" (points on the scan where parts sit), EPI_PART (name of the part to place).
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { mkdirSync, readFileSync } from 'node:fs';

const APP_URL = process.env.EPI_URL ?? 'http://localhost:5173/';
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const { EPI_DEFECT, EPI_SHAPE } = process.env;
if (!EPI_DEFECT || !EPI_SHAPE) { console.error('Set EPI_DEFECT and EPI_SHAPE'); process.exit(1); }
const parts = (process.env.EPI_PARTS ?? '').split(',').filter(Boolean);
const anchors = (process.env.EPI_ANCHORS ?? '').split(';').filter(Boolean).map((a) => a.split(',').map(Number));
const log = (...a) => console.log('[real]', ...a);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); log('ok  ', m); };

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const shot = (n) => page.screenshot({ path: `${OUT}${n}.png` });
const idle = async () => { await page.waitForFunction(() => document.querySelector('.busy')?.hidden, null, { timeout: 300000 }); await page.waitForTimeout(300); };
const view = (side) => page.evaluate((s) => window.__epi.viewDesign(s), side);

await page.goto(APP_URL);
await page.setInputFiles('#scan-file', EPI_DEFECT);
await page.waitForSelector('#scan-info', { timeout: 120000 });
await idle();
log('scan:', (await page.textContent('#scan-info')).replace(/\s+/g, ' '));
assert(!(await page.$('#unit-warning')), 'no unit warning');
await page.click('#part-ear');
await page.setInputFiles('#preop-file', EPI_SHAPE);
await page.waitForSelector('#ear-offset', { timeout: 300000 });
await idle();
log('shape:', (await page.textContent('#shape-info')).replace(/\s+/g, ' '));
log('placement:', await page.textContent('#ear-offset'));
if (process.env.EPI_NUDGE) {
  // push the shape off by a few millimetres and degrees, then let the program pull it back onto the scan
  await page.evaluate(() => { const a = window.__epi, e = a.session.ear; const q = [0.03, 0.02, -0.025, 1]; const n = Math.hypot(...q);
    a.setEarPlacement({ position: [e.position[0] + 2, e.position[1] + 0.8, e.position[2] - 1.5], quaternion: q.map((v) => v / n) }); a.renderPanel(); });
  log('nudged:', await page.textContent('#ear-offset'));
  await page.click('#auto-align');
  await idle();
  log('after Align to scan:', await page.textContent('#ear-offset'), '|', await page.textContent('.toast'));
}
await page.evaluate(() => { const a = window.__epi, b = a.session.scan; a.viewer.frame([0, 0, 0], b.diagonal * 0.45, [0.5, 1, 0.6], [0, 0, -1]); a.frameAll(); });
await page.waitForTimeout(400);
await shot('real-1-shape');

await page.click('#next-step');
await page.click('#auto-margin');
log('margin:', await page.textContent('#margin-count'));
await page.waitForTimeout(300);
await shot('real-2-margin');
await page.click('#build');
await idle();
await page.waitForSelector('#build-status dl', { timeout: 300000 });
log('build:', (await page.textContent('#build-status')).replace(/\s+/g, ' '));
await view(1); await page.waitForTimeout(400); await shot('real-3-built');
await page.evaluate(() => { window.__epi.showScanInCheck = true; });

// magnets
await page.click('#next-step');
await page.waitForSelector('#part-select');
if (parts.length) {
  await page.setInputFiles('#part-file', parts);
  await page.waitForFunction((n) => document.querySelectorAll('#part-select option').length >= n + 1, parts.length, { timeout: 60000 });
  await idle();
  log('parts:', (await page.$$eval('#part-select option', (o) => o.map((x) => x.textContent))).join(' | '));
  if (process.env.EPI_PART) { await page.selectOption('#part-select', process.env.EPI_PART); await page.waitForTimeout(100); }
  log('chosen part:', (await page.textContent('#part-info')).replace(/\s+/g, ' '));
}
await view(-1); await page.waitForTimeout(400); await shot('real-4-fitting-side');
const clicks = (process.env.EPI_CLICKS ?? '').split(';').filter(Boolean).map((c) => c.split(','));
if (clicks.length) {
  // screen positions in the fitting-side view, each with (part of) the name of the part to place there
  for (const [x, y, name] of clicks) {
    if (name) { const v = await page.$$eval('#part-select option', (o, n) => o.map((q) => q.value).find((q) => q.includes(n)), name); await page.selectOption('#part-select', v); await page.waitForTimeout(100); }
    await page.mouse.click(Number(x), Number(y));
    await page.waitForTimeout(200);
  }
  anchors.length = 0; for (const c of clicks) anchors.push(c);
  log('placed:', (await page.$$eval('#retention-list li .link', (o) => o.map((x) => x.textContent))).join(' | '));
  for (const [i, it] of (await page.evaluate(() => window.__epi.session.retention.items.map((q) => q.anchor.map((v) => +v.toFixed(1))))).entries()) log('anchor', i + 1, it);
}
if (anchors.length) {
  for (const a of clicks.length ? [] : anchors) {
    const s = await page.evaluate((p) => { const q = window.__epi.session.scan.index.closest(p).point; return window.__epi.viewer.project(q); }, a);
    await page.mouse.click(s.x, s.y);
    await page.waitForTimeout(150);
  }
  assert((await page.$$('#retention-list li')).length === anchors.length, `${anchors.length} parts placed by clicking the scan`);
  if (process.env.EPI_DEPTH) {
    for (let i = 0; i < anchors.length; i++) { await page.click(`#retention-list li:nth-child(${i + 1}) .link`); await page.fill('#r-depth', process.env.EPI_DEPTH); await page.dispatchEvent('#r-depth', 'input'); await page.dispatchEvent('#r-depth', 'change'); }
  }
  await page.waitForTimeout(300); await shot('real-5-parts-placed');
  const v0 = await page.evaluate(() => window.__epi.session.result.volume);
  await page.click('#apply-retention');
  await idle();
  const v1 = await page.evaluate(() => window.__epi.session.result.volume);
  log(`sockets removed ${(v0 - v1).toFixed(0)} mm3; warnings:`, await page.evaluate(() => window.__epi.session.result.warnings));
  await page.waitForTimeout(300); await shot('real-6-sockets');
}

// free-form: one real stroke, then the check
await page.click('#step-sculpt');
await page.waitForSelector('#sculpt-grab');
await view(1); await page.waitForTimeout(400);
await shot('real-7-freeform');
await view(-1); await page.waitForTimeout(400); await shot('real-7-freeform-fitting');
await view(1); await page.waitForTimeout(300);
await page.click('#step-check');
await page.waitForSelector('#report', { timeout: 300000 });
await idle();
log('report:', (await page.textContent('#report')).replace(/\s+/g, ' '));
log('verdict:', await page.textContent('#verdict'));
await view(-1); await page.waitForTimeout(400); await shot('real-8-check-fitting');
await view(1); await page.waitForTimeout(400); await shot('real-8-check-outside');
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-stl')]);
await dl.saveAs(`${OUT}real-export.stl`);
const stl = readFileSync(`${OUT}real-export.stl`);
log(`exported ${stl.readUInt32LE(80)} triangles as ${dl.suggestedFilename()}`);
log('console errors:', errors.length ? errors.slice(0, 5) : 'none');
await browser.close();
