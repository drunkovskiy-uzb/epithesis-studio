import * as THREE from 'three';
import type { Plane, TriMesh, Vec3 } from '../core/types';
import { csg, fromSolid } from '../core/prosthesis/csg';
import { submesh } from '../core/mesh/topology';
import { transformMesh, weld } from '../core/mesh/TriMesh';
import { MeshIndex } from '../core/mesh/MeshIndex';

export interface TestHead {
  mesh: TriMesh;
  truth: {
    plane: Plane;
    midline: Vec3[];
    pairs: Array<[Vec3, Vec3]>;
    earCenter: Vec3;
    defectCenter: Vec3;
    /** Unit vector pointing out of the head on the defect side. */
    defectOutward: Vec3;
    /** Local anatomical axes in scan coordinates. */
    up: Vec3;
    forward: Vec3;
  };
}

/**
 * Synthetic "face scan" for development and tests: an ellipsoid head (mm) with a
 * nose, a healthy auricle with an ear canal on +X, and a defect site (scar bumps
 * and a canal pit) on -X. The result is noisy, open at the neck and placed in an
 * arbitrary pose, like a real scan. Requires initCSG().
 */
export function makeTestHead(opts: { edge?: number; noise?: number; pose?: boolean } = {}): TestHead {
  const { Manifold } = csg();
  const edge = opts.edge ?? 1.6;
  const ell = (r: Vec3, c: Vec3, seg = 48) => Manifold.sphere(1, seg).scale(r).translate(c);
  const rotY = (m: any, deg: number, c: Vec3) => m.translate([-c[0], -c[1], -c[2]]).rotate([0, deg, 0]).translate(c);

  let head = ell([75, 110, 95], [0, 0, 0], 128);
  head = head.add(ell([14, 24, 22], [0, -8, 92]));       // nose
  head = head.add(ell([13, 9, 8], [-32, 28, 84], 32));   // brow / eye bumps (paired landmarks)
  head = head.add(ell([13, 9, 8], [32, 28, 84], 32));
  head = head.add(ell([26, 14, 16], [0, -92, 62], 32));  // chin

  // Healthy auricle on +X: a tilted plate with scapha and concha depressions and a tragus.
  const ec: Vec3 = [80, 0, -16];
  let ear = ell([4.5, 31, 18], ec, 64);
  ear = ear.subtract(ell([3, 24, 12.5], [ec[0] + 4.5, ec[1] + 2, ec[2]], 48));
  ear = ear.subtract(ell([5, 11, 8], [ec[0] + 3.5, ec[1] - 4, ec[2] + 5], 48));
  ear = rotY(ear, 24, [74, 0, 0]);
  ear = ear.add(ell([4, 5, 3.5], [77, -3, 3], 32));       // tragus
  ear = ear.add(ell([7, 22, 9], [73, 0, -6], 32));        // root joining the plate to the head
  head = head.add(ear);
  head = head.subtract(Manifold.cylinder(26, 4, 4, 32).rotate([0, 90, 0]).translate([56, -3, -3])); // ear canal

  // Defect side on -X: low scar bumps, a tissue remnant and the canal pit.
  head = head.add(ell([2.5, 7, 5], [-73.5, 9, -14], 32));
  head = head.add(ell([2, 4, 6], [-74, -12, -8], 32));
  head = head.subtract(Manifold.cylinder(14, 4, 4, 32).rotate([0, 90, 0]).translate([-80, -3, -3]));

  const refined = head.refineToLength(edge);
  let mesh = fromSolid(refined);

  // scanner-like noise
  const noise = opts.noise ?? 0.04;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * 2;
  for (let i = 0; i < mesh.positions.length; i++) mesh.positions[i] += rnd() * noise;
  mesh = weld(mesh.positions, mesh.indices);

  // open at the neck
  const p = mesh.positions, ix = mesh.indices;
  mesh = submesh(mesh, (t) => !(p[3 * ix[3 * t] + 1] < -100 && p[3 * ix[3 * t + 1] + 1] < -100 && p[3 * ix[3 * t + 2] + 1] < -100));

  const pose = new THREE.Matrix4();
  if (opts.pose !== false) {
    pose.makeRotationFromEuler(new THREE.Euler(0.17, 0.35, -0.12));
    pose.setPosition(12, -30, 40);
  }
  const canonicalIndex = new MeshIndex(mesh);
  const onSurface = (q: Vec3): Vec3 => {
    const s = canonicalIndex.closest(q)!.point;
    const v = new THREE.Vector3(...s).applyMatrix4(pose);
    return [v.x, v.y, v.z];
  };
  const dir = (d: Vec3): Vec3 => {
    const v = new THREE.Vector3(...d).transformDirection(pose);
    return [v.x, v.y, v.z];
  };
  const pt = (q: Vec3): Vec3 => {
    const v = new THREE.Vector3(...q).applyMatrix4(pose);
    return [v.x, v.y, v.z];
  };
  const truth: TestHead['truth'] = {
    plane: { point: pt([0, 0, 0]), normal: dir([1, 0, 0]) },
    midline: [onSurface([0, 60, 100]), onSurface([0, -8, 120]), onSurface([0, -95, 85]), onSurface([0, 115, 0])],
    pairs: [[onSurface([-32, 28, 100]), onSurface([32, 28, 100])]],
    earCenter: onSurface([86, 0, -12]),
    defectCenter: onSurface([-80, 0, -10]),
    defectOutward: dir([-1, 0, 0]),
    up: dir([0, 1, 0]),
    forward: dir([0, 0, 1]),
  };
  return { mesh: transformMesh(mesh, pose), truth };
}
