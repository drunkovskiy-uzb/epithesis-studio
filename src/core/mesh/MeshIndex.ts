import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { TriMesh, Vec3 } from '../types';

export interface SurfaceHit {
  point: Vec3;
  distance: number;
  faceIndex: number;
}

/** Spatial index (BVH) over a TriMesh: closest point, ray and sphere queries. */
export class MeshIndex {
  readonly geometry: THREE.BufferGeometry;
  readonly bvh: MeshBVH;
  private readonly tmpV = new THREE.Vector3();
  private readonly ray = new THREE.Ray();

  constructor(readonly mesh: TriMesh) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
    g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    this.geometry = g;
    // indirect: keep the index buffer (and therefore triangle numbering) untouched
    this.bvh = new MeshBVH(g, { indirect: true, maxLeafSize: 8 } as any);
  }

  /** Closest surface point, or null when it is farther than `maxDistance`. */
  closest(p: Vec3, maxDistance = Infinity): SurfaceHit | null {
    const target: any = {};
    const r = this.bvh.closestPointToPoint(this.tmpV.set(p[0], p[1], p[2]), target, 0, maxDistance);
    if (!r || r.distance > maxDistance) return null;
    return { point: [r.point.x, r.point.y, r.point.z], distance: r.distance, faceIndex: r.faceIndex };
  }

  raycast(origin: Vec3, dir: Vec3, maxDistance = Infinity): SurfaceHit | null {
    this.ray.origin.set(origin[0], origin[1], origin[2]);
    this.ray.direction.set(dir[0], dir[1], dir[2]);
    const hit = this.bvh.raycastFirst(this.ray, THREE.DoubleSide, 0, maxDistance);
    if (!hit) return null;
    return { point: [hit.point.x, hit.point.y, hit.point.z], distance: hit.distance, faceIndex: hit.faceIndex! };
  }

  /** Triangles touching a sphere. */
  trianglesInSphere(center: Vec3, radius: number): number[] {
    const sphere = new THREE.Sphere(new THREE.Vector3(center[0], center[1], center[2]), radius);
    const out: number[] = [];
    this.bvh.shapecast({
      intersectsBounds: (box: THREE.Box3) => box.intersectsSphere(sphere),
      intersectsTriangle: (tri: any, index: number) => {
        if (tri.intersectsSphere(sphere)) out.push(index);
        return false;
      },
    } as any);
    return out;
  }
}
