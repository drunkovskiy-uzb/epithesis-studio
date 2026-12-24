import * as THREE from 'three';
import type { Plane, TriMesh, Vec3 } from '../types';
import { add, addScaled, centroid, dot, normalize, orthoBasis, scale, sub } from '../math/vec';
import { eigenSymmetric } from '../math/eigen';
import { MeshIndex } from '../mesh/MeshIndex';
import { transformMesh, vertCount } from '../mesh/TriMesh';

export const signedDistance = (p: Vec3, plane: Plane): number => dot(sub(p, plane.point), plane.normal);

export const reflectPoint = (p: Vec3, plane: Plane): Vec3 => addScaled(p, plane.normal, -2 * signedDistance(p, plane));

export function reflectionMatrix(plane: Plane): THREE.Matrix4 {
  const [a, b, c] = plane.normal;
  const d = dot(plane.point, plane.normal);
  return new THREE.Matrix4().set(
    1 - 2 * a * a, -2 * a * b, -2 * a * c, 2 * a * d,
    -2 * a * b, 1 - 2 * b * b, -2 * b * c, 2 * b * d,
    -2 * a * c, -2 * b * c, 1 - 2 * c * c, 2 * c * d,
    0, 0, 0, 1,
  );
}

/** Mirror a mesh across the plane (winding is fixed so normals stay outward). */
export const mirrorMesh = (mesh: TriMesh, plane: Plane): TriMesh => transformMesh(mesh, reflectionMatrix(plane));

function covariance(pts: Vec3[], c: Vec3): number[][] {
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const p of pts) {
    const d = sub(p, c);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i][j] += d[i] * d[j];
  }
  return m;
}

/**
 * Symmetry plane from clinician landmarks.
 *  - midline points lie on the plane (nasion, nose tip, chin, ...)
 *  - pairs are bilateral landmarks; their midpoint lies on the plane and their
 *    connecting line is parallel to the normal.
 * Needs at least 3 non-collinear on-plane points, or 1 pair.
 */
export function fitPlaneFromLandmarks(midline: Vec3[], pairs: Array<[Vec3, Vec3]>): Plane | null {
  const onPlane = [...midline, ...pairs.map(([a, b]) => scale(add(a, b), 0.5))];
  let pairNormal: Vec3 | null = null;
  if (pairs.length) {
    let s: Vec3 = [0, 0, 0];
    const first = normalize(sub(pairs[0][1], pairs[0][0]));
    for (const [a, b] of pairs) {
      const d = normalize(sub(b, a));
      s = add(s, dot(d, first) < 0 ? scale(d, -1) : d);
    }
    pairNormal = normalize(s);
  }
  if (onPlane.length === 0) return null;
  const c = centroid(onPlane);
  if (onPlane.length >= 3) {
    const e = eigenSymmetric(covariance(onPlane, c));
    const spread = Math.sqrt(Math.max(0, e.values[1]) / onPlane.length);
    if (spread > 1.0) {
      let n = normalize(e.vectors[2] as Vec3);
      if (pairNormal && dot(n, pairNormal) < 0) n = scale(n, -1);
      return { point: c, normal: n };
    }
    if (pairNormal) {
      // collinear on-plane points: keep the line in the plane, take the rest from the pairs
      const lineDir = normalize(e.vectors[0] as Vec3);
      const n = normalize(sub(pairNormal, scale(lineDir, dot(pairNormal, lineDir))));
      return { point: c, normal: n };
    }
    return null;
  }
  if (pairNormal) return { point: c, normal: pairNormal };
  return null;
}

/** Least-squares rigid transform mapping points `from` onto `to` (Horn's quaternion method). */
export function rigidFit(from: Vec3[], to: Vec3[]): THREE.Matrix4 {
  const cf = centroid(from), ct = centroid(to);
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let k = 0; k < from.length; k++) {
    const a = sub(from[k], cf), b = sub(to[k], ct);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S[i][j] += a[i] * b[j];
  }
  const [Sxx, Sxy, Sxz] = S[0], [Syx, Syy, Syz] = S[1], [Szx, Szy, Szz] = S[2];
  const N = [
    [Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
    [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
    [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy],
    [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz],
  ];
  const q = eigenSymmetric(N).vectors[0];
  const quat = new THREE.Quaternion(q[1], q[2], q[3], q[0]).normalize();
  const R = new THREE.Matrix4().makeRotationFromQuaternion(quat);
  const rc = new THREE.Vector3(...cf).applyMatrix4(R);
  R.setPosition(ct[0] - rc.x, ct[1] - rc.y, ct[2] - rc.z);
  return R;
}

export interface RefineResult {
  plane: Plane;
  /** RMS distance (mm) of the kept mirrored samples to the scan. */
  rms: number;
  iterations: number;
}

/**
 * Refine the plane automatically: mirror the scan, register the mirrored copy to
 * the original with trimmed ICP, and take the plane half-way. The trimming
 * ignores the asymmetric part (healthy ear vs. defect).
 */
export function refinePlaneICP(
  mesh: TriMesh, index: MeshIndex, plane: Plane,
  opts: { samples?: number; iterations?: number; keep?: number } = {},
): RefineResult {
  const nV = vertCount(mesh);
  const nS = Math.min(opts.samples ?? 4000, nV);
  const keep = opts.keep ?? 0.7;
  const maxIter = opts.iterations ?? 30;
  const src: Vec3[] = [];
  const step = nV / nS;
  for (let k = 0; k < nS; k++) {
    const i = Math.floor(k * step);
    src.push([mesh.positions[3 * i], mesh.positions[3 * i + 1], mesh.positions[3 * i + 2]]);
  }
  const mirrored = src.map((p) => reflectPoint(p, plane));
  const T = new THREE.Matrix4();
  const v = new THREE.Vector3();
  let rms = Infinity, it = 0;
  for (; it < maxIter; it++) {
    const cur: Vec3[] = mirrored.map((p) => { v.set(p[0], p[1], p[2]).applyMatrix4(T); return [v.x, v.y, v.z] as Vec3; });
    const pairs = cur.map((p, i) => ({ i, hit: index.closest(p)! })).sort((a, b) => a.hit.distance - b.hit.distance);
    const kept = pairs.slice(0, Math.max(10, Math.floor(pairs.length * keep)));
    const newRms = Math.sqrt(kept.reduce((s, k) => s + k.hit.distance * k.hit.distance, 0) / kept.length);
    const delta = rigidFit(kept.map((k) => cur[k.i]), kept.map((k) => k.hit.point));
    T.premultiply(delta);
    const improved = rms - newRms;
    rms = newRms;
    if (it > 2 && improved < 1e-4) break;
  }
  // The composite (mirror, then T) is again close to a reflection; recover its plane.
  const diffs: Vec3[] = [], mids: Vec3[] = [];
  for (let k = 0; k < src.length; k++) {
    v.set(mirrored[k][0], mirrored[k][1], mirrored[k][2]).applyMatrix4(T);
    const m: Vec3 = [v.x, v.y, v.z];
    diffs.push(sub(src[k], m));
    mids.push(scale(add(src[k], m), 0.5));
  }
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const d of diffs) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i][j] += d[i] * d[j];
  let n = normalize(eigenSymmetric(C).vectors[0] as Vec3);
  if (dot(n, plane.normal) < 0) n = scale(n, -1);
  return { plane: { point: centroid(mids), normal: n }, rms, iterations: it };
}

/**
 * Manual correction relative to a plane: shift along the normal (mm) and tilt
 * around two in-plane axes (degrees) through the plane point.
 */
export function adjustPlane(plane: Plane, adj: { offset: number; tiltA: number; tiltB: number }): Plane {
  const [u, w] = orthoBasis(plane.normal);
  const q = new THREE.Quaternion()
    .setFromAxisAngle(new THREE.Vector3(...u), (adj.tiltA * Math.PI) / 180)
    .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...w), (adj.tiltB * Math.PI) / 180));
  const n = new THREE.Vector3(...plane.normal).applyQuaternion(q);
  return { point: addScaled(plane.point, plane.normal, adj.offset), normal: normalize([n.x, n.y, n.z]) };
}

/** Angle between plane normals in degrees (sign-agnostic). */
export const planeAngleDeg = (a: Plane, b: Plane): number =>
  (Math.acos(Math.min(1, Math.abs(dot(a.normal, b.normal)))) * 180) / Math.PI;
