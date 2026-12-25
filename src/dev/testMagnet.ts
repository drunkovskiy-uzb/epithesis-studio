import type { TriMesh } from '../core/types';
import { csg, fromSolid } from '../core/prosthesis/csg';

/**
 * Synthetic magnet cap for tests and the built-in demo: a 5 mm cylinder, 3 mm
 * tall, with a 6 mm collar at one end. Stands on the Y axis with the collar at
 * the bottom, like catalogue CAD exports. Not a real product.
 */
export function makeTestMagnet(): TriMesh {
  const { Manifold } = csg();
  const body = Manifold.cylinder(3, 2.5, 2.5, 48);
  const collar = Manifold.cylinder(0.6, 3, 3, 48);
  const both = body.add(collar);
  // cylinder axis is Z: rotate onto Y and hang it below the origin (y from -3 to 0, collar lowest)
  const placed = both.rotate([-90, 0, 0]).translate([0, -3, 0]);
  const mesh = fromSolid(placed);
  body.delete(); collar.delete(); both.delete(); placed.delete();
  return mesh;
}
