import type { TriMesh, Vec3 } from '../types';
import { centroid, cross, dot, normalize, scale, sub } from '../math/vec';
import { MeshIndex } from '../mesh/MeshIndex';
import { clipByScalar } from '../mesh/clip';
import { loopNormal, signedDistance2D } from './margin';
import { solidBetween } from './shell';

export interface FittingOptions {
  /** Edge length of the generated surfaces, mm. The scan is sampled twice as densely. */
  spacing?: number;
  /** Largest offset radius that will be requested, mm (sizes the sampled area). */
  maxRadius?: number;
  /** Override the insertion axis (unit vector pointing away from the tissue). */
  axis?: Vec3;
  /** Extra 3D points (e.g. the anatomy shape) whose footprint must be sampled too. */
  cover?: Float32Array;
}

/**
 * The defect site as a height field over the margin plane.
 *
 * The scan is sampled by rays along the insertion axis, so undercuts are blocked
 * out and holes in the scan are bridged. Offset surfaces are sphere dilations of
 * that field, which never self-intersect - unlike offsetting along vertex
 * normals, which breaks in pits such as a residual ear canal.
 */
export class FittingField {
  readonly axis: Vec3;
  readonly center: Vec3;
  readonly u: Vec3;
  readonly v: Vec3;
  /** Flat triangulation of the margin interior: (u, v) per vertex. */
  readonly uv: Float32Array;
  readonly indices: Uint32Array;
  /** Per-vertex in-plane distance from the margin (0 on the border), mm. */
  readonly marginDistance: Float32Array;
  /** Share of the area without scan data that had to be interpolated (0..1). */
  readonly missingFraction: number;
  readonly spacing: number;

  private readonly poly: Float64Array;
  private readonly h: Float32Array; // fine height grid, conservative (3x3 max); NO_DATA where the scan has nothing
  private readonly rect: [number, number, number, number];
  private readonly nx: number;
  private readonly ny: number;
  private readonly fs: number;
  private readonly u0: number;
  private readonly v0: number;

  constructor(scanIndex: MeshIndex, loop: Vec3[], opts: FittingOptions = {}) {
    if (loop.length < 3) throw new Error('The margin needs at least 3 points');
    const s = (this.spacing = opts.spacing ?? 0.4);
    const maxRadius = opts.maxRadius ?? 6;
    const c = (this.center = centroid(loop));
    let axis = opts.axis ? normalize(opts.axis) : loopNormal(loop);
    if (!opts.axis) {
      // orient the axis out of the tissue: average scan normal along the margin
      const p = scanIndex.mesh.positions, ix = scanIndex.mesh.indices;
      let side = 0;
      const step = Math.max(1, Math.floor(loop.length / 64));
      for (let k = 0; k < loop.length; k += step) {
        const hit = scanIndex.closest(loop[k]);
        if (!hit) continue;
        const t = hit.faceIndex;
        const A: Vec3 = [p[3 * ix[3 * t]], p[3 * ix[3 * t] + 1], p[3 * ix[3 * t] + 2]];
        const B: Vec3 = [p[3 * ix[3 * t + 1]], p[3 * ix[3 * t + 1] + 1], p[3 * ix[3 * t + 1] + 2]];
        const C: Vec3 = [p[3 * ix[3 * t + 2]], p[3 * ix[3 * t + 2] + 1], p[3 * ix[3 * t + 2] + 2]];
        side += dot(axis, normalize(cross(sub(B, A), sub(C, A))));
      }
      if (side < 0) axis = scale(axis, -1);
    }
    this.axis = axis;
    const ref: Vec3 = Math.abs(axis[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
    const u = (this.u = normalize(cross(axis, ref)));
    const v = (this.v = cross(axis, u));

    const poly = (this.poly = new Float64Array(loop.length * 2));
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity, hMax = -Infinity, hMin = Infinity;
    loop.forEach((q, i) => {
      const d = sub(q, c);
      const pu = dot(d, u), pv = dot(d, v), ph = dot(d, axis);
      poly[2 * i] = pu; poly[2 * i + 1] = pv;
      uMin = Math.min(uMin, pu); uMax = Math.max(uMax, pu);
      vMin = Math.min(vMin, pv); vMax = Math.max(vMax, pv);
      hMin = Math.min(hMin, ph); hMax = Math.max(hMax, ph);
    });

    // --- flat triangulated grid, cut exactly along the margin polygon
    const gx = Math.ceil((uMax - uMin) / s) + 3, gy = Math.ceil((vMax - vMin) / s) + 3;
    const gu0 = uMin - s, gv0 = vMin - s;
    const flat = new Float32Array(gx * gy * 3);
    const f = new Float32Array(gx * gy);
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        const k = j * gx + i;
        flat[3 * k] = gu0 + i * s; flat[3 * k + 1] = gv0 + j * s;
        f[k] = signedDistance2D(flat[3 * k], flat[3 * k + 1], poly);
      }
    }
    const tris: number[] = [];
    for (let j = 0; j + 1 < gy; j++) {
      for (let i = 0; i + 1 < gx; i++) {
        const a = j * gx + i, b = a + 1, d = a + gx, e = d + 1;
        if (f[a] > 2 * s && f[b] > 2 * s && f[d] > 2 * s && f[e] > 2 * s) continue;
        if ((i + j) & 1) tris.push(a, b, e, a, e, d);
        else tris.push(a, b, d, b, e, d);
      }
    }
    const clipped = clipByScalar({ positions: flat, indices: new Uint32Array(tris) }, f, 0.15 * s);
    if (clipped.mesh.indices.length < 30) throw new Error('The margin encloses too little surface');
    const n = clipped.mesh.positions.length / 3;
    this.uv = new Float32Array(n * 2);
    this.marginDistance = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.uv[2 * i] = clipped.mesh.positions[3 * i];
      this.uv[2 * i + 1] = clipped.mesh.positions[3 * i + 1];
      this.marginDistance[i] = Math.max(0, -clipped.values[i]);
    }
    this.indices = clipped.mesh.indices;

    // --- sample the scan along the axis on a finer grid
    const fs = (this.fs = s / 2);
    const pad = maxRadius + 2 * s;
    // sampled rectangle: the margin plus the footprint of the anatomy shape (capped, in case it is far away)
    let ru0 = uMin, ru1 = uMax, rv0 = vMin, rv1 = vMax;
    if (opts.cover) {
      const cap = 90;
      const q = opts.cover, stride = Math.max(1, Math.floor(q.length / 3 / 50000)) * 3;
      for (let i = 0; i < q.length; i += stride) {
        const dx = q[i] - c[0], dy = q[i + 1] - c[1], dz = q[i + 2] - c[2];
        const pu = dx * u[0] + dy * u[1] + dz * u[2], pv = dx * v[0] + dy * v[1] + dz * v[2];
        if (pu < ru0) ru0 = pu; if (pu > ru1) ru1 = pu; if (pv < rv0) rv0 = pv; if (pv > rv1) rv1 = pv;
      }
      ru0 = Math.max(ru0, uMin - cap); ru1 = Math.min(ru1, uMax + cap); rv0 = Math.max(rv0, vMin - cap); rv1 = Math.min(rv1, vMax + cap);
    }
    this.rect = [ru0, ru1, rv0, rv1];
    this.u0 = ru0 - pad; this.v0 = rv0 - pad;
    const nx = (this.nx = Math.ceil((ru1 - ru0 + 2 * pad) / fs) + 1);
    const ny = (this.ny = Math.ceil((rv1 - rv0 + 2 * pad) / fs) + 1);
    const raw = new Float32Array(nx * ny).fill(NaN);
    const reach = Math.max(30, 0.6 * Math.max(uMax - uMin, vMax - vMin));
    const top = hMax + reach, depth = top - (hMin - reach);
    const down = scale(axis, -1);
    let missing = 0, counted = 0;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const pu = this.u0 + i * fs, pv = this.v0 + j * fs;
        const o: Vec3 = [
          c[0] + u[0] * pu + v[0] * pv + axis[0] * top,
          c[1] + u[1] * pu + v[1] * pv + axis[1] * top,
          c[2] + u[2] * pu + v[2] * pv + axis[2] * top,
        ];
        const hit = scanIndex.raycast(o, down, depth);
        const nearMargin = pu > uMin - pad && pu < uMax + pad && pv > vMin - pad && pv < vMax + pad;
        const inside = nearMargin && signedDistance2D(pu, pv, poly) < 0;
        if (inside) counted++;
        if (hit) raw[j * nx + i] = top - hit.distance;
        else if (inside) missing++;
      }
    }
    this.missingFraction = counted ? missing / counted : 1;
    if (this.missingFraction > 0.5) throw new Error('The margin does not enclose the scan surface. Redraw it around the defect.');
    // Holes inside or next to the margin are bridged. Farther out, cells with no scan nearby stay
    // empty: there is no tissue information, so nothing is trimmed against it.
    const age = fillHoles(raw, nx, ny);
    const far = Math.round(3 / fs);
    for (let j = 0; j < ny; j++) {
      const pv = this.v0 + j * fs;
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        if (age[k] <= far) continue;
        const pu = this.u0 + i * fs;
        const nearMargin = pu > uMin - pad && pu < uMax + pad && pv > vMin - pad && pv < vMax + pad;
        if (!nearMargin || signedDistance2D(pu, pv, poly) > pad) raw[k] = NO_DATA;
      }
    }
    // conservative 3x3 maximum: a facet between two samples can never dip below a wall that lies between them
    const h = (this.h = new Float32Array(nx * ny));
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        let m = -Infinity;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = Math.min(ny - 1, Math.max(0, j + dj));
          for (let di = -1; di <= 1; di++) {
            const ii = Math.min(nx - 1, Math.max(0, i + di));
            const val = raw[jj * nx + ii];
            if (val > m) m = val;
          }
        }
        h[j * nx + i] = m;
      }
    }
  }

  get vertexCount(): number { return this.marginDistance.length; }

  /** Height of the scan dilated by a sphere of `radius` at an in-plane point. */
  private dilated(pu: number, pv: number, radius: number): number {
    const { h, nx, ny, fs } = this;
    const x = (pu - this.u0) / fs, y = (pv - this.v0) / fs;
    const i0 = Math.min(nx - 2, Math.max(0, Math.floor(x))), j0 = Math.min(ny - 2, Math.max(0, Math.floor(y)));
    const tx = Math.min(1, Math.max(0, x - i0)), ty = Math.min(1, Math.max(0, y - j0));
    const k = j0 * nx + i0;
    const a = h[k], b = h[k + 1], d = h[k + nx], e = h[k + nx + 1];
    // next to an empty cell, take the highest known corner instead of blending with "nothing"
    let best = a > EMPTY && b > EMPTY && d > EMPTY && e > EMPTY
      ? (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty + radius
      : Math.max(a, b, d, e) + (Math.max(a, b, d, e) > EMPTY ? radius : 0);
    const rc = radius / fs;
    if (rc < 1) return best;
    const stride = rc > 12 ? 2 : 1;
    const r2 = radius * radius;
    const ia = Math.max(0, Math.ceil(x - rc)), ib = Math.min(nx - 1, Math.floor(x + rc));
    const ja = Math.max(0, Math.ceil(y - rc)), jb = Math.min(ny - 1, Math.floor(y + rc));
    for (let j = ja; j <= jb; j += stride) {
      const dy = (j - y) * fs;
      for (let i = ia; i <= ib; i += stride) {
        const dx = (i - x) * fs;
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;
        const val = h[j * nx + i] + Math.sqrt(r2 - d2);
        if (val > best) best = val;
      }
    }
    return best;
  }

  /**
   * 3D positions of the surface lying `radius` mm outside the skin (per vertex
   * or constant), optionally lifted further along the axis.
   */
  surface(radius: Float32Array | number, lift = 0): Float32Array {
    const n = this.vertexCount;
    const out = new Float32Array(n * 3);
    const { center: c, u, v, axis } = this;
    for (let i = 0; i < n; i++) {
      const pu = this.uv[2 * i], pv = this.uv[2 * i + 1];
      const hgt = this.dilated(pu, pv, typeof radius === 'number' ? radius : radius[i]) + lift;
      out[3 * i] = c[0] + u[0] * pu + v[0] * pv + axis[0] * hgt;
      out[3 * i + 1] = c[1] + u[1] * pu + v[1] * pv + axis[1] * hgt;
      out[3 * i + 2] = c[2] + u[2] * pu + v[2] * pv + axis[2] * hgt;
    }
    return out;
  }

  /**
   * Closed solid of the tissue under the skin, over the whole sampled rectangle,
   * for trimming an anatomy shape. `radius(f)` gives the clearance at signed
   * in-plane distance f from the margin (negative inside). Where the scan has
   * no data the solid has no height, so nothing is trimmed there.
   */
  tissueSolid(radius: (f: number) => number, bottomHeight: number, spacing = 0.5): TriMesh {
    const [ru0, ru1, rv0, rv1] = this.rect;
    const m = 1.0; // small rim so the walls stand clear of the shape
    const gx = Math.ceil((ru1 - ru0 + 2 * m) / spacing) + 1, gy = Math.ceil((rv1 - rv0 + 2 * m) / spacing) + 1;
    const top = new Float32Array(gx * gy * 3), bottom = new Float32Array(gx * gy * 3);
    const { center: c, u, v, axis } = this;
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        const k = 3 * (j * gx + i);
        const pu = ru0 - m + i * spacing, pv = rv0 - m + j * spacing;
        const r = radius(signedDistance2D(pu, pv, this.poly));
        const hgt = Math.max(bottomHeight + 0.02, this.dilated(pu, pv, r));
        for (let a = 0; a < 3; a++) {
          const base = c[a] + u[a] * pu + v[a] * pv;
          top[k + a] = base + axis[a] * hgt;
          bottom[k + a] = base + axis[a] * bottomHeight;
        }
      }
    }
    const tris = new Uint32Array((gx - 1) * (gy - 1) * 6);
    let o = 0;
    for (let j = 0; j + 1 < gy; j++) {
      for (let i = 0; i + 1 < gx; i++) {
        const a = j * gx + i, b = a + 1, d = a + gx, e = d + 1;
        tris[o++] = a; tris[o++] = b; tris[o++] = e; tris[o++] = a; tris[o++] = e; tris[o++] = d;
      }
    }
    return solidBetween({ positions: top, indices: tris }, top, bottom);
  }

  /** Height of a 3D point above the margin plane, along the axis. */
  heightOf(x: number, y: number, z: number): number {
    return (x - this.center[0]) * this.axis[0] + (y - this.center[1]) * this.axis[1] + (z - this.center[2]) * this.axis[2];
  }

  /** Open patch with the flat topology and the given positions. */
  patch(positions: Float32Array): TriMesh {
    return { positions, indices: this.indices };
  }
}

/** Height marker for "the scan has nothing here". */
const NO_DATA = -1e6;
const EMPTY = -1e5;

/**
 * Fill NaN cells by repeated averaging of known neighbours. Returns, per cell,
 * how many passes it took to reach it (0 for measured cells) - its distance
 * from real data in cells.
 */
function fillHoles(g: Float32Array, nx: number, ny: number): Uint16Array {
  const age = new Uint16Array(g.length);
  let todo: number[] = [];
  for (let k = 0; k < g.length; k++) if (Number.isNaN(g[k])) todo.push(k);
  if (todo.length === g.length) throw new Error('No scan surface under the margin');
  let pass = 0;
  while (todo.length) {
    pass++;
    const updates: Array<[number, number]> = [];
    const rest: number[] = [];
    for (const k of todo) {
      const i = k % nx, j = (k / nx) | 0;
      let sum = 0, cnt = 0;
      if (i > 0 && !Number.isNaN(g[k - 1])) { sum += g[k - 1]; cnt++; }
      if (i < nx - 1 && !Number.isNaN(g[k + 1])) { sum += g[k + 1]; cnt++; }
      if (j > 0 && !Number.isNaN(g[k - nx])) { sum += g[k - nx]; cnt++; }
      if (j < ny - 1 && !Number.isNaN(g[k + nx])) { sum += g[k + nx]; cnt++; }
      if (cnt) updates.push([k, sum / cnt]);
      else rest.push(k);
    }
    for (const [k, val] of updates) { g[k] = val; age[k] = Math.min(65535, pass); }
    todo = rest;
  }
  return age;
}
