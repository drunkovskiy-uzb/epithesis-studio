import { describe, expect, it } from 'vitest';
import { fixture } from './helpers';
import { adjustPlane, fitPlaneFromLandmarks, planeAngleDeg, refinePlaneICP, reflectPoint, signedDistance } from '../src/core/symmetry/plane';
import type { Vec3 } from '../src/core/types';

describe('step 2: symmetry plane', () => {
  it('fits the plane from midline points', async () => {
    const { head } = await fixture();
    const plane = fitPlaneFromLandmarks(head.truth.midline, [])!;
    expect(planeAngleDeg(plane, head.truth.plane)).toBeLessThan(0.5);
    expect(Math.abs(signedDistance(head.truth.plane.point, plane))).toBeLessThan(0.5);
  });

  it('fits from a single bilateral pair, and from a pair plus collinear midline points', async () => {
    const { head } = await fixture();
    const p1 = fitPlaneFromLandmarks([], head.truth.pairs)!;
    expect(planeAngleDeg(p1, head.truth.plane)).toBeLessThan(1);
    const p2 = fitPlaneFromLandmarks(head.truth.midline.slice(0, 1), head.truth.pairs)!;
    expect(planeAngleDeg(p2, head.truth.plane)).toBeLessThan(1);
  });

  it('refuses under-determined input', () => {
    expect(fitPlaneFromLandmarks([[0, 0, 0], [1, 0, 0]], [])).toBeNull();
    expect(fitPlaneFromLandmarks([[0, 0, 0], [10, 0, 0], [20, 0, 0]], [])).toBeNull();
  });

  it('ICP refinement recovers the plane from sloppy landmarks', async () => {
    const { head, index } = await fixture();
    // landmarks clicked 3-4 mm off the midline
    const off = (p: Vec3, d: number): Vec3 => [p[0] + head.truth.plane.normal[0] * d, p[1] + head.truth.plane.normal[1] * d, p[2] + head.truth.plane.normal[2] * d];
    const sloppy = fitPlaneFromLandmarks([off(head.truth.midline[0], 4), off(head.truth.midline[1], -3), off(head.truth.midline[2], 3.5), off(head.truth.midline[3], -2)], [])!;
    const before = planeAngleDeg(sloppy, head.truth.plane);
    expect(before).toBeGreaterThan(1);
    const r = refinePlaneICP(head.mesh, index, sloppy);
    const after = planeAngleDeg(r.plane, head.truth.plane);
    console.log(`plane error: ${before.toFixed(2)} deg -> ${after.toFixed(2)} deg, offset ${Math.abs(signedDistance(head.truth.plane.point, r.plane)).toFixed(2)} mm, rms ${r.rms.toFixed(3)} mm, ${r.iterations} it`);
    expect(after).toBeLessThan(0.5);
    expect(Math.abs(signedDistance(head.truth.plane.point, r.plane))).toBeLessThan(0.5);
  });

  it('manual correction shifts and tilts', async () => {
    const { head } = await fixture();
    const p = adjustPlane(head.truth.plane, { offset: 2, tiltA: 0, tiltB: 0 });
    expect(signedDistance(p.point, head.truth.plane)).toBeCloseTo(2, 5);
    const q = adjustPlane(head.truth.plane, { offset: 0, tiltA: 3, tiltB: 0 });
    expect(planeAngleDeg(q, head.truth.plane)).toBeCloseTo(3, 3);
    const r = reflectPoint(reflectPoint([1, 2, 3], p), p);
    expect(r[0]).toBeCloseTo(1, 4); expect(r[1]).toBeCloseTo(2, 4); expect(r[2]).toBeCloseTo(3, 4);
  });
});
