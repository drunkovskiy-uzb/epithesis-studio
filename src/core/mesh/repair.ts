import type { TriMesh } from '../types';
import { boundaryEdges, buildTopology, cleanPatch } from './topology';
import { flipWinding, signedVolume, triCount } from './TriMesh';

/**
 * Close small holes with a fan around their centroid. Loops longer than
 * `maxPerimeter` mm are left open (they are the real border of a patch).
 */
export function fillSmallHoles(mesh: TriMesh, maxPerimeter = 20): { mesh: TriMesh; filled: number } {
  const topo = buildTopology(mesh);
  if (!topo.boundaryEdges) return { mesh, filled: 0 };
  // outgoing boundary edges per vertex (several when loops touch at a vertex)
  const out = new Map<number, number[]>();
  for (const [a, b] of boundaryEdges(mesh, topo)) {
    const list = out.get(a);
    if (list) list.push(b); else out.set(a, [b]);
  }
  const pos: number[] = [];
  const tris: number[] = [];
  const p = mesh.positions;
  let nV = p.length / 3, filled = 0;

  const fill = (loop: number[]): void => {
    if (loop.length < 3) return;
    let perimeter = 0, cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i] * 3, b = loop[(i + 1) % loop.length] * 3;
      perimeter += Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1], p[a + 2] - p[b + 2]);
      cx += p[a]; cy += p[a + 1]; cz += p[a + 2];
    }
    if (perimeter > maxPerimeter) return;
    if (loop.length === 3) {
      tris.push(loop[1], loop[0], loop[2]);
    } else {
      pos.push(cx / loop.length, cy / loop.length, cz / loop.length);
      const c = nV++;
      for (let i = 0; i < loop.length; i++) tris.push(loop[(i + 1) % loop.length], loop[i], c);
    }
    filled++;
  };

  // walk the boundary; whenever the path returns to a vertex it already holds, a simple loop closes
  for (const start of out.keys()) {
    while (out.get(start)!.length) {
      const path: number[] = [start];
      const at = new Map<number, number>([[start, 0]]);
      let v = start;
      for (;;) {
        const list = out.get(v);
        if (!list || !list.length) break; // dangling chain, leave it
        v = list.pop()!;
        const seenAt = at.get(v);
        if (seenAt !== undefined) {
          const loop = path.splice(seenAt);
          for (const w of loop) at.delete(w);
          fill(loop);
          if (!path.length) break;
          path.push(v);
          at.set(v, path.length - 1);
          path.pop(); at.delete(v);
          // continue from v, which is the last vertex still on the path side
          path.push(v); at.set(v, path.length - 1);
        } else {
          at.set(v, path.length);
          path.push(v);
        }
      }
    }
  }
  if (!filled) return { mesh, filled: 0 };
  const positions = new Float32Array(p.length + pos.length);
  positions.set(p);
  positions.set(pos, p.length);
  const indices = new Uint32Array(mesh.indices.length + tris.length);
  indices.set(mesh.indices);
  indices.set(tris, mesh.indices.length);
  return { mesh: { positions, indices }, filled };
}

export interface RepairReport {
  /** True when the result has no border at all (a solid model rather than a surface patch). */
  closed: boolean;
  removedTriangles: number;
  filledHoles: number;
}

/**
 * Make an arbitrary imported or selected surface usable for solid modelling:
 * one edge-manifold piece, small holes closed, outward orientation for solids.
 */
export function repairShape(input: TriMesh): { mesh: TriMesh; report: RepairReport } {
  let mesh = cleanPatch(input);
  let filledHoles = 0;
  for (let pass = 0; pass < 12; pass++) {
    const r = fillSmallHoles(mesh);
    if (!r.filled) break;
    filledHoles += r.filled;
    mesh = cleanPatch(r.mesh);
  }
  const closed = buildTopology(mesh).boundaryEdges === 0;
  if (closed && signedVolume(mesh) < 0) {
    mesh = { positions: mesh.positions, indices: mesh.indices.slice() };
    flipWinding(mesh.indices);
  }
  return { mesh, report: { closed, removedTriangles: triCount(input) - triCount(mesh) + 0, filledHoles } };
}

/**
 * Fast decimation by vertex clustering: vertices falling into the same cubic
 * cell of size `cell` mm are merged at their average. Detail smaller than the
 * cell is lost, which is fine for print-resolution work at 0.2-0.3 mm.
 */
export function simplifyByClustering(mesh: TriMesh, cell: number): TriMesh {
  const p = mesh.positions;
  const nV = p.length / 3;
  const remap = new Uint32Array(nV);
  const ids = new Map<number, number>();
  const sum: number[] = [];
  const count: number[] = [];
  const inv = 1 / cell;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  for (let i = 0; i < p.length; i += 3) { if (p[i] < minX) minX = p[i]; if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 2] < minZ) minZ = p[i + 2]; }
  for (let v = 0; v < nV; v++) {
    const x = Math.floor((p[3 * v] - minX) * inv), y = Math.floor((p[3 * v + 1] - minY) * inv), z = Math.floor((p[3 * v + 2] - minZ) * inv);
    const key = (x * 2097152 + y) * 2097152 + z; // exact below 2^53 for < 2^17 cells per axis... kept well within range by mm-scale input
    let id = ids.get(key);
    if (id === undefined) { id = count.length; ids.set(key, id); sum.push(0, 0, 0); count.push(0); }
    sum[3 * id] += p[3 * v]; sum[3 * id + 1] += p[3 * v + 1]; sum[3 * id + 2] += p[3 * v + 2];
    count[id]++;
    remap[v] = id;
  }
  const positions = new Float32Array(count.length * 3);
  for (let i = 0; i < count.length; i++) {
    positions[3 * i] = sum[3 * i] / count[i]; positions[3 * i + 1] = sum[3 * i + 1] / count[i]; positions[3 * i + 2] = sum[3 * i + 2] / count[i];
  }
  const ix = mesh.indices;
  const out = new Uint32Array(ix.length);
  let n = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = remap[ix[t]], b = remap[ix[t + 1]], c = remap[ix[t + 2]];
    if (a === b || b === c || c === a) continue;
    out[n++] = a; out[n++] = b; out[n++] = c;
  }
  return { positions, indices: out.slice(0, n) };
}

