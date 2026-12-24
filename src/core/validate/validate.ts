import type { TriMesh, Vec3 } from '../types';
import { buildTopology, components } from '../mesh/topology';
import { bounds, signedVolume, surfaceArea, triCount, vertCount } from '../mesh/TriMesh';
import { MeshIndex } from '../mesh/MeshIndex';

export interface ValidationOptions {
  /** Minimum acceptable wall thickness, mm. */
  minThickness: number;
  /** Faces for which this returns true are thin by design (feathered margin) and reported separately. */
  isMarginZone?: (centroid: Vec3) => boolean;
}

export interface ValidationReport {
  triangles: number;
  vertices: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  components: number;
  /** Closed, edge-manifold, consistently oriented, single piece, positive volume. */
  watertight: boolean;
  volumeMm3: number;
  areaMm2: number;
  size: Vec3;
  thickness: {
    threshold: number;
    /**
     * Thinnest wall outside the margin zone, ignoring the thinnest 0.1 % of the
     * surface (boolean slivers and feather flakes that do not affect a cast).
     */
    minBody: number;
    /** Absolute thinnest wall outside the margin zone, slivers included. */
    minBodyAbsolute: number;
    /** Thinnest wall anywhere (normally the feathered edge). */
    minOverall: number;
    /** Share of the body surface area below the threshold (0..1). */
    thinAreaFraction: number;
    thinFaces: number;
    /** Wall thickness per vertex (mm), for display. */
    perVertex: Float32Array;
    /** 1 where the vertex belongs to the margin zone. */
    marginVertex: Uint8Array;
  };
  ok: boolean;
  issues: string[];
}

/** Opposite faces within ~35 degrees of parallel form a wall. */
const WALL_COS = Math.cos((35 * Math.PI) / 180);

const SLIVER_FRACTION = 0.001;

/**
 * Printability check. Wall thickness is measured per face by casting a ray from
 * the face centre straight into the material until it leaves the solid.
 */
export function validateMesh(mesh: TriMesh, opts: ValidationOptions): ValidationReport {
  const topo = buildTopology(mesh);
  const comp = components(topo);
  const volume = signedVolume(mesh);
  const nT = triCount(mesh), nV = vertCount(mesh);
  const watertight = topo.boundaryEdges === 0 && topo.nonManifoldEdges === 0 && comp.sizes.length === 1 && volume > 0;

  const index = new MeshIndex(mesh);
  const p = mesh.positions, ix = mesh.indices;
  const perVertex = new Float32Array(nV).fill(Infinity);
  const marginVertex = new Uint8Array(nV);
  let minBody = Infinity, minOverall = Infinity, thinArea = 0, bodyArea = 0, thinFaces = 0;
  const thinList: Array<[number, number]> = [];
  for (let t = 0; t < nT; t++) {
    const a = ix[3 * t] * 3, b = ix[3 * t + 1] * 3, c = ix[3 * t + 2] * 3;
    const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
    const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-7) continue; // degenerate sliver
    nx /= l; ny /= l; nz /= l;
    const area = l / 2;
    const cx = (p[a] + p[b] + p[c]) / 3, cy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3, cz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
    const eps = 1e-3;
    const hit = index.raycast([cx - nx * eps, cy - ny * eps, cz - nz * eps], [-nx, -ny, -nz]);
    let th = Infinity;
    if (hit) {
      // Count it as a wall only when the opposite face is roughly parallel. Otherwise the ray
      // merely clips a sharp edge (bore rim, crease), where "thickness" is zero by geometry.
      const ha = ix[3 * hit.faceIndex] * 3, hb = ix[3 * hit.faceIndex + 1] * 3, hc = ix[3 * hit.faceIndex + 2] * 3;
      const f1x = p[hb] - p[ha], f1y = p[hb + 1] - p[ha + 1], f1z = p[hb + 2] - p[ha + 2];
      const f2x = p[hc] - p[ha], f2y = p[hc + 1] - p[ha + 1], f2z = p[hc + 2] - p[ha + 2];
      const mx = f1y * f2z - f1z * f2y, my = f1z * f2x - f1x * f2z, mz = f1x * f2y - f1y * f2x;
      const ml = Math.hypot(mx, my, mz) || 1;
      const opposed = -(mx * nx + my * ny + mz * nz) / ml;
      if (opposed > WALL_COS) th = hit.distance + eps;
    }
    const margin = opts.isMarginZone ? opts.isMarginZone([cx, cy, cz]) : false;
    for (const v of [a / 3, b / 3, c / 3]) {
      if (th < perVertex[v]) perVertex[v] = th;
      if (margin) marginVertex[v] = 1;
    }
    if (th < minOverall) minOverall = th;
    if (!margin) {
      bodyArea += area;
      if (th < minBody) minBody = th;
      if (th < opts.minThickness) { thinArea += area; thinFaces++; thinList.push([th, area]); }
    }
  }
  const issues: string[] = [];
  if (topo.boundaryEdges) issues.push(`${topo.boundaryEdges} open (boundary) edges`);
  if (topo.nonManifoldEdges) issues.push(`${topo.nonManifoldEdges} non-manifold edges`);
  if (comp.sizes.length > 1) issues.push(`${comp.sizes.length} separate pieces`);
  if (volume <= 0) issues.push('Mesh is inside-out or has no volume');
  const thinAreaFraction = bodyArea > 0 ? thinArea / bodyArea : 0;
  // robust minimum: thickness at the 0.1 % area quantile
  const minBodyAbsolute = minBody;
  if (thinAreaFraction <= SLIVER_FRACTION) {
    minBody = Math.max(minBody, opts.minThickness);
  } else {
    thinList.sort((a, b) => a[0] - b[0]);
    let acc = 0;
    for (const [th, area] of thinList) { acc += area; if (acc >= bodyArea * SLIVER_FRACTION) { minBody = th; break; } }
  }
  if (minBody < opts.minThickness) {
    issues.push(`Walls thinner than ${opts.minThickness} mm outside the margin (min ${minBody.toFixed(2)} mm, ${(thinAreaFraction * 100).toFixed(1)}% of area)`);
  }
  return {
    triangles: nT, vertices: nV,
    boundaryEdges: topo.boundaryEdges, nonManifoldEdges: topo.nonManifoldEdges, components: comp.sizes.length,
    watertight, volumeMm3: volume, areaMm2: surfaceArea(mesh), size: bounds(mesh).size,
    thickness: { threshold: opts.minThickness, minBody, minBodyAbsolute, minOverall, thinAreaFraction, thinFaces, perVertex, marginVertex },
    ok: watertight && minBody >= opts.minThickness,
    issues,
  };
}
