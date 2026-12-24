/**
 * Extension points shared by all prosthesis modules.
 *
 * A module (ear, nose, orbit ...) is a guided workflow on top of the geometry
 * kernel in src/core. Later stages plug in through the interfaces below without
 * touching the kernel or the existing modules.
 */
import type { TriMesh, Vec3 } from '../core/types';

export type ModuleStatus = 'ready' | 'planned';

export interface ModuleInfo {
  id: string;
  label: string;
  status: ModuleStatus;
  summary: string;
}

/** Where an outer anatomy shape comes from. Ear: mirrored healthy side. Nose: a library entry. */
export interface ShapeSource {
  id: string;
  label: string;
  /** Open, outward-oriented surface in scan coordinates, ready for buildOnlayProsthesis(). */
  getShape(): Promise<TriMesh>;
}

/** Catalogue of parametric or scanned shapes (planned: noses with nostrils). */
export interface ShapeLibrary<Meta = unknown> {
  list(): Promise<Array<{ id: string; label: string; meta: Meta }>>;
  load(id: string): Promise<{ shape: TriMesh; bores: Array<{ position: Vec3; direction: Vec3; diameter: number }> }>;
}

/** Aligns a library shape to patient photos (planned: nose fitting by photo). */
export interface PhotoFitter {
  fit(shape: TriMesh, photo: ImageBitmap, landmarks2d: Array<[number, number]>, landmarks3d: Vec3[]): Promise<Float32Array /* 4x4 matrix */>;
}

/**
 * Post-process of the visible surface, applied after the solid is built and
 * before validation (planned: skin texture from uploaded samples, with an age
 * parameter controlling wrinkle depth and pore scale).
 */
export interface SurfaceFinisher<Params = unknown> {
  id: string;
  label: string;
  apply(solid: TriMesh, region: { isFittingSide(p: Vec3): boolean }, params: Params): Promise<TriMesh>;
}

/** Turns a finished prosthesis into printable mould parts (planned). */
export interface MoldBuilder<Params = unknown> {
  build(prosthesis: TriMesh, insertionAxis: Vec3, params: Params): Promise<Array<{ name: string; mesh: TriMesh }>>;
}

/**
 * Retention hardware from a catalogue (magnets, a bar for magnet attachment).
 * The builder subtracts `socket` (hardware shape plus fit tolerance) from the
 * prosthesis body, like a bore; `keepOut` must stay inside the wall.
 */
export interface RetentionElement {
  id: string;
  label: string;
  /** Closed solid of the socket to cut, in its own coordinates (insertion along -Z). */
  socket: TriMesh;
  /** Minimum wall that must remain around the socket, mm. */
  minWall: number;
}

/** Where a module's outer shape comes from; the workflow asks the user to choose. */
export type ShapeOrigin = 'mirrored-scan' | 'pre-operative-scan' | 'library' | 'file';

/**
 * Free-form editing of the finished geometry (move/grab, add wax, remove wax,
 * smooth). Works on the geometry layer only; the texture layer is a
 * SurfaceFinisher applied afterwards, so sculpting never destroys texture and
 * texture can be changed without redoing the sculpt.
 */
export interface SculptTool<Params = { radius: number; strength: number }> {
  id: 'grab' | 'add' | 'remove' | 'smooth';
  label: string;
  /** Returns new vertex positions for the stroke sample at `center`. */
  apply(mesh: TriMesh, center: Vec3, direction: Vec3, params: Params): Float32Array;
}
