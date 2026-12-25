import type { TriMesh, Vec3 } from '../types';
import { vertexNeighbors } from '../mesh/topology';

/**
 * Soften a crease (the seam where the anatomy meets the base plate) by
 * Laplacian smoothing inside a band around seam points. Topology is untouched,
 * so a watertight mesh stays watertight.
 *
 * `locked` vertices (fitting surface) never move.
 */
export function blendSeam(
  mesh: TriMesh, seam: Vec3[], opts: { radius: number; iterations?: number; locked?: Uint8Array },
): { positions: Float32Array; moved: number } {
  const nV = mesh.positions.length / 3;
  const out = mesh.positions.slice();
  if (!seam.length || opts.radius <= 0) return { positions: out, moved: 0 };
  const R = opts.radius;
  // hash grid over the seam points
  const cell = R;
  const grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  seam.forEach((s, i) => { const k = key(s[0], s[1], s[2]); (grid.get(k) ?? grid.set(k, []).get(k)!).push(i); });
  const weight = new Float32Array(nV);
  const active: number[] = [];
  for (let v = 0; v < nV; v++) {
    if (opts.locked?.[v]) continue;
    const x = out[3 * v], y = out[3 * v + 1], z = out[3 * v + 2];
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    let d2 = Infinity;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      const list = grid.get(`${cx + i},${cy + j},${cz + k}`);
      if (!list) continue;
      for (const s of list) {
        const p = seam[s];
        const dd = (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2;
        if (dd < d2) d2 = dd;
      }
    }
    if (d2 >= R * R) continue;
    const t = 1 - Math.sqrt(d2) / R;
    weight[v] = t * t * (3 - 2 * t);
    active.push(v);
  }
  if (!active.length) return { positions: out, moved: 0 };
  const nb = vertexNeighbors(mesh);
  const tmp = new Float32Array(active.length * 3);
  const iterations = opts.iterations ?? Math.round(8 + 6 * R);
  for (let it = 0; it < iterations; it++) {
    for (let a = 0; a < active.length; a++) {
      const v = active[a];
      let sx = 0, sy = 0, sz = 0;
      const o0 = nb.offsets[v], o1 = nb.offsets[v + 1];
      for (let o = o0; o < o1; o++) { const n = nb.list[o] * 3; sx += out[n]; sy += out[n + 1]; sz += out[n + 2]; }
      const c = o1 - o0 || 1, w = 0.6 * weight[v];
      tmp[3 * a] = out[3 * v] + (sx / c - out[3 * v]) * w;
      tmp[3 * a + 1] = out[3 * v + 1] + (sy / c - out[3 * v + 1]) * w;
      tmp[3 * a + 2] = out[3 * v + 2] + (sz / c - out[3 * v + 2]) * w;
    }
    for (let a = 0; a < active.length; a++) { const v = active[a]; out[3 * v] = tmp[3 * a]; out[3 * v + 1] = tmp[3 * a + 1]; out[3 * v + 2] = tmp[3 * a + 2]; }
  }
  return { positions: out, moved: active.length };
}
