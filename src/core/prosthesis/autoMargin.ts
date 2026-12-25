import type { TriMesh, Vec3 } from '../types';
import { add, addScaled, cross, dot, normalize, orthoBasis, scale, sub } from '../math/vec';
import type { MeshIndex } from '../mesh/MeshIndex';

/**
 * Suggest a margin from where a placed shape meets the scan: the outline of its
 * contact footprint, widened by `expand` mm. A starting point that the
 * clinician can redraw.
 */
export function suggestMargin(
  shape: TriMesh, scan: MeshIndex, opts: { contact?: number; expand?: number; points?: number } = {},
): { points: Vec3[]; axis: Vec3 } | null {
  const contact = opts.contact ?? 3, expand = opts.expand ?? 2.5, count = opts.points ?? 18;
  const sp = shape.positions, nV = sp.length / 3;
  const stride = Math.max(1, Math.floor(nV / 12000));
  const hits: Vec3[] = [];
  let normal: Vec3 = [0, 0, 0], shapeC: Vec3 = [0, 0, 0], total = 0;
  const m = scan.mesh;
  for (let i = 0; i < nV; i += stride) {
    const p: Vec3 = [sp[3 * i], sp[3 * i + 1], sp[3 * i + 2]];
    shapeC = add(shapeC, p); total++;
    const h = scan.closest(p, contact);
    if (!h) continue;
    hits.push(h.point);
    const t = h.faceIndex * 3;
    const a: Vec3 = [m.positions[3 * m.indices[t]], m.positions[3 * m.indices[t] + 1], m.positions[3 * m.indices[t] + 2]];
    const b: Vec3 = [m.positions[3 * m.indices[t + 1]], m.positions[3 * m.indices[t + 1] + 1], m.positions[3 * m.indices[t + 1] + 2]];
    const c: Vec3 = [m.positions[3 * m.indices[t + 2]], m.positions[3 * m.indices[t + 2] + 1], m.positions[3 * m.indices[t + 2] + 2]];
    normal = add(normal, normalize(cross(sub(b, a), sub(c, a))));
  }
  if (hits.length < 12) return null;
  shapeC = scale(shapeC, 1 / total);
  let hitC: Vec3 = [0, 0, 0];
  for (const h of hits) hitC = add(hitC, h);
  hitC = scale(hitC, 1 / hits.length);
  let axis = normalize(normal);
  // scans may be wound either way: the axis points from the skin towards the shape
  if (dot(sub(shapeC, hitC), axis) < 0) axis = scale(axis, -1);
  const [u, w] = orthoBasis(axis);
  const pts = hits.map((h) => { const d = sub(h, hitC); return [dot(d, u), dot(d, w)] as [number, number]; });
  // convex hull (monotone chain)
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const turn = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Array<[number, number]> = [], upper: Array<[number, number]> = [];
  for (const p of pts) { while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  if (hull.length < 3) return null;
  // resample evenly along the hull, then push outward
  const seg: number[] = [];
  let length = 0;
  for (let i = 0; i < hull.length; i++) { const a = hull[i], b = hull[(i + 1) % hull.length]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]); seg.push(l); length += l; }
  let cx = 0, cy = 0;
  for (const p of hull) { cx += p[0]; cy += p[1]; }
  cx /= hull.length; cy /= hull.length;
  const out: Vec3[] = [];
  for (let k = 0; k < count; k++) {
    let d = (k / count) * length, i = 0;
    while (d > seg[i] && i < seg.length - 1) { d -= seg[i]; i++; }
    const a = hull[i], b = hull[(i + 1) % hull.length], f = seg[i] > 0 ? d / seg[i] : 0;
    let x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f;
    const r = Math.hypot(x - cx, y - cy) || 1;
    x += ((x - cx) / r) * expand; y += ((y - cy) / r) * expand;
    const flat = add(add(hitC, scale(u, x)), scale(w, y));
    const ray = scan.raycast(addScaled(flat, axis, 40), scale(axis, -1), 120);
    out.push(ray ? ray.point : scan.closest(flat)!.point);
  }
  return { points: out, axis };
}
