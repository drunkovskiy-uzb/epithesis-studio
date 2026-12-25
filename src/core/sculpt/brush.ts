import type { TriMesh, Vec3 } from '../types';
import { vertexNeighbors } from '../mesh/topology';
import { vertexNormals } from '../mesh/TriMesh';

export type SculptToolId = 'grab' | 'add' | 'remove' | 'smooth';

export interface BrushParams {
  radius: number;
  /** 0..1 */
  strength: number;
}

/**
 * Free-form editing of a triangle mesh by moving vertices (grab, add wax,
 * remove wax, smooth). Topology never changes, so a closed mesh stays closed.
 * Geometry only: texture is a separate, later layer.
 */
export class SculptMesh {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  /** 1 = vertex is protected (fitting surface, sockets). */
  locked: Uint8Array;
  private readonly nb: { offsets: Uint32Array; list: Uint32Array };
  private readonly vertTris: { offsets: Uint32Array; list: Uint32Array };
  private normals: Float32Array;
  private undoStack: Float32Array[] = [];
  private redoStack: Float32Array[] = [];
  private mark: Uint32Array;
  private stamp = 0;
  // grab state
  private grabVerts: Uint32Array | null = null;
  private grabWeights: Float32Array | null = null;
  private grabOrigin: Float32Array | null = null;

  constructor(mesh: TriMesh, locked?: Uint8Array) {
    this.positions = mesh.positions.slice();
    this.indices = mesh.indices;
    const nV = this.positions.length / 3;
    this.locked = locked ?? new Uint8Array(nV);
    this.nb = vertexNeighbors(mesh);
    this.mark = new Uint32Array(nV);
    this.normals = vertexNormals(this.mesh);
    const count = new Uint32Array(nV + 1);
    for (let i = 0; i < this.indices.length; i++) count[this.indices[i] + 1]++;
    for (let v = 0; v < nV; v++) count[v + 1] += count[v];
    const list = new Uint32Array(this.indices.length), fill = count.slice(0, nV);
    for (let i = 0; i < this.indices.length; i++) list[fill[this.indices[i]]++] = (i / 3) | 0;
    this.vertTris = { offsets: count, list };
  }

  get mesh(): TriMesh { return { positions: this.positions, indices: this.indices }; }
  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
  get edited(): boolean { return this.undoStack.length > 0; }

  /** Call once before a stroke: stores an undo snapshot. */
  beginStroke(): void {
    this.undoStack.push(this.positions.slice());
    if (this.undoStack.length > 20) this.undoStack.shift();
    this.redoStack = [];
    this.grabVerts = null;
  }

  undo(): boolean {
    const s = this.undoStack.pop();
    if (!s) return false;
    this.redoStack.push(this.positions.slice());
    this.positions.set(s);
    this.normals = vertexNormals(this.mesh);
    return true;
  }

  redo(): boolean {
    const s = this.redoStack.pop();
    if (!s) return false;
    this.undoStack.push(this.positions.slice());
    this.positions.set(s);
    this.normals = vertexNormals(this.mesh);
    return true;
  }

  /**
   * Vertices connected to the triangle `face` through the surface and within
   * `radius` of `center` (so a brush never reaches through a thin wall).
   */
  region(center: Vec3, face: number, radius: number): { verts: Uint32Array; weights: Float32Array } {
    const p = this.positions, r2 = radius * radius;
    const stamp = ++this.stamp;
    const queue: number[] = [];
    const verts: number[] = [], weights: number[] = [];
    const visit = (v: number) => {
      if (this.mark[v] === stamp) return;
      this.mark[v] = stamp;
      const d2 = (p[3 * v] - center[0]) ** 2 + (p[3 * v + 1] - center[1]) ** 2 + (p[3 * v + 2] - center[2]) ** 2;
      if (d2 > r2) return;
      queue.push(v);
      if (this.locked[v]) return;
      const t = 1 - Math.sqrt(d2) / radius;
      verts.push(v);
      weights.push(t * t * (3 - 2 * t));
    };
    // seed with the hit triangle even when the brush is smaller than the triangle
    for (let k = 0; k < 3; k++) { const v = this.indices[3 * face + k]; this.mark[v] = stamp; queue.push(v);
      if (!this.locked[v]) { const d = Math.hypot(p[3 * v] - center[0], p[3 * v + 1] - center[1], p[3 * v + 2] - center[2]); if (d <= radius) { const t = 1 - d / radius; verts.push(v); weights.push(t * t * (3 - 2 * t)); } } }
    while (queue.length) {
      const v = queue.pop()!;
      for (let o = this.nb.offsets[v]; o < this.nb.offsets[v + 1]; o++) visit(this.nb.list[o]);
    }
    return { verts: Uint32Array.from(verts), weights: Float32Array.from(weights) };
  }

  private refreshNormals(verts: Uint32Array): void {
    const p = this.positions, ix = this.indices, n = this.normals;
    const stamp = ++this.stamp;
    const touch: number[] = [];
    for (const v of verts) {
      if (this.mark[v] !== stamp) { this.mark[v] = stamp; touch.push(v); }
      for (let o = this.nb.offsets[v]; o < this.nb.offsets[v + 1]; o++) { const u = this.nb.list[o]; if (this.mark[u] !== stamp) { this.mark[u] = stamp; touch.push(u); } }
    }
    for (const v of touch) {
      let nx = 0, ny = 0, nz = 0;
      for (let o = this.vertTris.offsets[v]; o < this.vertTris.offsets[v + 1]; o++) {
        const t = this.vertTris.list[o] * 3, a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
        const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
        const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
        nx += uy * vz - uz * vy; ny += uz * vx - ux * vz; nz += ux * vy - uy * vx;
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      n[3 * v] = nx / l; n[3 * v + 1] = ny / l; n[3 * v + 2] = nz / l;
    }
  }

  /** Vertex normals (kept up to date around edited vertices). */
  get vertexNormals(): Float32Array { return this.normals; }

  /** Add (+1) or remove (-1) material: push the surface along its averaged normal. */
  inflate(center: Vec3, face: number, params: BrushParams, sign: 1 | -1): number {
    const { verts, weights } = this.region(center, face, params.radius);
    if (!verts.length) return 0;
    const p = this.positions, n = this.normals;
    let ax = 0, ay = 0, az = 0;
    for (let i = 0; i < verts.length; i++) { const v = verts[i] * 3, w = weights[i]; ax += n[v] * w; ay += n[v + 1] * w; az += n[v + 2] * w; }
    const l = Math.hypot(ax, ay, az) || 1;
    ax /= l; ay /= l; az /= l;
    const amount = sign * params.strength * params.radius * 0.12;
    for (let i = 0; i < verts.length; i++) {
      const v = verts[i] * 3, w = weights[i] * amount;
      // blend of the brush direction and the local normal keeps the bump round
      p[v] += (0.6 * ax + 0.4 * n[v]) * w; p[v + 1] += (0.6 * ay + 0.4 * n[v + 1]) * w; p[v + 2] += (0.6 * az + 0.4 * n[v + 2]) * w;
    }
    this.refreshNormals(verts);
    return verts.length;
  }

  /** Relax the surface towards the average of neighbouring vertices. */
  smooth(center: Vec3, face: number, params: BrushParams): number {
    const { verts, weights } = this.region(center, face, params.radius);
    if (!verts.length) return 0;
    const p = this.positions, tmp = new Float32Array(verts.length * 3);
    for (let it = 0; it < 2; it++) {
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i];
        let sx = 0, sy = 0, sz = 0;
        const o0 = this.nb.offsets[v], o1 = this.nb.offsets[v + 1];
        for (let o = o0; o < o1; o++) { const u = this.nb.list[o] * 3; sx += p[u]; sy += p[u + 1]; sz += p[u + 2]; }
        const c = o1 - o0 || 1, w = Math.min(1, params.strength) * 0.7 * weights[i];
        tmp[3 * i] = p[3 * v] + (sx / c - p[3 * v]) * w;
        tmp[3 * i + 1] = p[3 * v + 1] + (sy / c - p[3 * v + 1]) * w;
        tmp[3 * i + 2] = p[3 * v + 2] + (sz / c - p[3 * v + 2]) * w;
      }
      for (let i = 0; i < verts.length; i++) { const v = verts[i] * 3; p[v] = tmp[3 * i]; p[v + 1] = tmp[3 * i + 1]; p[v + 2] = tmp[3 * i + 2]; }
    }
    this.refreshNormals(verts);
    return verts.length;
  }

  /** Start a grab: fixes the affected region and its falloff. */
  grabStart(center: Vec3, face: number, params: BrushParams): number {
    const { verts, weights } = this.region(center, face, params.radius);
    this.grabVerts = verts;
    this.grabWeights = weights;
    this.grabOrigin = new Float32Array(verts.length * 3);
    for (let i = 0; i < verts.length; i++) { const v = verts[i] * 3; this.grabOrigin[3 * i] = this.positions[v]; this.grabOrigin[3 * i + 1] = this.positions[v + 1]; this.grabOrigin[3 * i + 2] = this.positions[v + 2]; }
    return verts.length;
  }

  /** Move the grabbed region by `delta` (total displacement since grabStart). */
  grabMove(delta: Vec3): void {
    if (!this.grabVerts || !this.grabWeights || !this.grabOrigin) return;
    const p = this.positions;
    for (let i = 0; i < this.grabVerts.length; i++) {
      const v = this.grabVerts[i] * 3, w = this.grabWeights[i];
      p[v] = this.grabOrigin[3 * i] + delta[0] * w; p[v + 1] = this.grabOrigin[3 * i + 1] + delta[1] * w; p[v + 2] = this.grabOrigin[3 * i + 2] + delta[2] * w;
    }
    this.refreshNormals(this.grabVerts);
  }
}
