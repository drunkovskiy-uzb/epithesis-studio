import type { TriMesh } from '../types';

/** Binary STL (millimetres). */
export function exportBinaryStl(mesh: TriMesh, header = 'Epithesis Studio - units: mm'): ArrayBuffer {
  const nT = mesh.indices.length / 3;
  const buf = new ArrayBuffer(84 + nT * 50);
  const view = new DataView(buf);
  for (let i = 0; i < Math.min(79, header.length); i++) view.setUint8(i, header.charCodeAt(i) & 0x7f);
  view.setUint32(80, nT, true);
  const p = mesh.positions, ix = mesh.indices;
  let o = 84;
  for (let t = 0; t < nT; t++) {
    const a = ix[3 * t] * 3, b = ix[3 * t + 1] * 3, c = ix[3 * t + 2] * 3;
    const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
    const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    view.setFloat32(o, nx, true); view.setFloat32(o + 4, ny, true); view.setFloat32(o + 8, nz, true);
    o += 12;
    for (const v of [a, b, c]) {
      view.setFloat32(o, p[v], true); view.setFloat32(o + 4, p[v + 1], true); view.setFloat32(o + 8, p[v + 2], true);
      o += 12;
    }
    o += 2;
  }
  return buf;
}
