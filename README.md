<img src="branding/logo.svg" alt="Epithesis Studio logo" width="96" />

# Epithesis Studio

Browser application for designing facial prostheses (epitheses): ear, with nose and orbit running on the same workflow as a preview.

**Designed by Dr. Unkovskiy.**
Everything runs locally in the browser tab; scans are never uploaded.

Stack: TypeScript, Vite, three.js, three-mesh-bvh, manifold-3d (WASM). UI language: English. Units: millimetres.

## Run

```bash
npm install
```

```bash
npm run dev
```

```bash
npm test
```

```bash
npm run build
```

`npm run e2e` drives the whole workflow in headless Chromium against a running dev server
(needs Playwright available to Node) and writes screenshots to `e2e/out/`. `e2e/real.mjs` runs the same
workflow on your own files (paths from environment variables; see the header of the script).

## Workflow

Case set-up (the program asks, in this order):

1. **Load the defect scan** - STL / OBJ / PLY, dropped or chosen. File units can be mm, cm, m or inch.
2. **What are you restoring?** - ear, nose or orbit. Nose and orbit use the shared fitting workflow and are marked as preview: they have not been tried on real scans of those regions yet.
3. **Where does the shape come from?** - a pre-operative scan of the patient, a model from your own library, or the mirrored healthy side.

Then the workspace:

1. **Symmetry plane** (only when mirroring) - click midline points and/or left-right pairs; refine automatically; correct by fields or by dragging the plane.
2. **Shape** - drop the shape on the defect, move / rotate / scale it with handles, flip left-right, and seat it on the skin with *Align to scan*. A model that already sits on the scan keeps its position.
3. **Adapt to defect** - outline the margin (automatically from the shape's footprint, or by clicking). The underside follows the scan with a gap, the edge feathers out, overhangs keep a clearance, and the seam between shape and base is blended.
4. **Magnets** - choose a retention part, click on the scan where it sits (e.g. an abutment), adjust depth and tilt; sockets are cut into the fitting side with a fit clearance.
5. **Openings** - auditory canal (ear) or nostrils (nose): position, direction, diameter.
6. **Free-form** - move (grab), add wax, remove, smooth, with undo / redo. Geometry only; the fitting surface and sockets are protected.
7. **Texture** - placeholder: the texture layer is not implemented yet (it needs skin texture samples).
8. **Check & export** - watertightness, wall thickness (colour map), skin clearance; binary STL in mm.

### Your own library

Shape models and retention parts that you add are stored in this browser only (IndexedDB). Nothing ships
with the app: manufacturer part files and patient data are not part of this repository. A generic demo
magnet (not a real product) is built in so that the workflow can be tried without files.

Retention part files must be bodies of revolution standing on their axis (as catalogue CAD exports are).
The wider end is taken as the skin side; *Flip part* swaps it.

## Test data

`npm run make-test-head` regenerates `public/samples/test-head.stl`, a synthetic head with a healthy ear on one side and a defect on the other, plus ground truth used by the tests.

See `docs/ARCHITECTURE.md` for the structure and the extension points for later stages.

## Status

Research prototype. Not a medical device; every exported part must be checked by a qualified clinician or technician before use.
