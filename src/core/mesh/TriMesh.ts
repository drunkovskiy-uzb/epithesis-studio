import * as THREE from 'three';
import type { TriMesh, Vec3 } from '../types';

export const triCount = (m: TriMesh) => m.indices.length / 3;
export const vertCount = (m: TriMesh) => m.positions.length / 3;

/**
 * Merge coincident vertices (within `tol` mm) and drop degenerate triangles.
 * `indices` may be omitted for triangle soup (STL).
 */
export function weld(positions: ArrayLike<number>, indices?: ArrayLike<number> | null, tol = 1e-4): TriMesh {
  const nIn = positions.length / 3;
  const remap = new Uint32Array(nIn);
  const map = new Map<string, number>();
  const out: number[] = [];
  const inv = 1 / tol;
  for (let i = 0; i < nIn; i++) {
    const x = positions[3 * i], y = positions[3 * i + 1], z = positions[3 * i + 2];
    const key = Math.round(x * inv) + ',' + Math.round(y * inv) + ',' + Math.round(z * inv);
    let id = map.get(key);
    if (id === undefined) {
      id = out.length / 3;
      map.set(key, id);
      out.push(x, y, z);
    }
    remap[i] = id;
  }
  const nTri = (indices ? indices.length : nIn) / 3;
  const tris: number[] = [];
  for (let t = 0; t < nTri; t++) {
    const a = remap[indices ? indices[3 * t] : 3 * t];
    const b = remap[indices ? indices[3 * t + 1] : 3 * t + 1];
    const c = remap[indices ? indices[3 * t + 2] : 3 * t + 2];
    if (a === b || b === c || c === a) continue;
    tris.push(a, b, c);
  }
  return compact({ positions: new Float32Array(out), indices: new Uint32Array(tris) });
}

/** Remove vertices not referenced by any triangle. */
export function compact(mesh: TriMesh): TriMesh {
  const nV = vertCount(mesh);
  const remap = new Int32Array(nV).fill(-1);
  let n = 0;
  for (let i = 0; i < mesh.indices.length; i++) {
    const v = mesh.indices[i];
    if (remap[v] < 0) remap[v] = n++;
  }
  if (n === nV) return mesh;
  const positions = new Float32Array(n * 3);
  for (let v = 0; v < nV; v++) {
    const r = remap[v];
    if (r < 0) continue;
    positions[3 * r] = mesh.positions[3 * v];
    positions[3 * r + 1] = mesh.positions[3 * v + 1];
    positions[3 * r + 2] = mesh.positions[3 * v + 2];
  }
  const indices = new Uint32Array(mesh.indices.length);
  for (let i = 0; i < indices.length; i++) indices[i] = remap[mesh.indices[i]];
  return { positions, indices };
}

export function fromBufferGeometry(geom: THREE.BufferGeometry, tol = 1e-4): TriMesh {
  const pos = geom.getAttribute('position');
  if (!pos) throw new Error('Mesh has no vertex positions');
  const arr = new Float64Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    arr[3 * i] = pos.getX(i); arr[3 * i + 1] = pos.getY(i); arr[3 * i + 2] = pos.getZ(i);
  }
  return weld(arr, geom.index ? geom.index.array : null, tol);
}

export function toBufferGeometry(mesh: TriMesh): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/** Area-weighted unit vertex normals. */
export function vertexNormals(mesh: TriMesh): Float32Array {
  const p = mesh.positions, ix = mesh.indices;
  const n = new Float32Array(p.length);
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
    const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  normalizeRows(n);
  return n;
}

export function normalizeRows(n: Float32Array): void {
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
  }
}

/** Sum of triangle area vectors. For an open patch it depends only on the boundary. */
export function vectorArea(mesh: TriMesh): Vec3 {
  const p = mesh.positions, ix = mesh.indices;
  let sx = 0, sy = 0, sz = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
    const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
    sx += e1y * e2z - e1z * e2y; sy += e1z * e2x - e1x * e2z; sz += e1x * e2y - e1y * e2x;
  }
  return [sx / 2, sy / 2, sz / 2];
}

export function surfaceArea(mesh: TriMesh): number {
  const p = mesh.positions, ix = mesh.indices;
  let s = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
    const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
    s += Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x) / 2;
  }
  return s;
}

/** Signed volume (meaningful for closed meshes). */
export function signedVolume(mesh: TriMesh): number {
  const p = mesh.positions, ix = mesh.indices;
  let v = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
       - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
       + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return v / 6;
}

export function bounds(mesh: TriMesh): { min: Vec3; max: Vec3; size: Vec3; center: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (p[i + k] < min[k]) min[k] = p[i + k];
      if (p[i + k] > max[k]) max[k] = p[i + k];
    }
  }
  return {
    min, max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
  };
}

export function meshCentroid(mesh: TriMesh): Vec3 {
  const p = mesh.positions;
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < p.length; i += 3) { x += p[i]; y += p[i + 1]; z += p[i + 2]; }
  const n = Math.max(1, p.length / 3);
  return [x / n, y / n, z / n];
}

/** Apply an affine matrix. Winding is flipped automatically when the matrix mirrors. */
export function transformMesh(mesh: TriMesh, m: THREE.Matrix4): TriMesh {
  const positions = new Float32Array(mesh.positions.length);
  const v = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    v.set(mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]).applyMatrix4(m);
    positions[i] = v.x; positions[i + 1] = v.y; positions[i + 2] = v.z;
  }
  const indices = mesh.indices.slice();
  if (m.determinant() < 0) flipWinding(indices);
  return { positions, indices };
}

export function flipWinding(indices: Uint32Array): void {
  for (let t = 0; t < indices.length; t += 3) {
    const tmp = indices[t + 1]; indices[t + 1] = indices[t + 2]; indices[t + 2] = tmp;
  }
}

export function scaleMesh(mesh: TriMesh, s: number): TriMesh {
  const positions = new Float32Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i++) positions[i] = mesh.positions[i] * s;
  return { positions, indices: mesh.indices };
}
