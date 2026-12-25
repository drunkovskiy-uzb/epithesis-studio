# Architecture

```
src/
  core/          geometry kernel - no DOM, runs in the browser and in Node tests
    math/        vectors, small symmetric eigen solver
    mesh/        TriMesh, topology (typed-array half-edge hash), BVH index, clipping, repair / decimation
    io/          STL / OBJ / PLY import, binary STL export
    symmetry/    plane from landmarks, mirror, ICP refinement, manual adjustment
    selection/   connected sphere selection, brush
    prosthesis/  margin curve, fitting field, onlay builder, shape import, CSG wrapper
    validate/    watertightness and wall-thickness check
  modules/       prosthesis types: registry + extension interfaces
  app/           Viewer (three.js), Session (plain case data), App (step panels)
  dev/           synthetic test head
tests/           one file per workflow step, run on the synthetic head
e2e/             browser run of the full workflow
```

## Core ideas

**Fitting field** (`core/prosthesis/fitting.ts`). The defect site inside the margin is sampled by rays
along the insertion axis into a height field. Offsets (skin gap, base thickness, clearances) are sphere
dilations of that field. This blocks out undercuts, bridges holes in the scan and cannot self-intersect,
which offsetting along vertex normals does in pits such as a residual ear canal.

**Onlay builder** (`core/prosthesis/buildOnlay.ts`). Shared by all surface-mounted prostheses:

```
margin loop -> fitting field
            -> base plate   = between skin+gap and skin+gap+t(d), t feathering to the edge
            -> anatomy      = shape solid minus tissue block (cut at mid-plate inside the margin,
                              skin + overhang clearance outside)
            -> union -> bores -> largest component
```

The shape is either an open surface patch (mirrored scan region, closed towards the tissue) or a closed
solid (imported / library model). Booleans run in Manifold, so the output is always a closed 2-manifold.

**Session** (`app/session.ts`) holds only plain data (landmarks, placement, parameters), so a case can be
serialised later.

## Extension points for the next stages

Interfaces are in `src/modules/types.ts`; modules are listed in `src/modules/registry.ts`.

| Stage | Where it plugs in |
| --- | --- |
| Skin texture from samples, with age control | `SurfaceFinisher`: runs on the built solid before validation; uses the fitting field to leave the fitting side untouched |
| Nose library with nostrils | `ShapeLibrary` returns a closed shape plus bore definitions -> `buildOnlayProsthesis({ shape, bores })` unchanged |
| Nose fitting by photo | `PhotoFitter` produces the placement matrix that the ear step currently gets from the gizmo |
| Orbit | new module reusing margin + fitting field; the shape comes from a library or the mirrored side |
| Casting mould | `MoldBuilder`: CSG of a block minus the finished prosthesis, split along the insertion axis (`FittingField.axis`) |

Known limits of stage 1: geometry runs on the main thread (a worker is the next step for large scans);
the junction between ear and base plate is not blended; the margin must be a height field over its own
plane; dense sculpts (> 400k triangles) take up to a minute to simplify on import.


## Added with the guided workflow

- `src/core/retention/part.ts` - a retention part file analysed as a body of revolution (`analyzePart`),
  its socket outline with clearance (`socketProfile`), and the socket solid (`socketSolid`).
- `src/core/prosthesis/blend.ts` - Laplacian blend of the seam between shape and base plate. The seam is
  found from Manifold's original IDs; fitting-side faces are locked.
- `src/core/prosthesis/autoMargin.ts` - margin suggestion from the contact footprint of the placed shape.
- `src/core/align/icp.ts` - trimmed ICP of a shape to the scan (*Align to scan*).
- `src/core/sculpt/brush.ts` - `SculptMesh`: grab / inflate / deflate / smooth on vertex positions with
  surface-connected falloff, locked vertices and undo. Topology never changes.
- `src/app/library.ts` - the user's shapes and parts in IndexedDB (browser-local).
- `src/app/App.ts` - case set-up wizard (`welcome` -> `part` -> `source`) and the workspace steps.
  `designMesh()` is the built prosthesis plus free-form edits; check and export use it. Rebuilding
  discards the free-form layer (the interface warns before).

Layers: build (automatic, CSG) -> free-form (vertex edits) -> texture (planned, outer surface only).
