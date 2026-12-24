import type { TriMesh } from '../types';
import { compact, vertCount } from './TriMesh';

/**
 * Cut a mesh along the zero level of a per-vertex scalar field and keep the
 * negative side. Cut triangles are split exactly, so the new border is smooth
 * instead of following mesh edges. Returns the field on the new vertices too.
 */
export function clipByScalar(
  mesh: TriMesh, f: ArrayLike<number>, tol = 1e-5,
): { mesh: TriMesh; values: Float32Array } {
  const nV = vertCount(mesh);
  const pos: number[] = Array.from(mesh.positions);
  const val: number[] = Array.from(f);
  // vertices within `tol` of the cut are snapped onto it, which avoids sliver triangles
  for (let i = 0; i < nV; i++) if (Math.abs(val[i]) <= tol) val[i] = 0;
  const ix = mesh.indices;
  const out: number[] = [];
  const cuts = new Map<number, number>();

  const cut = (i: number, j: number): number => {
    const key = i < j ? i * nV + j : j * nV + i;
    let id = cuts.get(key);
    if (id !== undefined) return id;
    const t = val[i] / (val[i] - val[j]);
    id = pos.length / 3;
    pos.push(
      pos[3 * i] + (pos[3 * j] - pos[3 * i]) * t,
      pos[3 * i + 1] + (pos[3 * j + 1] - pos[3 * i + 1]) * t,
      pos[3 * i + 2] + (pos[3 * j + 2] - pos[3 * i + 2]) * t,
    );
    val.push(0);
    cuts.set(key, id);
    return id;
  };

  const poly: number[] = [];
  for (let t = 0; t < ix.length; t += 3) {
    const v0 = ix[t], v1 = ix[t + 1], v2 = ix[t + 2];
    if (!(val[v0] < 0 || val[v1] < 0 || val[v2] < 0)) continue;
    poly.length = 0;
    for (let k = 0; k < 3; k++) {
      const a = k === 0 ? v0 : k === 1 ? v1 : v2;
      const b = k === 0 ? v1 : k === 1 ? v2 : v0;
      if (val[a] <= 0) poly.push(a);
      if ((val[a] < 0 && val[b] > 0) || (val[a] > 0 && val[b] < 0)) poly.push(cut(a, b));
    }
    for (let k = 1; k + 1 < poly.length; k++) out.push(poly[0], poly[k], poly[k + 1]);
  }
  const full: TriMesh = { positions: new Float32Array(pos), indices: new Uint32Array(out) };
  // compact while carrying the scalar along
  const used = new Int32Array(pos.length / 3).fill(-1);
  let n = 0;
  for (let i = 0; i < out.length; i++) if (used[out[i]] < 0) used[out[i]] = n++;
  const values = new Float32Array(n);
  for (let i = 0; i < used.length; i++) if (used[i] >= 0) values[used[i]] = val[i];
  return { mesh: compact(full), values };
}
