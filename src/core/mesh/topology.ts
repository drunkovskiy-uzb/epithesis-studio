import type { TriMesh } from '../types';
import { compact, triCount, vertCount } from './TriMesh';

export interface Topology {
  nV: number;
  nT: number;
  /** Per half-edge (3 per triangle, edge k goes from corner k to corner k+1): the twin half-edge, or -1 on a boundary. */
  twin: Int32Array;
  boundaryEdges: number;
  /** Edges shared by more than two triangles or by triangles of inconsistent orientation. */
  nonManifoldEdges: number;
}

const next = (h: number) => (h % 3 === 2 ? h - 2 : h + 1);

/**
 * Open-addressing hash of directed edges -> half-edge index, on typed arrays.
 * Orders of magnitude faster than Map for multi-million-triangle scans.
 */
class DirectedEdgeTable {
  private readonly slots: Int32Array;
  private readonly mask: number;
  constructor(private readonly ix: Uint32Array) {
    let size = 16;
    while (size < ix.length * 2) size <<= 1;
    this.slots = new Int32Array(size).fill(-1);
    this.mask = size - 1;
  }
  private hash(a: number, b: number): number {
    let h = (Math.imul(a, 0x9e3779b1) + Math.imul(b, 0x85ebca6b)) | 0;
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12;
    return h & this.mask;
  }
  /** Insert half-edge h (a -> b). Returns the half-edge already stored for that directed edge, or -1. */
  insert(a: number, b: number, h: number): number {
    const { slots, ix, mask } = this;
    let i = this.hash(a, b);
    for (;;) {
      const s = slots[i];
      if (s < 0) { slots[i] = h; return -1; }
      if (ix[s] === a && ix[next(s)] === b) return s;
      i = (i + 1) & mask;
    }
  }
  find(a: number, b: number): number {
    const { slots, ix, mask } = this;
    let i = this.hash(a, b);
    for (;;) {
      const s = slots[i];
      if (s < 0) return -1;
      if (ix[s] === a && ix[next(s)] === b) return s;
      i = (i + 1) & mask;
    }
  }
}

export function buildTopology(mesh: TriMesh): Topology {
  const nV = vertCount(mesh), nT = triCount(mesh);
  const ix = mesh.indices;
  const twin = new Int32Array(nT * 3).fill(-1);
  const table = new DirectedEdgeTable(ix);
  const duplicate = new Uint8Array(ix.length);
  let nonManifold = 0;
  for (let h = 0; h < ix.length; h++) {
    if (table.insert(ix[h], ix[next(h)], h) >= 0) { duplicate[h] = 1; nonManifold++; }
  }
  let boundary = 0;
  for (let h = 0; h < ix.length; h++) {
    if (duplicate[h]) continue; // duplicate directed edge, left unpaired
    const t = table.find(ix[next(h)], ix[h]);
    if (t < 0) boundary++;
    else twin[h] = t;
  }
  return { nV, nT, twin, boundaryEdges: boundary, nonManifoldEdges: nonManifold };
}

/** Label triangles by edge-connected component. */
export function components(topo: Topology): { labels: Int32Array; sizes: number[] } {
  const labels = new Int32Array(topo.nT).fill(-1);
  const sizes: number[] = [];
  const stack: number[] = [];
  for (let s = 0; s < topo.nT; s++) {
    if (labels[s] >= 0) continue;
    const id = sizes.length;
    let size = 0;
    labels[s] = id;
    stack.push(s);
    while (stack.length) {
      const t = stack.pop()!;
      size++;
      for (let k = 0; k < 3; k++) {
        const tw = topo.twin[3 * t + k];
        if (tw < 0) continue;
        const nt = (tw / 3) | 0;
        if (labels[nt] < 0) { labels[nt] = id; stack.push(nt); }
      }
    }
    sizes.push(size);
  }
  return { labels, sizes };
}

/** Directed boundary edges [from, to] in triangle orientation. */
export function boundaryEdges(mesh: TriMesh, topo: Topology): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const ix = mesh.indices;
  for (let h = 0; h < ix.length; h++) if (topo.twin[h] < 0) out.push([ix[h], ix[next(h)]]);
  return out;
}

/** Keep a subset of triangles as a new compacted mesh. */
export function submesh(mesh: TriMesh, keep: (tri: number) => boolean): TriMesh {
  const ix = mesh.indices;
  const out = new Uint32Array(ix.length);
  let n = 0;
  for (let t = 0; t < ix.length / 3; t++) {
    if (!keep(t)) continue;
    out[n++] = ix[3 * t]; out[n++] = ix[3 * t + 1]; out[n++] = ix[3 * t + 2];
  }
  return compact({ positions: mesh.positions, indices: out.slice(0, n) });
}

/**
 * Make an open patch safe for solid construction: drop degenerate triangles and
 * triangles that break edge-manifoldness, then keep the largest connected piece.
 */
export function cleanPatch(mesh: TriMesh): TriMesh {
  const ix = mesh.indices;
  // pass 1: drop degenerate triangles
  const valid = new Uint32Array(ix.length);
  let n = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t], b = ix[t + 1], c = ix[t + 2];
    if (a === b || b === c || c === a) continue;
    valid[n++] = a; valid[n++] = b; valid[n++] = c;
  }
  // pass 2: drop triangles that repeat a directed edge (non-manifold or flipped)
  const src = valid.subarray(0, n);
  const table = new DirectedEdgeTable(src);
  const kept = new Uint32Array(n);
  let k = 0;
  for (let t = 0; t < n; t += 3) {
    const a = src[t], b = src[t + 1], c = src[t + 2];
    if (table.find(a, b) >= 0 || table.find(b, c) >= 0 || table.find(c, a) >= 0) continue;
    table.insert(a, b, t); table.insert(b, c, t + 1); table.insert(c, a, t + 2);
    kept[k++] = a; kept[k++] = b; kept[k++] = c;
  }
  const m: TriMesh = { positions: mesh.positions, indices: kept.slice(0, k) };
  const topo = buildTopology(m);
  const comp = components(topo);
  if (comp.sizes.length <= 1) return compact(m);
  let best = 0;
  for (let i = 1; i < comp.sizes.length; i++) if (comp.sizes[i] > comp.sizes[best]) best = i;
  return submesh(m, (t) => comp.labels[t] === best);
}

/** Vertex neighbour lists in CSR form. */
export function vertexNeighbors(mesh: TriMesh): { offsets: Uint32Array; list: Uint32Array } {
  const nV = vertCount(mesh), ix = mesh.indices;
  const sets: Set<number>[] = Array.from({ length: nV }, () => new Set<number>());
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t], b = ix[t + 1], c = ix[t + 2];
    sets[a].add(b); sets[a].add(c); sets[b].add(a); sets[b].add(c); sets[c].add(a); sets[c].add(b);
  }
  const offsets = new Uint32Array(nV + 1);
  for (let v = 0; v < nV; v++) offsets[v + 1] = offsets[v] + sets[v].size;
  const list = new Uint32Array(offsets[nV]);
  for (let v = 0; v < nV; v++) { let o = offsets[v]; for (const n of sets[v]) list[o++] = n; }
  return { offsets, list };
}
