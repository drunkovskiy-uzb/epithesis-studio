import { describe, expect, it } from 'vitest';
import { fixture } from './helpers';
import { eulerGenus, marginPoints, mirroredEar } from './scenario';
import { buildOnlayProsthesis, DEFAULT_BASE, type BoreParams, type OnlayInput } from '../src/core/prosthesis/buildOnlay';
import { distanceToLoop, buildMarginLoop } from '../src/core/prosthesis/margin';
import { FittingField } from '../src/core/prosthesis/fitting';
import { validateMesh } from '../src/core/validate/validate';
import { exportBinaryStl } from '../src/core/io/exportStl';
import { parseMesh } from '../src/core/io/importMesh';
import { buildTopology, components } from '../src/core/mesh/topology';
import { surfaceArea, triCount } from '../src/core/mesh/TriMesh';
import { addScaled, dot, scale } from '../src/core/math/vec';
import type { Vec3 } from '../src/core/types';

async function input(over: Partial<OnlayInput> = {}): Promise<OnlayInput> {
  const fx = await fixture();
  return {
    scan: fx.head.mesh, scanTopology: fx.topo, scanIndex: fx.index,
    shape: mirroredEar(fx), marginPoints: marginPoints(fx), base: { ...DEFAULT_BASE }, ...over,
  };
}
const check = (r: ReturnType<typeof buildOnlayProsthesis>, taper: number, min = 1) =>
  validateMesh(r.mesh, { minThickness: min, isMarginZone: (c) => distanceToLoop(c, r.marginLoop) < taper + 1 });

function gapStats(r: ReturnType<typeof buildOnlayProsthesis>, inp: OnlayInput) {
  const d: number[] = [];
  const p = r.fittingSurface.positions;
  for (let i = 0; i < p.length; i += 3) d.push(inp.scanIndex.closest([p[i], p[i + 1], p[i + 2]])!.distance);
  d.sort((a, b) => a - b);
  // the whole prosthesis must also stay clear of the skin
  let minAll = Infinity;
  for (let i = 0; i < r.mesh.positions.length; i += 3) {
    minAll = Math.min(minAll, inp.scanIndex.closest([r.mesh.positions[i], r.mesh.positions[i + 1], r.mesh.positions[i + 2]])!.distance);
  }
  return { min: Math.min(d[0], minAll), median: d[d.length >> 1] };
}

describe('step 4: margin, fitting surface and feathered base', () => {
  it('samples the defect site inside the margin as a height field', async () => {
    const fx = await fixture();
    const loop = buildMarginLoop(marginPoints(fx), fx.index);
    const field = new FittingField(fx.index, loop);
    expect(dot(field.axis, fx.head.truth.defectOutward)).toBeGreaterThan(0.97);
    expect(field.missingFraction).toBe(0);
    const skin = field.patch(field.surface(0));
    const topo = buildTopology(skin);
    expect(topo.nonManifoldEdges).toBe(0);
    expect(components(topo).sizes.length).toBe(1);
    // border vertices sit on the loop (in projection the cut is exact)
    let maxBorder = 0, maxSkin = 0, sumSkin = 0;
    for (let i = 0; i < field.vertexCount; i++) {
      const p: Vec3 = [skin.positions[3 * i], skin.positions[3 * i + 1], skin.positions[3 * i + 2]];
      const d = fx.index.closest(p)!.distance;
      maxSkin = Math.max(maxSkin, d); sumSkin += d;
      if (field.marginDistance[i] === 0) maxBorder = Math.max(maxBorder, distanceToLoop(p, loop));
    }
    console.log('fitting field', triCount(skin), 'tris, area', surfaceArea(skin).toFixed(0), 'mm2, border error', maxBorder.toFixed(2),
      'mm, mean dist to scan', (sumSkin / field.vertexCount).toFixed(3), 'max', maxSkin.toFixed(2));
    expect(maxBorder).toBeLessThan(0.5);
    expect(sumSkin / field.vertexCount).toBeLessThan(0.08); // zero-offset surface lies on the skin
  });

  it('base plate alone: watertight, respects the gap, thin edge, full thickness inside', async () => {
    const inp = await input({ shape: null });
    const r = buildOnlayProsthesis(inp);
    const rep = check(r, inp.base.taperWidth);
    console.log('base plate', rep.triangles, 'tris, volume', (rep.volumeMm3 / 1000).toFixed(2), 'cm3, min body', rep.thickness.minBody.toFixed(2), 'min overall', rep.thickness.minOverall.toFixed(2), `${r.timingMs.toFixed(0)} ms`);
    expect(rep.watertight).toBe(true);
    expect(rep.thickness.minOverall).toBeGreaterThan(0.15);
    expect(rep.thickness.minOverall).toBeLessThan(inp.base.edgeThickness + 0.15);
    expect(rep.thickness.minBody).toBeGreaterThan(1.0);
    const g = gapStats(r, inp);
    console.log('skin clearance: min', g.min.toFixed(3), 'median', g.median.toFixed(3), 'mm (gap', inp.base.gap, ')');
    expect(g.min).toBeGreaterThan(inp.base.gap - 0.03);
    expect(g.median).toBeLessThan(inp.base.gap + 0.12);
  });

  it('gap parameter moves the fitting surface', async () => {
    const inp = await input({ shape: null, base: { ...DEFAULT_BASE, gap: 0.8 } });
    const g = gapStats(buildOnlayProsthesis(inp), inp);
    expect(g.min).toBeGreaterThan(0.77);
    expect(g.median).toBeLessThan(0.92);
  });

  it('full prosthesis: ear joined to the base, one watertight piece', async () => {
    const inp = await input();
    const plate = buildOnlayProsthesis({ ...inp, shape: null });
    const r = buildOnlayProsthesis(inp);
    const rep = check(r, inp.base.taperWidth);
    console.log('prosthesis', rep.triangles, 'tris, volume', (rep.volumeMm3 / 1000).toFixed(2), 'cm3 (plate', (plate.volume / 1000).toFixed(2), '), size', rep.size.map((x) => x.toFixed(1)).join(' x '),
      'min body', rep.thickness.minBody.toFixed(2), 'thin area', (rep.thickness.thinAreaFraction * 100).toFixed(2), '%', `${r.timingMs.toFixed(0)} ms`, r.warnings);
    expect(rep.watertight).toBe(true);
    expect(r.volume).toBeGreaterThan(plate.volume + 1500);
    expect(eulerGenus(r.mesh)).toBe(0);
  });

  it('follows a moved ear and reports an ear placed away from the margin', async () => {
    const fx = await fixture();
    const inp = await input();
    const lifted = { positions: inp.shape!.positions.slice(), indices: inp.shape!.indices };
    const o = scale(fx.head.truth.defectOutward, 3);
    for (let i = 0; i < lifted.positions.length; i += 3) { lifted.positions[i] += o[0]; lifted.positions[i + 1] += o[1]; lifted.positions[i + 2] += o[2]; }
    const a = buildOnlayProsthesis(inp), b = buildOnlayProsthesis({ ...inp, shape: lifted });
    expect(b.volume).toBeGreaterThan(a.volume + 1000);
    expect(check(b, inp.base.taperWidth).watertight).toBe(true);
    const far = { positions: inp.shape!.positions.map((x, i) => x + fx.head.truth.up[i % 3] * 150), indices: inp.shape!.indices };
    const c = buildOnlayProsthesis({ ...inp, shape: far });
    expect(c.warnings.join(' ')).toMatch(/not connected|fragment/);
  });

  it('rejects a margin drawn off the surface region', async () => {
    const inp = await input({ marginPoints: [[0, 0, 0], [1, 0, 0]] });
    expect(() => buildOnlayProsthesis(inp)).toThrow();
  });
});

describe('step 5: auditory canal', () => {
  it('bores a through hole with the requested diameter', async () => {
    const fx = await fixture();
    const inp = await input();
    const solid = buildOnlayProsthesis(inp);
    const canal: BoreParams = {
      enabled: true, position: addScaled(fx.head.truth.defectCenter, fx.head.truth.up, -3),
      direction: scale(fx.head.truth.defectOutward, -1), diameter: 7, lengthOut: 30, lengthIn: 15,
    };
    const r = buildOnlayProsthesis({ ...inp, bores: [canal] });
    const removed = solid.volume - r.volume;
    console.log('canal removed', removed.toFixed(0), 'mm3 => mean bore length', (removed / (Math.PI * 3.5 * 3.5)).toFixed(1), 'mm; genus', eulerGenus(r.mesh));
    expect(removed).toBeGreaterThan(Math.PI * 3.5 * 3.5 * 1.5);
    expect(eulerGenus(r.mesh)).toBe(1);
    expect(check(r, inp.base.taperWidth).watertight).toBe(true);
    const wide = buildOnlayProsthesis({ ...inp, bores: [{ ...canal, diameter: 10 }] });
    expect(solid.volume - wide.volume).toBeGreaterThan(removed * 1.6);
    const miss = buildOnlayProsthesis({ ...inp, bores: [{ ...canal, position: addScaled(canal.position, fx.head.truth.up, 200) }] });
    expect(miss.warnings.join(' ')).toMatch(/does not intersect/);
  });
});

describe('step 6: validation and export', () => {
  it('detects open and thin meshes', async () => {
    const inp = await input({ shape: null, base: { ...DEFAULT_BASE, baseThickness: 0.6 } });
    const r = buildOnlayProsthesis(inp);
    const rep = check(r, inp.base.taperWidth);
    expect(rep.watertight).toBe(true);
    expect(rep.ok).toBe(false);
    expect(rep.thickness.minBody).toBeLessThan(0.75);
    expect(rep.thickness.thinAreaFraction).toBeGreaterThan(0.5);
    const open = { positions: r.mesh.positions, indices: r.mesh.indices.slice(0, r.mesh.indices.length - 30) };
    const bad = validateMesh(open, { minThickness: 1 });
    expect(bad.watertight).toBe(false);
    expect(bad.boundaryEdges).toBeGreaterThan(0);
  });

  it('exported STL re-imports as the same watertight solid', async () => {
    const inp = await input();
    const r = buildOnlayProsthesis(inp);
    const stl = exportBinaryStl(r.mesh);
    expect(stl.byteLength).toBe(84 + 50 * triCount(r.mesh));
    const back = parseMesh(stl, 'stl');
    const rep = validateMesh(back, { minThickness: 1 });
    expect(rep.boundaryEdges).toBe(0);
    expect(rep.nonManifoldEdges).toBe(0);
    expect(rep.volumeMm3).toBeCloseTo(r.volume, -1);
  });
});
