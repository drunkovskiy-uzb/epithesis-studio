import type { Plane, TriMesh, Vec3 } from '../core/types';
import type { MeshIndex } from '../core/mesh/MeshIndex';
import type { Topology } from '../core/mesh/topology';
import { DEFAULT_BASE, type BaseParams, type OnlayResult } from '../core/prosthesis/buildOnlay';
import type { ValidationReport } from '../core/validate/validate';
import { DEFAULT_SOCKET, type SocketParams } from '../core/retention/part';

export type PartId = 'ear' | 'nose' | 'orbit';
/** Where the anatomy shape comes from. */
export type ShapeOriginId = 'preop' | 'library' | 'mirror';

export interface Opening {
  position: Vec3;
  tiltA: number;
  tiltB: number;
  diameter: number;
  lengthOut: number;
  lengthIn: number;
}

export interface RetentionItem {
  partId: string;
  /** Clicked point on the scan. */
  anchor: Vec3;
  tiltA: number;
  tiltB: number;
  /** Shift along the axis: positive = deeper into the prosthesis, mm. */
  depth: number;
}

/** Everything the clinician has entered for one case. Plain data, so it can be saved later. */
export interface Session {
  /** Which part of the face is restored. */
  part: PartId | null;
  /** Chosen shape source. */
  origin: ShapeOriginId | null;
  scan: null | {
    name: string;
    /** As loaded, in file units. */
    raw: TriMesh;
    unit: string;
    mesh: TriMesh;
    index: MeshIndex;
    topology: Topology;
    diagonal: number;
  };
  symmetry: {
    midline: Vec3[];
    pairs: Array<[Vec3, Vec3 | null]>;
    /** Plane from landmarks, automatic refinement or the 3D gizmo. */
    auto: Plane | null;
    source: 'landmarks' | 'refined' | 'manual';
    /** Manual correction on top of `auto`. */
    adjust: { offset: number; tiltA: number; tiltB: number };
    /** Final plane (auto + adjust). */
    plane: Plane | null;
    deviation: number | null;
  };
  ear: {
    /** Where the ear shape comes from: mirrored from the scan, or a separate model file. */
    source: 'scan' | 'file';
    fileName: string | null;
    importNote: string | null;
    selection: Uint8Array | null;
    selectionRadius: number;
    brushRadius: number;
    /** Mirrored ear, relative to `pivot`. */
    local: TriMesh | null;
    pivot: Vec3;
    /** Placement applied about the pivot. */
    position: Vec3;
    quaternion: [number, number, number, number];
    scale: Vec3;
    /** +1 / -1: side of the plane the healthy ear is on. */
    healthySide: number;
  };
  margin: { points: Vec3[] };
  base: BaseParams;
  /** Through-openings: auditory canal (ear), nostrils (nose). */
  openings: Opening[];
  activeOpening: number;
  /** Width of the smoothed band where the shape meets the base plate, mm. */
  seamBlend: number;
  retention: { items: RetentionItem[]; active: number; partId: string | null; socket: SocketParams };
  result: OnlayResult | null;
  /** True when inputs changed after the last build. */
  stale: boolean;
  check: { minThickness: number; report: ValidationReport | null; clearance: { min: number; median: number } | null };
}

export function newSession(): Session {
  return {
    part: null,
    origin: null,
    scan: null,
    symmetry: { midline: [], pairs: [], auto: null, source: 'landmarks', adjust: { offset: 0, tiltA: 0, tiltB: 0 }, plane: null, deviation: null },
    ear: {
      source: 'scan', fileName: null, importNote: null,
      selection: null, selectionRadius: 38, brushRadius: 6, local: null, pivot: [0, 0, 0],
      position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], healthySide: 1,
    },
    margin: { points: [] },
    base: { ...DEFAULT_BASE },
    openings: [],
    activeOpening: 0,
    seamBlend: 2,
    retention: { items: [], active: 0, partId: null, socket: { ...DEFAULT_SOCKET } },
    result: null,
    stale: false,
    check: { minThickness: 1.0, report: null, clearance: null },
  };
}
