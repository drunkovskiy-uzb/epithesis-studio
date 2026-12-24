import type { TriMesh, Vec3 } from '../types';
import type { Topology } from '../mesh/topology';
import { MeshIndex } from '../mesh/MeshIndex';

/**
 * Select the connected surface region around a picked triangle whose triangle
 * centroids lie within `radius` of `center`. Connectivity keeps the selection
 * from jumping to unrelated surfaces that merely pass through the sphere.
 */
export function growSphere(mesh: TriMesh, topo: Topology, seedTri: number, center: Vec3, radius: number): Uint8Array {
  const mask = new Uint8Array(topo.nT);
  const p = mesh.positions, ix = mesh.indices;
  const r2 = radius * radius;
  const inside = (t: number) => {
    const a = ix[3 * t] * 3, b = ix[3 * t + 1] * 3, c = ix[3 * t + 2] * 3;
    const x = (p[a] + p[b] + p[c]) / 3 - center[0];
    const y = (p[a + 1] + p[b + 1] + p[c + 1]) / 3 - center[1];
    const z = (p[a + 2] + p[b + 2] + p[c + 2]) / 3 - center[2];
    return x * x + y * y + z * z <= r2;
  };
  const stack = [seedTri];
  mask[seedTri] = 1;
  while (stack.length) {
    const t = stack.pop()!;
    for (let k = 0; k < 3; k++) {
      const tw = topo.twin[3 * t + k];
      if (tw < 0) continue;
      const nt = (tw / 3) | 0;
      if (!mask[nt] && inside(nt)) { mask[nt] = 1; stack.push(nt); }
    }
  }
  return mask;
}

/** Paint (value 1) or erase (value 0) all triangles touching a brush sphere. Returns the number changed. */
export function brush(mask: Uint8Array, index: MeshIndex, center: Vec3, radius: number, value: 0 | 1): number {
  let changed = 0;
  for (const t of index.trianglesInSphere(center, radius)) {
    if (mask[t] !== value) { mask[t] = value; changed++; }
  }
  return changed;
}

export const countSelected = (mask: Uint8Array): number => {
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n;
};
