import { describe, expect, it } from 'vitest';
import { fixture } from './helpers';
import { marginPoints, mirroredEar } from './scenario';
import { buildOnlayProsthesis, DEFAULT_BASE, type OnlayInput } from '../src/core/prosthesis/buildOnlay';
import { analyzePart, DEFAULT_SOCKET, insideSocket, socketProfile, socketSolid } from '../src/core/retention/part';
import { makeTestMagnet } from '../src/dev/testMagnet';
import { SculptMesh } from '../src/core/sculpt/brush';
import { alignToScan } from '../src/core/align/icp';
import { validateMesh } from '../src/core/validate/validate';
import { distanceToLoop } from '../src/core/prosthesis/margin';
import { buildTopology } from '../src/core/mesh/topology';
import { signedVolume, transformMesh } from '../src/core/mesh/TriMesh';
import { MeshIndex } from '../src/core/mesh/MeshIndex';
import { fromSolid, toSolid } from '../src/core/prosthesis/csg';
import { addScaled, dot } from '../src/core/math/vec';
import * as THREE from 'three';
import type { Vec3 } from '../src/core/types';

async function input(over: Partial<OnlayInput> = {}): Promise<OnlayInput> {
  const fx = await fixture();
  return { scan: fx.head.mesh, scanTopology: fx.topo, scanIndex: fx.index, shape: mirroredEar(fx), marginPoints: marginPoints(fx), base: { ...DEFAULT_BASE, baseThickness: 4.5 }, ...over };
}
const closed = (m: { positions: Float32Array; indices: Uint32Array }) => { const t = buildTopology(m); return t.boundaryEdges === 0 && t.nonManifoldEdges === 0; };

describe('step 7: retention parts', () => {
  it('analyses a magnet file as a body of revolution, collar at the opening', async () => {
    await fixture();
    const part = analyzePart(makeTestMagnet(), 'test-magnet');
    expect(part.height).toBeCloseTo(3, 1);
    expect(part.maxRadius).toBeCloseTo(3, 1);
    expect(part.opening).toBe('low');
    expect(part.profile.radius[0]).toBeCloseTo(3, 1); // collar at y = 0
    expect(part.profile.radius[part.profile.radius.length - 2]).toBeCloseTo(2.5, 1);
    const prof = socketProfile(part, DEFAULT_SOCKET);
    for (let i = 1; i < prof.length; i++) expect(prof[i][0]).toBeLessThanOrEqual(prof[i - 1][0] + 1e-6); // never narrows towards the opening
    const s = socketSolid(part, { position: [0, 0, 0], axis: [0, 1, 0] }, { ...DEFAULT_SOCKET, openingExtension: 0 });
    const vol = s.volume();
    s.delete();
    const expected = Math.PI * (3.15 ** 2 * 0.75 + 2.65 ** 2 * 2.4);
    console.log('socket volume', vol.toFixed(1), 'expected ~', expected.toFixed(1));
    expect(Math.abs(vol - expected) / expected).toBeLessThan(0.06);
    expect(insideSocket(part, { position: [0, 0, 0], axis: [0, 1, 0] }, DEFAULT_SOCKET, [0, 1, 0])).toBe(true);
    expect(insideSocket(part, { position: [0, 0, 0], axis: [0, 1, 0] }, DEFAULT_SOCKET, [3.5, 1, 0])).toBe(false);
  });

  it('cuts a socket into the fitting side of the prosthesis', async () => {
    const fx = await fixture();
    const part = analyzePart(makeTestMagnet(), 'test-magnet');
    const inp = await input();
    const plain = buildOnlayProsthesis(inp);
    const axis = plain.fitting.axis;
    const skin = fx.index.closest(fx.head.truth.defectCenter)!.point;
    const position = addScaled(skin, axis, inp.base.gap);
    const r = buildOnlayProsthesis({ ...inp, sockets: [{ part, position, axis, params: DEFAULT_SOCKET }] });
    const removed = plain.volume - r.volume;
    console.log('socket removed', removed.toFixed(1), 'mm3; warnings', r.warnings);
    expect(closed(r.mesh)).toBe(true);
    expect(removed).toBeGreaterThan(55);
    expect(removed).toBeLessThan(100);
    // the part itself fits: none of its vertices is inside the material
    const idx = new MeshIndex(r.mesh);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...axis));
    const placed = transformMesh(part.mesh, new THREE.Matrix4().compose(new THREE.Vector3(...position), q, new THREE.Vector3(1, 1, 1)));
    let minClear = Infinity;
    for (let i = 0; i < placed.positions.length; i += 3) minClear = Math.min(minClear, idx.closest([placed.positions[i], placed.positions[i + 1], placed.positions[i + 2]])!.distance);
    console.log('part to socket wall, min', minClear.toFixed(3));
    expect(minClear).toBeGreaterThan(0.08);
    const far = buildOnlayProsthesis({ ...inp, sockets: [{ part, position: addScaled(position, axis, 60), axis, params: DEFAULT_SOCKET }] });
    expect(far.warnings.join(' ')).toMatch(/does not reach/);
  });
});

describe('step 7: seam blend', () => {
  it('rounds the seam between ear and base, keeps the fitting surface and stays watertight', async () => {
    const fx = await fixture();
    const inp = await input({ base: { ...DEFAULT_BASE } });
    const sharp = buildOnlayProsthesis(inp);
    const soft = buildOnlayProsthesis({ ...inp, seamBlend: 2.5 });
    console.log('blend moved', soft.blendedVertices, 'vertices; volume', sharp.volume.toFixed(0), '->', soft.volume.toFixed(0));
    expect(soft.blendedVertices).toBeGreaterThan(200);
    expect(closed(soft.mesh)).toBe(true);
    expect(Math.abs(soft.volume - sharp.volume) / sharp.volume).toBeLessThan(0.05);
    // the blend must not bring the surface closer to the skin than the same mesh without it
    // (compared on equally refined meshes: refinement adds points on chords across sharp skin edges)
    const near = (m: { positions: Float32Array }) => { let n = 0; for (let i = 0; i < m.positions.length; i += 3) if (fx.index.closest([m.positions[i], m.positions[i + 1], m.positions[i + 2]], 0.15)) n++; return n; };
    const solid = toSolid(sharp.mesh); const refined = solid.refineToLength(0.7);
    const reference = near(fromSolid(refined));
    solid.delete(); refined.delete();
    console.log('vertices closer than 0.15 mm to the skin: refined sharp', reference, ', blended', near(soft.mesh));
    expect(near(soft.mesh)).toBeLessThanOrEqual(reference);
    const rep = validateMesh(soft.mesh, { minThickness: 1, isMarginZone: (c) => distanceToLoop(c, soft.marginLoop) < 7 });
    expect(rep.watertight).toBe(true);
  });
});

describe('step 8: free-form sculpting', () => {
  it('add / remove / smooth / grab move only unlocked vertices near the brush and keep the mesh closed', async () => {
    const inp = await input({ base: { ...DEFAULT_BASE } });
    const r = buildOnlayProsthesis({ ...inp, seamBlend: 2 });
    const axis = r.fitting.axis;
    // a point on the outer surface: farthest vertex along the insertion axis
    let top = 0, best = -Infinity;
    for (let v = 0; v < r.mesh.positions.length / 3; v++) { const h = dot([r.mesh.positions[3 * v], r.mesh.positions[3 * v + 1], r.mesh.positions[3 * v + 2]], axis); if (h > best) { best = h; top = v; } }
    const center: Vec3 = [r.mesh.positions[3 * top], r.mesh.positions[3 * top + 1], r.mesh.positions[3 * top + 2]];
    let face = 0;
    for (let t = 0; t < r.mesh.indices.length / 3; t++) if (r.mesh.indices[3 * t] === top || r.mesh.indices[3 * t + 1] === top || r.mesh.indices[3 * t + 2] === top) { face = t; break; }
    const locked = new Uint8Array(r.mesh.positions.length / 3);
    const fit = new MeshIndex(r.fittingSurface);
    for (let v = 0; v < locked.length; v++) if (fit.closest([r.mesh.positions[3 * v], r.mesh.positions[3 * v + 1], r.mesh.positions[3 * v + 2]], 0.05)) locked[v] = 1;
    const sc = new SculptMesh(r.mesh, locked);
    const v0 = signedVolume(sc.mesh);
    const before = sc.positions.slice();
    sc.beginStroke();
    for (let i = 0; i < 5; i++) sc.inflate(center, face, { radius: 6, strength: 0.6 }, 1);
    const v1 = signedVolume(sc.mesh);
    expect(v1).toBeGreaterThan(v0 + 5);
    let maxFar = 0, lockedMoved = 0;
    for (let v = 0; v < locked.length; v++) {
      const d = Math.hypot(sc.positions[3 * v] - before[3 * v], sc.positions[3 * v + 1] - before[3 * v + 1], sc.positions[3 * v + 2] - before[3 * v + 2]);
      if (locked[v] && d > 0) lockedMoved++;
      if (Math.hypot(before[3 * v] - center[0], before[3 * v + 1] - center[1], before[3 * v + 2] - center[2]) > 6.001) maxFar = Math.max(maxFar, d);
    }
    expect(lockedMoved).toBe(0);
    expect(maxFar).toBe(0);
    sc.beginStroke();
    for (let i = 0; i < 5; i++) sc.inflate(center, face, { radius: 6, strength: 0.6 }, -1);
    expect(signedVolume(sc.mesh)).toBeLessThan(v1 - 5);
    sc.beginStroke();
    sc.smooth(center, face, { radius: 6, strength: 1 });
    sc.beginStroke();
    const n = sc.grabStart(center, face, { radius: 8, strength: 1 });
    expect(n).toBeGreaterThan(20);
    sc.grabMove([axis[0] * 3, axis[1] * 3, axis[2] * 3]);
    const moved = Math.hypot(sc.positions[3 * top] - center[0], sc.positions[3 * top + 1] - center[1], sc.positions[3 * top + 2] - center[2]);
    expect(moved).toBeGreaterThan(2);
    expect(closed(sc.mesh)).toBe(true);
    console.log('sculpt volume', v0.toFixed(0), '->', v1.toFixed(0), '->', signedVolume(sc.mesh).toFixed(0), '; grabbed', n, 'verts, tip moved', moved.toFixed(2));
    // undo returns every stroke
    while (sc.undo()) { /* all */ }
    let diff = 0;
    for (let i = 0; i < before.length; i++) diff = Math.max(diff, Math.abs(sc.positions[i] - before[i]));
    expect(diff).toBe(0);
  });
});

describe('automatic alignment', () => {
  it('pulls a displaced copy of a scan region back onto the scan', async () => {
    const fx = await fixture();
    const mask = new Uint8Array(fx.head.mesh.indices.length / 3);
    const c = fx.head.truth.earCenter; // a region with relief, so the fit cannot slide
    const tris = fx.index.trianglesInSphere(c, 45);
    for (const t of tris) mask[t] = 1;
    const { submesh } = await import('../src/core/mesh/topology');
    const region = submesh(fx.head.mesh, (t) => mask[t] === 1);
    const pose = new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(0.2, 1, 0.3).normalize(), 0.07).setPosition(2.5, -1.5, 2);
    const moved = transformMesh(region, pose);
    const res = alignToScan(moved, fx.index, { keep: 0.8 });
    const back = transformMesh(moved, res.matrix);
    let err = 0;
    for (let i = 0; i < back.positions.length; i += 3) err = Math.max(err, Math.hypot(back.positions[i] - region.positions[i], back.positions[i + 1] - region.positions[i + 1], back.positions[i + 2] - region.positions[i + 2]));
    console.log('ICP rms', res.rms.toFixed(3), 'max residual', err.toFixed(2), 'mm');
    expect(res.rms).toBeLessThan(0.15);
    expect(err).toBeLessThan(1.0);
  });
});
