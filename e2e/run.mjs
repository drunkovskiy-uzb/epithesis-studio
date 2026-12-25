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

// ---- case set-up: scan -> part -> source
await page.goto(APP_URL);
await page.waitForSelector('#dropzone');
await page.waitForTimeout(400);
await shot('0a-welcome');
assert(/Designed by Dr. Unkovskiy/.test(await page.textContent('.wizard')), 'welcome screen shows the credit');
await page.click('#load-sample');
await page.waitForSelector('#scan-info');
await idle();
const info = await page.textContent('#scan-info');
assert(/141,852/.test(info), 'scan loaded: ' + info.replace(/\s+/g, ' '));
assert(!(await page.$('#unit-warning')), 'no unit warning for a head-sized scan in mm');
await page.selectOption('#unit', 'cm');
await page.waitForSelector('#unit-warning');
assert(true, 'unit warning appears when the file is read as cm');
await page.selectOption('#unit', 'mm');
await page.waitForFunction(() => !document.querySelector('#unit-warning'));
assert((await page.$$('#part-cards .card')).length === 3, 'the program asks which part to restore (ear, nose, orbit)');
await shot('0b-choose-part');
await page.click('#part-ear');
await page.waitForSelector('#source-cards');
const src = await page.textContent('#source-cards');
assert(/Pre-operative scan/.test(src) && /Library/.test(src) && /Mirror the healthy side/.test(src), 'the program asks for the shape source: pre-op scan, library or mirror');
await shot('0c-choose-source');
await page.click('#source-mirror');
await page.waitForSelector('#step-symmetry.current');
assert(await page.evaluate(() => document.querySelector('.wizard').hidden), 'workspace opens after the choices');
await frame(truth.plane.point, 150, add(truth.forward, truth.plane.normal, 0.5), truth.up);
await page.waitForTimeout(300);
await shot('1-scan');

// ---- symmetry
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

// ---- shape (mirror the healthy ear)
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

// ---- adapt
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

// ---- magnets
await page.click('#next-step');
await page.waitForSelector('#part-select');
assert(/Demo magnet/.test(await page.textContent('#part-select')), 'a demo part is offered when the library is empty');
await page.evaluate(() => window.__epi.viewDesign(-1));
await page.waitForTimeout(200);
const anchor = await page.evaluate((c) => window.__epi.session.scan.index.closest(c).point, add(add(truth.defectCenter, truth.up, 14), fwd, -6));
// from the fitting side the scan is in front: click it where the part should sit
await clickAt(anchor);
assert((await page.$$('#retention-list li')).length === 1, 'clicking the scan places the chosen part');
await page.fill('#r-depth', '0.2'); await page.dispatchEvent('#r-depth', 'input'); await page.dispatchEvent('#r-depth', 'change');
await page.waitForTimeout(200);
await shot('5a-magnet-placed');
const volM0 = await page.evaluate(() => window.__epi.session.result.volume);
await page.click('#apply-retention');
await idle();
const volM1 = await page.evaluate(() => window.__epi.session.result.volume);
assert(volM0 - volM1 > 20, `socket removed material (${(volM0 - volM1).toFixed(0)} mm3)`);
await page.waitForTimeout(300);
await shot('5b-socket-cut');

// ---- openings (auditory canal)
await page.click('#next-step');
await frame(truth.defectCenter, 60, truth.defectOutward, truth.up);
const canalAt = add(truth.defectCenter, truth.up, -3);
await clickAt(add(canalAt, fwd, 7));
assert((await page.$$('#opening-list li')).length === 1, 'clicking the prosthesis places the auditory canal');
await page.fill('#c-diameter', '8'); await page.dispatchEvent('#c-diameter', 'input');
await page.fill('#c-tiltA', '10'); await page.dispatchEvent('#c-tiltA', 'input');
await page.fill('#c-lengthOut', '25'); await page.dispatchEvent('#c-lengthOut', 'input'); await page.dispatchEvent('#c-lengthOut', 'change');
await shot('6a-canal-preview');
const volBefore = await page.evaluate(() => window.__epi.session.result.volume);
await page.click('#apply-canal');
await idle();
const volAfter = await page.evaluate(() => window.__epi.session.result.volume);
assert(volAfter < volBefore - 50, `canal removed material (${(volBefore - volAfter).toFixed(0)} mm3)`);
await frame(truth.defectCenter, 60, add(truth.defectOutward, truth.forward, 0.3), truth.up);
await page.waitForTimeout(300);
await shot('6b-canal-applied');

// ---- free-form
await page.click('#next-step');
await page.waitForSelector('#sculpt-grab');
await frame(truth.defectCenter, 70, add(truth.defectOutward, truth.forward, 0.6), truth.up);
await page.waitForTimeout(300);
const volumeNow = () => page.evaluate(() => {
  const m = window.__epi.designMesh(); const p = m.positions, ix = m.indices; let v = 0;
  for (let t = 0; t < ix.length; t += 3) { const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]); }
  return v / 6;
});
// a point on the outer surface of the ear: farthest design vertex along the outward direction near the defect centre
const tip = await page.evaluate(([out]) => {
  const m = window.__epi.designMesh(); let best = -Infinity, at = 0;
  for (let i = 0; i < m.positions.length; i += 3) { const h = m.positions[i] * out[0] + m.positions[i + 1] * out[1] + m.positions[i + 2] * out[2]; if (h > best) { best = h; at = i; } }
  return [m.positions[at], m.positions[at + 1], m.positions[at + 2]];
}, [truth.defectOutward]);
const tipS = await page.evaluate((p) => window.__epi.viewer.project(p), tip);
const sv0 = await volumeNow();
await page.click('#sculpt-add');
await page.fill('#brush-radius', '8'); await page.dispatchEvent('#brush-radius', 'input');
await page.mouse.move(tipS.x - 25, tipS.y + 5); await page.mouse.down(); await page.mouse.move(tipS.x + 25, tipS.y + 5, { steps: 14 }); await page.mouse.up();
await page.waitForTimeout(150);
const sv1 = await volumeNow();
assert(sv1 > sv0 + 3, `Add wax with a real drag adds material (+${(sv1 - sv0).toFixed(0)} mm3)`);
await page.click('#sculpt-remove');
await page.mouse.move(tipS.x - 25, tipS.y + 5); await page.mouse.down(); await page.mouse.move(tipS.x + 25, tipS.y + 5, { steps: 14 }); await page.mouse.up();
await page.waitForTimeout(150);
const sv2 = await volumeNow();
assert(sv2 < sv1 - 3, `Remove carves material (${(sv2 - sv1).toFixed(0)} mm3)`);
await page.click('#sculpt-smooth');
await page.mouse.move(tipS.x - 25, tipS.y + 5); await page.mouse.down(); await page.mouse.move(tipS.x + 25, tipS.y + 5, { steps: 10 }); await page.mouse.up();
await page.click('#sculpt-grab');
const tipBefore = await page.evaluate((p) => { const m = window.__epi.designMesh(); let d = Infinity, at = 0; for (let i = 0; i < m.positions.length; i += 3) { const q = Math.hypot(m.positions[i] - p[0], m.positions[i + 1] - p[1], m.positions[i + 2] - p[2]); if (q < d) { d = q; at = i; } } return { at, p: [m.positions[at], m.positions[at + 1], m.positions[at + 2]] }; }, tip);
await page.mouse.move(tipS.x, tipS.y); await page.mouse.down(); await page.mouse.move(tipS.x + 45, tipS.y - 10, { steps: 10 }); await page.mouse.up();
await page.waitForTimeout(150);
const tipMoved = await page.evaluate((b) => { const m = window.__epi.designMesh(); return Math.hypot(m.positions[b.at] - b.p[0], m.positions[b.at + 1] - b.p[1], m.positions[b.at + 2] - b.p[2]); }, tipBefore);
assert(tipMoved > 2, `Move (grab) drags the surface with the pointer (${tipMoved.toFixed(1)} mm)`);
const lockedMoved = await page.evaluate(() => { const a = window.__epi, r = a.session.result.mesh.positions, p = a.sculpt.positions, l = a.sculpt.locked; let n = 0, locked = 0; for (let v = 0; v < l.length; v++) { if (!l[v]) continue; locked++; if (p[3 * v] !== r[3 * v] || p[3 * v + 1] !== r[3 * v + 1] || p[3 * v + 2] !== r[3 * v + 2]) n++; } return { n, locked }; });
assert(lockedMoved.locked > 1000 && lockedMoved.n === 0, `fitting surface and socket stayed untouched (${lockedMoved.locked} protected vertices)`);
await page.waitForTimeout(200);
await shot('7-freeform');
await page.click('#sculpt-undo');
assert(await page.isEnabled('#sculpt-redo'), 'undo / redo available');
await page.click('#sculpt-redo');

// ---- texture (placeholder layer)
await page.click('#next-step');
assert(/Not available yet/.test(await page.textContent('#texture-status')), 'texture step says plainly that it is not available yet');

// ---- check & export
await page.click('#next-step');
await page.waitForSelector('#report');
await idle();
log('report:', (await page.textContent('#report')).replace(/\s+/g, ' '));
log('verdict:', await page.textContent('#verdict'));
assert(/closed, single solid/.test(await page.textContent('#r-watertight')), 'watertight check passes');
await page.waitForTimeout(300);
await shot('8-check');
assert(await page.$('#check-sculpted'), 'the check covers the free-form edits');
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-stl')]);
await dl.saveAs(`${OUT}export.stl`);
const stl = readFileSync(`${OUT}export.stl`);
const nTri = stl.readUInt32LE(80);
assert(stl.length === 84 + 50 * nTri && nTri > 10000, `exported binary STL with ${nTri} triangles as ${dl.suggestedFilename()}`);
assert(errors.length === 0, 'no console errors' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
await browser.close();
log('ALL STEPS PASSED');
