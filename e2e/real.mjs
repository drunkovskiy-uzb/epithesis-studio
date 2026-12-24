// Exploratory run on real case files (paths via EPI_DEFECT / EPI_EAR). Files stay local.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright');
const OUT = new globalThis.URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERROR', String(e)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
const idle = async (t = 180000) => { await page.waitForTimeout(150); await page.waitForFunction(() => document.querySelector('.busy')?.hidden, null, { timeout: t }); await page.waitForTimeout(300); };
await page.goto(process.env.EPI_URL ?? 'http://localhost:5173/');
await page.setInputFiles('#scan-file', process.env.EPI_DEFECT);
await page.waitForSelector('#scan-info'); await idle();
console.log((await page.textContent('#scan-info')).replace(/\s+/g, ' '));
const view = async (name, dir, up, target, r) => {
  await page.evaluate(([dir, up, target, r]) => {
    const a = window.__epi, sc = a.session.scan;
    const b = { c: target ?? [0, 1, 2].map((k) => { let lo = Infinity, hi = -Infinity; const p = sc.mesh.positions; for (let i = k; i < p.length; i += 3) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]); } return (lo + hi) / 2; }) };
    a.viewer.frame(b.c, r ?? sc.diagonal * 0.6, dir, up);
  }, [dir, up, target, r]);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}${name}.png` });
};
await view('real-1-defect-py', [0, 1, 0], [0, 0, 1]);
await view('real-1-defect-ny', [0, -1, 0], [0, 0, 1]);
await page.click('.steps li:nth-child(3) button');
await page.click('#src-file').catch(() => {});
const t0 = Date.now();
await page.setInputFiles('#ear-file', process.env.EPI_EAR);
await page.waitForSelector('#ear-info', { timeout: 240000 }); await idle();
console.log('ear import', ((Date.now() - t0) / 1000).toFixed(1), 's:', (await page.textContent('#ear-info')).replace(/\s+/g, ' '));
await view('real-2-ear-imported', [0.5, -1, 0.6], [0, 0, 1]);
// Placement. Orientation is set numerically here (ear outward -> skin outward); a user would use the Rotate handle.
const q = [Math.SQRT1_2, 0, 0, Math.SQRT1_2]; // +90 deg about X: ear +Z (lateral) -> scan -Y (skin side), ear +Y -> scan +Z
await page.evaluate((q) => window.__epi.setEarPlacement({ quaternion: q }), q);
const face = (x, z) => page.evaluate(([x, z]) => window.__epi.session.scan.index.raycast([x, -60, z], [0, 1, 0]).point, [x, z]);
const C = await page.evaluate(() => { const p = window.__epi.session.scan.mesh.positions; let a = [1e9, 1e9], b = [-1e9, -1e9]; for (let i = 0; i < p.length; i += 3) { a[0] = Math.min(a[0], p[i]); b[0] = Math.max(b[0], p[i]); a[1] = Math.min(a[1], p[i + 2]); b[1] = Math.max(b[1], p[i + 2]); } return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; });
const click = async (p) => { const s2 = await page.evaluate((p) => window.__epi.viewer.project(p), p); await page.mouse.click(s2.x, s2.y); await page.waitForTimeout(80); };
const centre = await face(C[0], C[1]);
await page.click('#tool-place');
await page.evaluate(() => window.__epi.viewer.show('ear', false));
await page.evaluate(([c]) => window.__epi.viewer.frame(c, 45, [0, -1, 0], [0, 0, 1]), [centre]);
await click(centre); // "Drop on click" on the middle of the defect
await page.evaluate(() => window.__epi.viewer.show('ear', true));
console.log('placement:', await page.textContent('#ear-offset'));
await view('real-3-ear-placed', [0.45, -1, 0.5], [0, 0, 1], centre, 60);
await view('real-3-ear-placed-side', [0, 0, 1], [0, -1, 0], centre, 60);
await view('real-3-ear-placed-side2', [1, 0, 0], [0, -1, 0], centre, 60);
// margin around implants and canal remnant, inside the scanned patch
await page.click('.steps li:nth-child(4) button');
await page.uncheck('#show-ear');
await page.evaluate(([c]) => window.__epi.viewer.frame(c, 40, [0, -1, 0], [0, 0, 1]), [centre]);
for (let k = 0; k < 12; k++) { const a = k / 12 * Math.PI * 2; await click(await face(C[0] + Math.cos(a) * 25, C[1] + Math.sin(a) * 15)); }
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}real-4-margin.png` });
await page.click('#build'); await idle();
console.log('build:', (await page.textContent('#build-status')).replace(/\s+/g, ' '));
await view('real-5-prosthesis', [0.45, -1, 0.5], [0, 0, 1], centre, 60);
await view('real-5-prosthesis-side', [0, 0.15, 1], [0, -1, 0], centre, 60);
// fitting side: hide the scan and look from inside
await page.evaluate(() => window.__epi.viewer.show('scan', false));
await view('real-5-fitting-side', [0.2, 1, 0.2], [0, 0, 1], centre, 60);
await page.evaluate(() => window.__epi.viewer.show('scan', true));
await page.click('.steps li:nth-child(6) button');
await page.waitForSelector('#report', { timeout: 120000 }); await idle();
console.log('report:', (await page.textContent('#report')).replace(/\s+/g, ' '), '|', await page.textContent('#verdict'));
await view('real-6-check', [0.45, -1, 0.5], [0, 0, 1], centre, 60);
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-stl')]);
await dl.saveAs(`${OUT}real-export.stl`);
console.log('exported', dl.suggestedFilename());
await browser.close();
