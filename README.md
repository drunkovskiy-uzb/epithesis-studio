<img src="branding/logo.svg" alt="Epithesis Studio logo" width="96" />

# Epithesis Studio

Browser application for designing facial prostheses (epitheses). Stage 1: the ear.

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
(needs Playwright available to Node) and writes screenshots to `e2e/out/`.

## Workflow (ear)

1. **Scan** - open STL / OBJ / PLY (or drop a file). File units can be mm, cm, m or inch; a warning appears when the size is implausible for a head.
2. **Symmetry plane** (optional when the ear comes from a file) - click midline points and/or left-right pairs; refine automatically (mirror + trimmed ICP); correct by shift/tilt fields or by dragging the plane in 3D. A mirrored overlay and the median mirror deviation show the quality.
3. **Ear shape** - either select the healthy ear on the scan (click + brush) and mirror it, or import a separate ear model (repaired and simplified on import; can be flipped left/right). Place it with "Drop on click" and the move / rotate / scale handles.
4. **Margin & base** - click points around the defect; they form a smooth closed margin. The fitting surface follows the scan with an adjustable gap, the base plate feathers out towards the margin, and overhanging parts of the ear keep a clearance to the skin.
5. **Auditory canal** - click the opening, set diameter, direction and depth.
6. **Check & export** - watertightness, wall thickness (with colour map), skin clearance; export binary STL in mm.

## Test data

`npm run make-test-head` regenerates `public/samples/test-head.stl`, a synthetic head with a healthy ear on one side and a defect on the other, plus ground truth used by the tests.

See `docs/ARCHITECTURE.md` for the structure and the extension points for later stages.

## Status

Research prototype. Not a medical device; every exported part must be checked by a qualified clinician or technician before use.
