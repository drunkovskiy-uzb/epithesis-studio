import type { TriMesh } from '../types';
import { repairShape, simplifyByClustering, type RepairReport } from '../mesh/repair';
import { surfaceArea, triCount } from '../mesh/TriMesh';
import { fromSolid, toSolid } from './csg';

export interface ShapeImportReport extends RepairReport {
  /** Triangle count before decimation, or null when the model was light enough. */
  decimatedFrom: number | null;
}

/**
 * Prepare an anatomy model loaded from a file (library ear, sculpt, another
 * scan): repair it and bring very dense sculpts down to a workable size.
 *  - closed solids are simplified by the CSG kernel, which keeps them watertight
 *    and within `tolerance` mm of the original;
 *  - open surfaces are decimated by vertex clustering.
 */
export function prepareImportedShape(
  input: TriMesh, opts: { maxTriangles?: number; tolerance?: number } = {},
): { mesh: TriMesh; report: ShapeImportReport } {
  const maxTriangles = opts.maxTriangles ?? 400_000;
  const first = repairShape(input);
  if (triCount(first.mesh) <= maxTriangles) return { mesh: first.mesh, report: { ...first.report, decimatedFrom: null } };
  if (first.report.closed) {
    const solid = toSolid(first.mesh, 'the imported model');
    const simple = solid.simplify(opts.tolerance ?? 0.04);
    // the simplifier can pinch off tiny inner bubbles of a sculpt: keep the main body only
    const pieces = simple.decompose();
    let main = pieces[0];
    for (const q of pieces) if (q.volume() > main.volume()) main = q;
    const mesh = fromSolid(main);
    solid.delete();
    simple.delete();
    pieces.forEach((q) => q.delete());
    return { mesh, report: { ...first.report, decimatedFrom: triCount(input) } };
  }
  const cell = Math.sqrt(surfaceArea(first.mesh) / (maxTriangles / 2));
  const second = repairShape(simplifyByClustering(first.mesh, cell));
  return {
    mesh: second.mesh,
    report: {
      closed: second.report.closed,
      removedTriangles: first.report.removedTriangles,
      filledHoles: first.report.filledHoles + second.report.filledHoles,
      decimatedFrom: triCount(input),
    },
  };
}
