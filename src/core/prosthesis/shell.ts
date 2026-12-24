import type { TriMesh, Vec3 } from '../types';
import { buildTopology, boundaryEdges } from '../mesh/topology';
import { vertCount } from '../mesh/TriMesh';

/** positions + direction * distance (per-vertex directions and/or distances). */
export function offsetPositions(
  positions: Float32Array, dirs: Float32Array | Vec3, dist: Float32Array | number,
): Float32Array {
  const out = new Float32Array(positions.length);
  const perVertexDir = !Array.isArray(dirs);
  for (let i = 0; i < positions.length / 3; i++) {
    const d = typeof dist === 'number' ? dist : dist[i];
    for (let k = 0; k < 3; k++) {
      const dir = perVertexDir ? (dirs as Float32Array)[3 * i + k] : (dirs as Vec3)[k];
      out[3 * i + k] = positions[3 * i + k] + dir * d;
    }
  }
  return out;
}

/**
 * Closed solid between two copies of an open patch: `top` keeps the patch
 * orientation (outward), `bottom` is reversed, and every boundary edge is
 * bridged by a wall. Edge-manifold whenever the patch is.
 */
export function solidBetween(patch: TriMesh, top: Float32Array, bottom: Float32Array): TriMesh {
  const nV = vertCount(patch);
  const positions = new Float32Array(nV * 6);
  positions.set(top, 0);
  positions.set(bottom, nV * 3);
  const ix = patch.indices;
  const border = boundaryEdges(patch, buildTopology(patch));
  const indices = new Uint32Array(ix.length * 2 + border.length * 6);
  indices.set(ix, 0);
  let o = ix.length;
  for (let t = 0; t < ix.length; t += 3) {
    indices[o++] = ix[t] + nV; indices[o++] = ix[t + 2] + nV; indices[o++] = ix[t + 1] + nV;
  }
  for (const [i, j] of border) {
    indices[o++] = j; indices[o++] = i; indices[o++] = i + nV;
    indices[o++] = j; indices[o++] = i + nV; indices[o++] = j + nV;
  }
  return { positions, indices };
}

/** Smooth 0..1 ramp. */
export const smoothstep = (x: number): number => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};
