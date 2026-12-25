import * as THREE from 'three';
import type { TriMesh, Vec3 } from '../types';
import type { MeshIndex } from '../mesh/MeshIndex';
import { rigidFit } from '../symmetry/plane';

/**
 * Rigidly register a shape to a scan with trimmed ICP, starting from its
 * current pose. Only the best-matching fraction `keep` of the samples is used,
 * so the part of the shape that has no counterpart on the scan (the missing
 * ear or nose itself) does not pull the fit.
 *
 * Returns the correction matrix to apply on top of the current pose.
 */
export function alignToScan(
  shape: TriMesh, scan: MeshIndex, opts: { samples?: number; iterations?: number; keep?: number; maxDistance?: number } = {},
): { matrix: THREE.Matrix4; rms: number; used: number } {
  const samples = opts.samples ?? 3000, keep = opts.keep ?? 0.35, iterations = opts.iterations ?? 30;
  const nV = shape.positions.length / 3;
  const stride = Math.max(1, Math.floor(nV / samples));
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i < nV; i += stride) pts.push(new THREE.Vector3(shape.positions[3 * i], shape.positions[3 * i + 1], shape.positions[3 * i + 2]));
  const total = new THREE.Matrix4();
  let rms = Infinity, used = 0;
  for (let it = 0; it < iterations; it++) {
    const pairs: Array<{ d: number; from: Vec3; to: Vec3 }> = [];
    for (const p of pts) {
      const hit = scan.closest([p.x, p.y, p.z], opts.maxDistance ?? Infinity);
      if (hit) pairs.push({ d: hit.distance, from: [p.x, p.y, p.z], to: hit.point });
    }
    if (pairs.length < 12) break;
    pairs.sort((a, b) => a.d - b.d);
    const kept = pairs.slice(0, Math.max(12, Math.floor(pairs.length * keep)));
    used = kept.length;
    const next = Math.sqrt(kept.reduce((s, q) => s + q.d * q.d, 0) / kept.length);
    const step = rigidFit(kept.map((q) => q.from), kept.map((q) => q.to));
    for (const p of pts) p.applyMatrix4(step);
    total.premultiply(step);
    if (Math.abs(rms - next) < 1e-4) { rms = next; break; }
    rms = next;
  }
  return { matrix: total, rms, used };
}
