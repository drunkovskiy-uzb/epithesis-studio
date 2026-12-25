import * as THREE from 'three';
import type { TriMesh, Vec3 } from '../types';
import { dot, normalize } from '../math/vec';
import { MeshIndex } from '../mesh/MeshIndex';
import type { Topology } from '../mesh/topology';
import { repairShape } from '../mesh/repair';
import { vectorArea } from '../mesh/TriMesh';
import { buildMarginLoop } from './margin';
import { FittingField } from './fitting';
import { offsetPositions, smoothstep, solidBetween } from './shell';
import { csg, fromSolid, toSolid, type Solid } from './csg';
import { blendSeam } from './blend';
import { socketSolid, type RetentionPart, type SocketParams } from '../retention/part';

export interface BaseParams {
  /** Clearance between skin and the fitting surface, mm (room for adhesive). */
  gap: number;
  /** Thickness of the base plate away from the margin, mm. */
  baseThickness: number;
  /** Thickness right at the margin, mm. */
  edgeThickness: number;
  /** Width of the band over which the edge thins out, mm. */
  taperWidth: number;
  /** Edge length of the generated fitting surface, mm. */
  resolution: number;
  /**
   * Clearance kept between the skin and parts of the anatomy that overhang
   * beyond the margin (helix, lobule), mm.
   */
  overhangClearance: number;
}

export const DEFAULT_BASE: BaseParams = {
  gap: 0.2, baseThickness: 2.0, edgeThickness: 0.3, taperWidth: 6, resolution: 0.4, overhangClearance: 1.0,
};

/** A cylindrical through-bore (auditory canal now; nostrils and vents later). */
export interface BoreParams {
  enabled: boolean;
  /** A point on the bore axis. */
  position: Vec3;
  /** Unit axis direction pointing into the head. */
  direction: Vec3;
  diameter: number;
  /** How far the bore extends outward / inward from `position`, mm. */
  lengthOut: number;
  lengthIn: number;
}

export interface OnlayInput {
  scan: TriMesh;
  scanTopology: Topology;
  scanIndex: MeshIndex;
  /**
   * Outer anatomy in scan coordinates: either an open, outward-oriented surface
   * patch (mirrored scan region) or a closed solid model (imported or library
   * shape). Omit to build the base plate only.
   */
  shape?: TriMesh | null;
  marginPoints: Vec3[];
  base: BaseParams;
  bores?: BoreParams[];
  /** Sockets for retention parts (magnets, bar anchors), cut after the bores. */
  sockets?: SocketInput[];
  /** Width of the smoothed band where the anatomy meets the base plate, mm (0 = sharp seam). */
  seamBlend?: number;
}

export interface SocketInput {
  part: RetentionPart;
  position: Vec3;
  axis: Vec3;
  params: SocketParams;
}

export interface OnlayResult {
  mesh: TriMesh;
  marginLoop: Vec3[];
  fitting: FittingField;
  /** The fitting (skin-facing) surface, already offset by the gap. */
  fittingSurface: TriMesh;
  volume: number;
  /** Disconnected fragments that were removed (count). */
  discardedPieces: number;
  /** Number of vertices moved by the seam blend. */
  blendedVertices: number;
  warnings: string[];
  timingMs: number;
}

/** Cylinder solid of a bore. */
export function boreSolid(c: BoreParams): Solid {
  const { Manifold } = csg();
  const d = normalize(c.direction);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...d));
  const start = new THREE.Vector3(...c.position).addScaledVector(new THREE.Vector3(...d), -c.lengthOut);
  const m = new THREE.Matrix4().compose(start, q, new THREE.Vector3(1, 1, 1));
  const cyl = Manifold.cylinder(c.lengthOut + c.lengthIn, c.diameter / 2, c.diameter / 2, 64);
  const out = cyl.transform(m.elements as any);
  cyl.delete();
  return out;
}

/**
 * Onlay prosthesis pipeline (shared by ear, and later nose / orbit modules):
 *   margin loop -> fitting field (scan inside the margin as a height field)
 *   -> base plate: skin offset by the gap, thickened with a feathered edge
 *   -> anatomy: the shape patch closed into a solid, trimmed to the space above the fitting surface
 *   -> union, bores, cleanup.
 */
export function buildOnlayProsthesis(input: OnlayInput): OnlayResult {
  const t0 = performance.now();
  const warnings: string[] = [];
  const { base } = input;
  const loop = buildMarginLoop(input.marginPoints, input.scanIndex);
  if (loop.length < 3) throw new Error('Outline the defect with at least 3 margin points.');
  // The anatomy shape as a closed mesh (built before the fitting field, which must cover its footprint).
  let shapeMesh: TriMesh | null = null;
  let shapeAxis: Vec3 | null = null;
  if (input.shape && input.shape.indices.length) {
    const { mesh: shape, report } = repairShape(input.shape);
    if (report.closed) {
      shapeMesh = shape; // a complete solid model (library or sculpted anatomy)
    } else {
      // an open surface patch (mirrored scan region): close it towards the tissue
      const e = normalize(vectorArea(shape));
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < shape.positions.length; i += 3) {
        const h = shape.positions[i] * e[0] + shape.positions[i + 1] * e[1] + shape.positions[i + 2] * e[2];
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
      const depth = hi - lo + 25; // the closing copy must lie fully below the patch
      shapeMesh = solidBetween(shape, shape.positions, offsetPositions(shape.positions, e, -depth));
      shapeAxis = e;
    }
  }
  const clearance = Math.max(base.gap, base.overhangClearance);
  const fitting = new FittingField(input.scanIndex, loop, {
    spacing: base.resolution, maxRadius: Math.max(base.gap + Math.max(base.baseThickness, base.edgeThickness), clearance),
    cover: shapeMesh?.positions,
  });
  if (shapeAxis && dot(shapeAxis, fitting.axis) < 0) warnings.push('The shape faces into the tissue; check its placement.');
  if (fitting.missingFraction > 0.02) {
    warnings.push(`${(fitting.missingFraction * 100).toFixed(0)}% of the margin area has no scan data and was interpolated.`);
  }
  const nV = fitting.vertexCount;
  const mid = new Float32Array(nV), outer = new Float32Array(nV);
  for (let i = 0; i < nV; i++) {
    const t = base.edgeThickness + (base.baseThickness - base.edgeThickness) * smoothstep(fitting.marginDistance[i] / Math.max(0.1, base.taperWidth));
    mid[i] = base.gap + t / 2; outer[i] = base.gap + t;
  }
  const innerPos = fitting.surface(base.gap);
  const outerPos = fitting.surface(outer);
  const patch = fitting.patch(innerPos);

  let blendedVertices = 0;
  const solids: Solid[] = [];
  const track = <T extends Solid>(s: T): T => { solids.push(s); return s; };
  try {
    let body = track(track(toSolid(solidBetween(patch, outerPos, innerPos), 'the base plate')).asOriginal());

    if (shapeMesh) {
      const shapeSolid = track(track(toSolid(shapeMesh, 'the anatomy shape')).asOriginal());
      // Tissue to trim against: inside the margin the shape is cut at the middle of the base plate
      // (so both fuse); outside, a clearance to the skin is kept and ramps up over a few millimetres.
      const thicknessAt = (d: number) => base.edgeThickness + (base.baseThickness - base.edgeThickness) * smoothstep(d / Math.max(0.1, base.taperWidth));
      const edgeR = base.gap + base.edgeThickness / 2;
      const radius = (f: number) => (f <= 0 ? base.gap + thicknessAt(-f) / 2 : edgeR + (clearance - edgeR) * smoothstep(f / 3));
      let lowest = Infinity;
      const sp = shapeMesh.positions;
      for (let i = 0; i < sp.length; i += 3) lowest = Math.min(lowest, fitting.heightOf(sp[i], sp[i + 1], sp[i + 2]));
      const tissue = track(toSolid(fitting.tissueSolid(radius, lowest - 5), 'the tissue block'));
      const anatomy = track(shapeSolid.subtract(tissue));
      if (anatomy.isEmpty()) warnings.push('The shape lies entirely inside the tissue; only the base plate was built.');
      const plateId = body.originalID(), shapeId = shapeSolid.originalID();
      body = track(body.add(anatomy));
      const R = input.seamBlend ?? 0;
      if (R > 0 && !anatomy.isEmpty()) {
        // seam = points shared by faces that came from the plate and from the shape
        const um = body.getMesh();
        const flags = new Map<string, number>();
        const runs = um.runOriginalID ?? new Uint32Array(0), runIndex = um.runIndex ?? new Uint32Array(0);
        const np = um.numProp;
        for (let r = 0; r < runs.length; r++) {
          const bit = runs[r] === plateId ? 1 : runs[r] === shapeId ? 2 : 0;
          if (!bit) continue;
          for (let i = runIndex[r]; i < runIndex[r + 1]; i++) {
            const v = um.triVerts[i] * np;
            const k = `${Math.round(um.vertProperties[v] * 2000)},${Math.round(um.vertProperties[v + 1] * 2000)},${Math.round(um.vertProperties[v + 2] * 2000)}`;
            flags.set(k, (flags.get(k) ?? 0) | bit);
          }
        }
        const seam: Vec3[] = [];
        for (const [k, f] of flags) if (f === 3) { const [x, y, z] = k.split(',').map(Number); seam.push([x / 2000, y / 2000, z / 2000]); }
        if (seam.length) {
          const refined = track(body.refineToLength(0.7));
          const rmesh = refined.getMesh();
          const rm = fromSolid(refined);
          const fitIndex = new MeshIndex(patch);
          const locked = new Uint8Array(rm.positions.length / 3);
          // never move the fitting surface ...
          for (let v = 0; v < locked.length; v++) {
            if (fitIndex.closest([rm.positions[3 * v], rm.positions[3 * v + 1], rm.positions[3 * v + 2]], 0.03)) locked[v] = 1;
          }
          // ... nor faces cut against the tissue (undersides of overhangs facing the skin)
          const rRuns = rmesh.runOriginalID ?? new Uint32Array(0), rIndex = rmesh.runIndex ?? new Uint32Array(0);
          for (let r = 0; r < rRuns.length; r++) {
            if (rRuns[r] === plateId || rRuns[r] === shapeId) continue;
            for (let i = rIndex[r]; i < rIndex[r + 1]; i++) locked[rmesh.triVerts[i]] = 1;
          }
          const blended = blendSeam(rm, seam, { radius: R, locked });
          blendedVertices = blended.moved;
          // safety: a vertex that ended up closer to the skin than the gap goes back
          const minSkin = Math.max(0.05, base.gap - 0.02);
          for (let v = 0; v < locked.length; v++) {
            const x = blended.positions[3 * v], y = blended.positions[3 * v + 1], z = blended.positions[3 * v + 2];
            if (x === rm.positions[3 * v] && y === rm.positions[3 * v + 1] && z === rm.positions[3 * v + 2]) continue;
            if (input.scanIndex.closest([x, y, z], minSkin)) { blended.positions[3 * v] = rm.positions[3 * v]; blended.positions[3 * v + 1] = rm.positions[3 * v + 1]; blended.positions[3 * v + 2] = rm.positions[3 * v + 2]; }
          }
          body = track(toSolid({ positions: blended.positions, indices: rm.indices }, 'the blended prosthesis'));
        }
      }
    }

    for (const b of input.bores ?? []) {
      if (!b.enabled) continue;
      const bore = track(boreSolid(b));
      const before = body.volume();
      body = track(body.subtract(bore));
      if (before - body.volume() < 1e-3) warnings.push('A bore does not intersect the prosthesis.');
    }

    for (const sk of input.sockets ?? []) {
      const socket = track(socketSolid(sk.part, sk, sk.params));
      const before = body.volume();
      body = track(body.subtract(socket));
      if (before - body.volume() < 1e-3) warnings.push(`The socket for ${sk.part.name} does not reach the prosthesis.`);
    }

    const pieces = body.decompose();
    pieces.forEach((s) => solids.push(s));
    let main = pieces[0];
    for (const s of pieces) if (s.volume() > main.volume()) main = s;
    if (!main || main.isEmpty()) throw new Error('The prosthesis is empty. Check the margin and the shape placement.');
    if (pieces.length > 1) {
      let rest = 0;
      for (const s of pieces) if (s !== main) rest += s.volume();
      if (rest > 0.05 * main.volume()) warnings.push('The shape and the base plate are not connected: move the shape closer to the skin, or enlarge the margin. Only the larger part was kept.');
      else warnings.push(`${pieces.length - 1} loose fragment(s) were removed.`);
    }

    return {
      mesh: fromSolid(main),
      marginLoop: loop,
      fitting,
      fittingSurface: patch,
      volume: main.volume(),
      discardedPieces: pieces.length - 1,
      blendedVertices,
      warnings,
      timingMs: performance.now() - t0,
    };
  } finally {
    for (const s of solids) { try { s.delete(); } catch { /* already freed */ } }
  }
}
