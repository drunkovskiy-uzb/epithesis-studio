import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import type { TriMesh } from '../types';
import { compact, fromBufferGeometry } from '../mesh/TriMesh';

export type MeshFormat = 'stl' | 'obj' | 'ply';

export const UNIT_SCALE: Record<string, number> = { mm: 1, cm: 10, m: 1000, inch: 25.4 };

export function formatFromName(name: string): MeshFormat {
  const ext = name.toLowerCase().split('.').pop();
  if (ext === 'stl' || ext === 'obj' || ext === 'ply') return ext;
  throw new Error(`Unsupported file type ".${ext}". Use STL, OBJ or PLY.`);
}

/** Parse a scan file entirely in memory. Result is welded and indexed. */
export function parseMesh(data: ArrayBuffer, format: MeshFormat): TriMesh {
  let mesh: TriMesh;
  if (format === 'stl') {
    mesh = fromBufferGeometry(new STLLoader().parse(data));
  } else if (format === 'ply') {
    const g = new PLYLoader().parse(data);
    if (!g.index && g.getAttribute('position').count % 3 !== 0) throw new Error('PLY file contains no triangles (point cloud?)');
    mesh = fromBufferGeometry(g);
  } else {
    mesh = parseObj(data);
  }
  if (mesh.indices.length === 0) throw new Error('File contains no triangles');
  return mesh;
}

/**
 * Fast OBJ reader: positions and faces only (normals, UVs, groups and materials
 * are ignored). Polygons are fan-triangulated. Handles multi-million-face files
 * that the generic loader cannot hold in memory.
 */
export function parseObj(data: ArrayBuffer): TriMesh {
  const bytes = new Uint8Array(data);
  const n = bytes.length;
  let pos = new Float64Array(1 << 16), nPos = 0;
  let idx = new Uint32Array(1 << 16), nIdx = 0;
  const poly: number[] = [];
  const dec = new TextDecoder();
  let i = 0;
  while (i < n) {
    let e = i;
    while (e < n && bytes[e] !== 10) e++;
    const c0 = bytes[i], c1 = bytes[i + 1];
    if (c0 === 118 /* v */ && (c1 === 32 || c1 === 9)) {
      const parts = dec.decode(bytes.subarray(i + 2, e)).trim().split(/\s+/);
      if (nPos + 3 > pos.length) { const g = new Float64Array(pos.length * 2); g.set(pos); pos = g; }
      pos[nPos++] = +parts[0]; pos[nPos++] = +parts[1]; pos[nPos++] = +parts[2];
    } else if (c0 === 102 /* f */ && (c1 === 32 || c1 === 9)) {
      // parse integers in place: take the first number of each v/vt/vn group
      poly.length = 0;
      let k = i + 2;
      while (k < e) {
        while (k < e && (bytes[k] === 32 || bytes[k] === 9 || bytes[k] === 13)) k++;
        if (k >= e) break;
        let neg = false, val = 0, digits = 0;
        if (bytes[k] === 45) { neg = true; k++; }
        while (k < e && bytes[k] >= 48 && bytes[k] <= 57) { val = val * 10 + (bytes[k] - 48); k++; digits++; }
        while (k < e && bytes[k] !== 32 && bytes[k] !== 9 && bytes[k] !== 13) k++;
        if (digits) poly.push(neg ? nPos / 3 - val : val - 1);
      }
      for (let t = 1; t + 1 < poly.length; t++) {
        if (nIdx + 3 > idx.length) { const g = new Uint32Array(idx.length * 2); g.set(idx); idx = g; }
        idx[nIdx++] = poly[0]; idx[nIdx++] = poly[t]; idx[nIdx++] = poly[t + 1];
      }
    }
    i = e + 1;
  }
  const count = nPos / 3;
  for (let t = 0; t < nIdx; t++) if (idx[t] >= count) throw new Error('OBJ file references a missing vertex');
  return weldIndexed(pos.subarray(0, nPos), idx.subarray(0, nIdx));
}

/** Weld for already-indexed data: only merges exact duplicates, cheap for big files. */
function weldIndexed(positions: Float64Array, indices: Uint32Array): TriMesh {
  const tris: number[] = [];
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    if (a !== b && b !== c && c !== a) tris.push(a, b, c);
  }
  return compact({ positions: new Float32Array(positions), indices: new Uint32Array(tris) });
}
