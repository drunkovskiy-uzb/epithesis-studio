/** Shared plain-data types of the geometry kernel. All lengths are millimetres. */
export type Vec3 = [number, number, number];

/** Indexed triangle mesh. Triangles are counter-clockwise seen from outside. */
export interface TriMesh {
  positions: Float32Array;
  indices: Uint32Array;
}

export interface Plane {
  point: Vec3;
  /** Unit normal. */
  normal: Vec3;
}
