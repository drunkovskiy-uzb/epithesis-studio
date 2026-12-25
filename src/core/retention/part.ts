import * as THREE from 'three';
import type { TriMesh, Vec3 } from '../types';
import { normalize } from '../math/vec';
import { bounds } from '../mesh/TriMesh';
import { csg, type Solid } from '../prosthesis/csg';

/**
 * A retention part from a manufacturer catalogue (magnet, abutment, bar
 * anchor), analysed as a body of revolution.
 *
 * Part coordinates after analysis: the axis of revolution is +Y, the part
 * occupies y in [0, height]; y = 0 is the end that faces the skin (the opening
 * of its socket), y = height is the end buried deepest in the prosthesis.
 */
export interface RetentionPart {
  id: string;
  name: string;
  /** Mesh in part coordinates (see above), for display. */
  mesh: TriMesh;
  height: number;
  maxRadius: number;
  /** Outer radius sampled along the axis: radius[i] at y = i * step. */
  profile: { step: number; radius: Float32Array };
  /** Which end of the file's axis became y = 0 ('low' = the file's lower end). */
  opening: 'low' | 'high';
}

const STEP = 0.05;

/** Index of the axis of revolution: the one whose two cross extents match best. */
function revolutionAxis(size: Vec3): number {
  let best = 1, bestErr = Infinity;
  for (let a = 0; a < 3; a++) {
    const u = size[(a + 1) % 3], w = size[(a + 2) % 3];
    const err = Math.abs(u - w) / Math.max(u, w, 1e-9);
    // prefer Y on ties (CAD exports of these parts stand on the Y axis)
    if (err < bestErr - 1e-3 || (Math.abs(err - bestErr) <= 1e-3 && a === 1)) { best = a; bestErr = err; }
  }
  return best;
}

/**
 * Analyse a part file. `opening` chooses which end faces the skin; by default
 * the wider end (a collar or flange sits at the opening of the socket).
 */
export function analyzePart(input: TriMesh, name: string, opening?: 'low' | 'high'): RetentionPart {
  const b = bounds(input);
  const a = revolutionAxis(b.size), u = (a + 1) % 3, w = (a + 2) % 3;
  const height = b.size[a];
  const cu = b.center[u], cw = b.center[w];
  const n = Math.max(2, Math.ceil(height / STEP) + 1);
  const raw = new Float32Array(n);
  const p = input.positions, ix = input.indices;
  const put = (x: number, y: number, z: number) => {
    const q = [x, y, z];
    const i = Math.min(n - 1, Math.max(0, Math.round((q[a] - b.min[a]) / STEP)));
    const r = Math.hypot(q[u] - cu, q[w] - cw);
    if (r > raw[i]) raw[i] = r;
  };
  // sample triangle edges densely enough that no profile bin is skipped
  for (let t = 0; t < ix.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const i0 = ix[t + k] * 3, i1 = ix[t + ((k + 1) % 3)] * 3;
      const dx = p[i1] - p[i0], dy = p[i1 + 1] - p[i0 + 1], dz = p[i1 + 2] - p[i0 + 2];
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / (STEP * 0.5)));
      for (let s = 0; s <= steps; s++) { const f = s / steps; put(p[i0] + dx * f, p[i0 + 1] + dy * f, p[i0 + 2] + dz * f); }
    }
  }
  for (let i = 1; i < n; i++) if (raw[i] === 0) raw[i] = raw[i - 1];
  // wider end -> opening
  const third = Math.max(1, Math.floor(n / 3));
  let lowMax = 0, highMax = 0;
  for (let i = 0; i < third; i++) { lowMax = Math.max(lowMax, raw[i]); highMax = Math.max(highMax, raw[n - 1 - i]); }
  const open = opening ?? (highMax > lowMax * 1.02 ? 'high' : 'low');
  const radius = open === 'low' ? raw : raw.slice().reverse();
  // mesh into part coordinates: axis -> +Y, opening end at y = 0
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const q = [p[i], p[i + 1], p[i + 2]];
    const along = open === 'low' ? q[a] - b.min[a] : b.max[a] - q[a];
    // (u, axis, w) is right-handed when the axis is kept; flipping the axis mirrors, so swap u/w
    if (open === 'low') { out[i] = q[w] - cw; out[i + 1] = along; out[i + 2] = q[u] - cu; }
    else { out[i] = q[u] - cu; out[i + 1] = along; out[i + 2] = q[w] - cw; }
  }
  let maxRadius = 0;
  for (const r of radius) maxRadius = Math.max(maxRadius, r);
  return { id: name, name, mesh: { positions: out, indices: input.indices.slice() }, height, maxRadius, profile: { step: STEP, radius }, opening: open };
}

export interface SocketParams {
  /** Radial and axial fit tolerance added around the part, mm. */
  clearance: number;
  /**
   * 'insertable': the pocket never narrows towards the opening, so the part can be
   * pushed in from the fitting side. 'exact': the part's own outline (cast-in).
   */
  mode: 'insertable' | 'exact';
  /** The pocket is continued this far below the opening so that no skin of material is left, mm. */
  openingExtension: number;
}

export const DEFAULT_SOCKET: SocketParams = { clearance: 0.15, mode: 'insertable', openingExtension: 8 };

/** Socket outline in part coordinates as (radius, y) pairs from the opening extension up to the closed end. */
export function socketProfile(part: RetentionPart, params: SocketParams): Array<[number, number]> {
  const { radius, step } = part.profile;
  const n = radius.length;
  const r = new Float32Array(n);
  // clearance in every direction: widen radially, and let each shoulder keep its radius a little further along the axis
  const k = Math.ceil(params.clearance / step);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = Math.max(0, i - k); j <= Math.min(n - 1, i + k); j++) m = Math.max(m, radius[j]);
    r[i] = m + params.clearance;
  }
  if (params.mode === 'insertable') for (let i = n - 2; i >= 0; i--) r[i] = Math.max(r[i], r[i + 1]);
  const pts: Array<[number, number]> = [[r[0], -params.openingExtension]];
  for (let i = 0; i < n; i++) pts.push([r[i], Math.min(i * step, part.height)]);
  pts.push([r[n - 1], part.height + params.clearance]);
  return pts;
}

export interface RetentionPlacement {
  partId: string;
  /** Centre of the part's opening end (y = 0), in scan coordinates. */
  position: Vec3;
  /** Unit axis from the opening into the prosthesis. */
  axis: Vec3;
}

export function placementMatrix(pl: { position: Vec3; axis: Vec3 }): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...normalize(pl.axis)));
  return new THREE.Matrix4().compose(new THREE.Vector3(...pl.position), q, new THREE.Vector3(1, 1, 1));
}

/** Closed solid of the socket, placed in scan coordinates. */
export function socketSolid(part: RetentionPart, pl: { position: Vec3; axis: Vec3 }, params: SocketParams): Solid {
  const { CrossSection } = csg();
  const prof = socketProfile(part, params);
  // polygon in the (radius, y) half-plane, counter-clockwise
  const poly: Array<[number, number]> = [[0, prof[0][1]], ...prof, [0, prof[prof.length - 1][1]]];
  const cs = new CrossSection([poly]);
  const rev = cs.revolve(72); // revolves around Y, result has its axis on +Z
  // Manifold revolve: the polygon's Y becomes Z. Rotate Z -> Y, then place.
  const toY = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
  const m = placementMatrix(pl).multiply(toY);
  const out = rev.transform(m.elements as any);
  cs.delete();
  rev.delete();
  return out;
}

/** True when `p` lies inside the socket (grown by `tol`), e.g. to protect socket walls from sculpting. */
export function insideSocket(part: RetentionPart, pl: { position: Vec3; axis: Vec3 }, params: SocketParams, p: Vec3, tol = 0.1): boolean {
  const a = normalize(pl.axis);
  const d: Vec3 = [p[0] - pl.position[0], p[1] - pl.position[1], p[2] - pl.position[2]];
  const y = d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
  if (y < -params.openingExtension - tol || y > part.height + params.clearance + tol) return false;
  const r = Math.sqrt(Math.max(0, d[0] * d[0] + d[1] * d[1] + d[2] * d[2] - y * y));
  const prof = socketProfile(part, params);
  let rr = prof[0][0];
  for (let i = 1; i < prof.length; i++) { if (prof[i][1] <= y) rr = prof[i][0]; else { rr = Math.max(rr, prof[i][0]); break; } }
  return r <= rr + tol;
}
