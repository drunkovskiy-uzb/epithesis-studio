import * as THREE from 'three';
import type { Vec3 } from '../types';
import { add, cross, dot, normalize, sub } from '../math/vec';
import { MeshIndex } from '../mesh/MeshIndex';

/**
 * Closed margin curve through the clinician's points: a centripetal Catmull-Rom
 * spline sampled every `spacing` mm and snapped onto the scan surface.
 */
export function buildMarginLoop(points: Vec3[], index: MeshIndex, spacing = 0.75): Vec3[] {
  if (points.length < 3) return [];
  const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)), true, 'centripetal');
  const n = Math.max(24, Math.ceil(curve.getLength() / spacing));
  const out: Vec3[] = [];
  for (const q of curve.getSpacedPoints(n).slice(0, n)) {
    const hit = index.closest([q.x, q.y, q.z]);
    out.push(hit ? hit.point : [q.x, q.y, q.z]);
  }
  return out;
}

/** Newell normal of a closed 3D polygon (unit length; direction follows the winding). */
export function loopNormal(loop: Vec3[]): Vec3 {
  let n: Vec3 = [0, 0, 0];
  for (let i = 0; i < loop.length; i++) n = add(n, cross(loop[i], loop[(i + 1) % loop.length]));
  return normalize(n);
}

export function distanceToLoop(p: Vec3, loop: Vec3[]): number {
  let best = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    const ab = sub(b, a), ap = sub(p, a);
    const t = Math.max(0, Math.min(1, dot(ap, ab) / (dot(ab, ab) || 1)));
    const dx = ap[0] - ab[0] * t, dy = ap[1] - ab[1] * t, dz = ap[2] - ab[2] * t;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

/** Signed distance to a 2D polygon (flat x,y array): negative inside. */
export function signedDistance2D(x: number, y: number, poly: Float64Array): number {
  const n = poly.length / 2;
  let best = Infinity, inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[2 * i], yi = poly[2 * i + 1], xj = poly[2 * j], yj = poly[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    const ex = xi - xj, ey = yi - yj, px = x - xj, py = y - yj;
    const t = Math.max(0, Math.min(1, (px * ex + py * ey) / (ex * ex + ey * ey || 1)));
    const dx = px - ex * t, dy = py - ey * t;
    const d = dx * dx + dy * dy;
    if (d < best) best = d;
  }
  return inside ? -Math.sqrt(best) : Math.sqrt(best);
}
