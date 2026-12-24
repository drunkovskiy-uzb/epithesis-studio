// End-to-end check of the whole ear workflow on the synthetic head, in a real browser.
// Usage: npm run dev (port 5173) in one shell, then: npm run e2e
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { readFileSync, mkdirSync } from 'node:fs';

const APP_URL = process.env.EPI_URL ?? 'http://localhost:5173/';
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const truth = JSON.parse(readFileSync(new URL('../public/samples/test-head.truth.json', import.meta.url)));
const log = (...a) => console.log('[e2e]', ...a);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); log('ok  ', m); };

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const shot = (n) => page.screenshot({ path: `${OUT}${n}.png` });
const idle = async () => { await page.waitForFunction(() => document.querySelector('.busy')?.hidden); await page.waitForTimeout(250); };
const frame = (c, r, dir, up) => page.evaluate(([c, r, dir, up]) => window.__epi.viewer.frame(c, r, dir, up), [c, r, dir, up]);
const clickAt = async (p) => {
  const s = await page.evaluate((p) => window.__epi.viewer.project(p), p);
  await page.mouse.click(s.x, s.y);
  await page.waitForTimeout(60);
};
const sub = (a, b) => a.map((x, i) => x - b[i]);
const add = (a, b, s = 1) => a.map((x, i) => x + b[i] * s);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const planeErr = async () => page.evaluate((t) => {
  const p = window.__epi.session.symmetry.plane;
  const d = Math.abs(p.normal[0] * t.normal[0] + p.normal[1] * t.normal[1] + p.normal[2] * t.normal[2]);
  const off = Math.abs((t.point[0] - p.point[0]) * p.normal[0] + (t.point[1] - p.point[1]) * p.normal[1] + (t.point[2] - p.point[2]) * p.normal[2]);
  return { angle: Math.acos(Math.min(1, d)) * 180 / Math.PI, offset: off };
}, truth.plane);

// ---- step 1: load
await page.goto(APP_URL);
await page.click('#load-sample');
await page.waitForSelector('#scan-info');
await idle();
const info = await page.textContent('#scan-info');
assert(/141,852/.test(info) && /open scan/.test(info), 'scan loaded: ' + info.replace(/\s+/g, ' '));
assert(!(await page.$('#unit-warning')), 'no unit warning for a head-sized scan in mm');
await page.selectOption('#unit', 'cm');
await page.waitForSelector('#unit-warning');
assert(true, 'unit warning appears when the file is read as cm');
await page.selectOption('#unit', 'mm');
await page.waitForFunction(() => !document.querySelector('#unit-warning'));
await frame(truth.plane.point, 150, add(truth.forward, truth.plane.normal, 0.5), truth.up);
await page.waitForTimeout(300);
await shot('1-scan');

// ---- step 2: symmetry
await page.click('#next-step');
await frame(truth.plane.point, 150, truth.forward, truth.up);
for (const p of truth.midline.slice(0, 3)) await clickAt(p);
await page.waitForSelector('#plane-source');
let e = await planeErr();
log('plane from 3 clicked midline points:', e);
assert(e.angle < 1.5 && e.offset < 1.5, 'plane fitted from clicked landmarks');
await page.click('#mode-pair');
await clickAt(truth.pairs[0][0]);
await clickAt(truth.pairs[0][1]);
assert((await page.$$('#landmarks li')).length === 4, '3 midline points + 1 pair listed');
await page.click('#refine');
await idle();
e = await planeErr();
log('after automatic refinement:', e);
assert(e.angle < 0.6 && e.offset < 0.6, 'refined plane matches ground truth');
await page.waitForFunction(() => /mm/.test(document.querySelector('#deviation')?.textContent ?? ''));
log('mirror deviation', await page.textContent('#deviation'));
// manual correction moves the plane, reset restores it
await page.fill('#adj-offset', '5'); await page.dispatchEvent('#adj-offset', 'input');
const moved = await planeErr();
assert(Math.abs(moved.offset - e.offset) > 4, 'manual shift moves the plane by ~5 mm');
await page.fill('#adj-offset', '0'); await page.dispatchEvent('#adj-offset', 'input');
await page.check('#show-mirror');
await frame(truth.plane.point, 150, add(truth.forward, truth.plane.normal, 0.35), truth.up);
await page.waitForTimeout(300);
await shot('2-symmetry');
await page.uncheck('#show-mirror');

// ---- step 3: ear
await page.click('#next-step');
const healthyDir = sub(truth.earCenter, truth.plane.point);
const hn = Math.hypot(...healthyDir);
const hd = healthyDir.map((x) => x / hn);
await frame(truth.earCenter, 70, hd, truth.up);
await clickAt(truth.earCenter);
await page.waitForFunction(() => /triangles selected/.test(document.querySelector('#sel-count')?.textContent ?? ''));
log(await page.textContent('#sel-count'));
await page.waitForTimeout(200);
await shot('3a-ear-selected');
// brush: erase a strip with a real drag, selection must shrink
const before = await page.evaluate(() => window.__epi.session.ear.selection.reduce((a, b) => a + b, 0));
await page.click('#tool-erase');
const edge = await page.evaluate((p) => window.__epi.viewer.project(p), add(truth.earCenter, truth.up, 34));
await page.mouse.move(edge.x - 60, edge.y); await page.mouse.down(); await page.mouse.move(edge.x + 60, edge.y, { steps: 12 }); await page.mouse.up();
const after = await page.evaluate(() => window.__epi.session.ear.selection.reduce((a, b) => a + b, 0));
assert(after < before, `brush erase removed triangles (${before} -> ${after})`);
await page.click('#tool-add');
await page.mouse.move(edge.x - 60, edge.y); await page.mouse.down(); await page.mouse.move(edge.x + 60, edge.y, { steps: 12 }); await page.mouse.up();
await page.click('#mirror-ear');
await idle();
const placed = await page.evaluate((t) => {
  const e = window.__epi.session.ear;
  return { d: Math.hypot(e.position[0] - t[0], e.position[1] - t[1], e.position[2] - t[2]), gizmo: !!window.__epi.viewer.gizmo.object };
}, truth.defectCenter);
assert(placed.d < 15, `mirrored ear lands on the defect (${placed.d.toFixed(1)} mm from its centre)`);
assert(placed.gizmo, 'move handle is attached to the mirrored ear');
await frame(truth.defectCenter, 75, add(truth.defectOutward, truth.forward, 0.4), truth.up);
await page.waitForTimeout(300);
// real gizmo drag: grab the centre handle and pull
const pos0 = await page.evaluate(() => window.__epi.session.ear.position.slice());
const centre = await page.evaluate(() => window.__epi.viewer.project(window.__epi.session.ear.position));
await page.mouse.move(centre.x, centre.y); await page.waitForTimeout(100);
await page.mouse.down(); await page.mouse.move(centre.x + 40, centre.y - 25, { steps: 8 }); await page.mouse.up();
const pos1 = await page.evaluate(() => window.__epi.session.ear.position.slice());
const dragged = Math.hypot(...sub(pos1, pos0));
assert(dragged > 1, `dragging the handle moved the ear (${dragged.toFixed(1)} mm)`);
await shot('3b-ear-mirrored-dragged');
await page.evaluate((p) => window.__epi.setEarPlacement({ position: p }), pos0); // put it back for a reproducible build
for (const m of ['rotate', 'scale']) { await page.click('#tool-' + m); await page.waitForTimeout(80); }
await page.fill('#ear-scale', '104'); await page.dispatchEvent('#ear-scale', 'input');
assert(await page.evaluate(() => Math.abs(window.__epi.session.ear.scale[0] - 1.04) < 1e-6), 'uniform scale field scales the ear');
await page.fill('#ear-scale', '100'); await page.dispatchEvent('#ear-scale', 'input');
await page.click('#tool-translate');
await page.waitForTimeout(200);
await shot('3c-ear-placed');

// ---- step 4: margin & base
await page.click('#next-step');
await frame(truth.defectCenter, 75, truth.defectOutward, truth.up);
const fwd = cross(truth.up, truth.defectOutward);
for (let k = 0; k < 12; k++) {
  const a = (k / 12) * Math.PI * 2;
  const q = add(add(truth.defectCenter, truth.up, Math.cos(a) * 43), fwd, Math.sin(a) * 34);
  const onScan = await page.evaluate((q) => window.__epi.session.scan.index.closest(q).point, add(q, truth.defectOutward, 10));
  await clickAt(onScan);
}
assert(/12 points/.test(await page.textContent('#margin-count')), '12 margin points placed by clicking');
await shot('4a-margin');
await page.click('#build');
await idle();
await page.waitForSelector('#build-status dl');
log('build:', (await page.textContent('#build-status')).replace(/\s+/g, ' '));
await frame(truth.defectCenter, 75, add(truth.defectOutward, truth.forward, 0.5), truth.up);
await page.waitForTimeout(300);
await shot('4b-prosthesis');
const vol0 = await page.evaluate(() => window.__epi.session.result.volume);
await page.fill('#p-baseThickness', '3'); await page.dispatchEvent('#p-baseThickness', 'input'); await page.dispatchEvent('#p-baseThickness', 'change');
assert(await page.$('#build-status.stale'), 'changing a parameter marks the build as out of date');
await page.click('#build'); await idle();
const vol1 = await page.evaluate(() => window.__epi.session.result.volume);
assert(vol1 > vol0 * 1.1, `thicker base increases the volume (${(vol0 / 1000).toFixed(2)} -> ${(vol1 / 1000).toFixed(2)} cm3)`);
await page.fill('#p-baseThickness', '2'); await page.dispatchEvent('#p-baseThickness', 'input'); await page.dispatchEvent('#p-baseThickness', 'change');
await page.click('#build'); await idle();

// ---- step 5: canal
await page.click('#next-step');
await frame(truth.defectCenter, 60, truth.defectOutward, truth.up);
const canalAt = add(truth.defectCenter, truth.up, -3);
await clickAt(add(canalAt, fwd, 7));
assert(await page.isChecked('#canal-enabled'), 'clicking the prosthesis sets the canal position');
await page.fill('#c-diameter', '8'); await page.dispatchEvent('#c-diameter', 'input');
await page.fill('#c-tiltA', '10'); await page.dispatchEvent('#c-tiltA', 'input');
await page.fill('#c-lengthOut', '25'); await page.dispatchEvent('#c-lengthOut', 'input'); await page.dispatchEvent('#c-lengthOut', 'change');
await shot('5a-canal-preview');
const volBefore = await page.evaluate(() => window.__epi.session.result.volume);
await page.click('#apply-canal');
await idle();
const volAfter = await page.evaluate(() => window.__epi.session.result.volume);
assert(volAfter < volBefore - 50, `canal removed material (${(volBefore - volAfter).toFixed(0)} mm3)`);
await frame(truth.defectCenter, 60, add(truth.defectOutward, truth.forward, 0.3), truth.up);
await page.waitForTimeout(300);
await shot('5b-canal-applied');

// ---- step 6: check & export
await page.click('#next-step');
await page.waitForSelector('#report');
await idle();
log('report:', (await page.textContent('#report')).replace(/\s+/g, ' '));
log('verdict:', await page.textContent('#verdict'));
assert(/closed, single solid/.test(await page.textContent('#r-watertight')), 'watertight check passes');
await page.waitForTimeout(300);
await shot('6-check');
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-stl')]);
await dl.saveAs(`${OUT}export.stl`);
const stl = readFileSync(`${OUT}export.stl`);
const nTri = stl.readUInt32LE(80);
assert(stl.length === 84 + 50 * nTri && nTri > 10000, `exported binary STL with ${nTri} triangles as ${dl.suggestedFilename()}`);
assert(errors.length === 0, 'no console errors' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
await browser.close();
log('ALL STEPS PASSED');
