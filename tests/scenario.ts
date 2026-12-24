import type { Fixture } from './helpers';
import type { TriMesh, Vec3 } from '../src/core/types';
import { addScaled, cross, normalize } from '../src/core/math/vec';
import { growSphere } from '../src/core/selection/region';
import { cleanPatch, submesh } from '../src/core/mesh/topology';
import { mirrorMesh } from '../src/core/symmetry/plane';

/** What a clinician would do on the test head, scripted. */
export function selectEar(fx: Fixture, radius = 38): { mask: Uint8Array; ear: TriMesh } {
  const { head, index, topo } = fx;
  const seed = index.closest(head.truth.earCenter)!;
  const mask = growSphere(head.mesh, topo, seed.faceIndex, head.truth.earCenter, radius);
  return { mask, ear: cleanPatch(submesh(head.mesh, (t) => mask[t] === 1)) };
}

export const mirroredEar = (fx: Fixture): TriMesh => mirrorMesh(selectEar(fx).ear, fx.head.truth.plane);

/** Margin points on an ellipse around the defect, snapped to the scan. */
export function marginPoints(fx: Fixture, n = 14, rUp = 41, rFwd = 33): Vec3[] {
  const { head, index } = fx;
  const out = head.truth.defectOutward;
  const up = head.truth.up;
  const fwd = normalize(cross(up, out));
  const pts: Vec3[] = [];
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2;
    const q = addScaled(addScaled(head.truth.defectCenter, up, Math.cos(a) * rUp), fwd, Math.sin(a) * rFwd);
    pts.push(index.closest(addScaled(q, out, 10))!.point);
  }
  return pts;
}

export function eulerGenus(mesh: TriMesh): number {
  const nV = mesh.positions.length / 3, nF = mesh.indices.length / 3;
  const edges = new Set<number>();
  for (let t = 0; t < mesh.indices.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = mesh.indices[t + k], b = mesh.indices[t + ((k + 1) % 3)];
      edges.add(a < b ? a * nV + b : b * nV + a);
    }
  }
  return (2 - (nV - edges.size + nF)) / 2;
}
