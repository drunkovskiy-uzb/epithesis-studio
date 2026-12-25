# Roadmap (from the clinical requirements)

## Done

- Case set-up as a guided start: load the defect scan, choose the part (ear / nose / orbit), choose the
  shape source (pre-operative scan, own library, mirrored healthy side).
- Shape placement: drop on click, move / rotate (full 360 degrees) / scale handles, flip, *Align to scan*.
- Adaptation: margin (automatic outline or clicked), fitting surface with gap, feathered edge, overhang
  clearance, blended seam between shape and base.
- Retention: local library of part files, sockets cut into the fitting side (insertable pocket or exact
  outline, fit clearance, depth and tilt per part).
- Openings: auditory canal (one) and nostrils (two) as straight bores.
- Free-form layer: move (grab), add wax, remove, smooth; undo / redo; fitting surface and sockets protected.
- Check (watertight, wall thickness, skin clearance) and STL export.

## Not done yet

1. **Texture layer.** Skin relief from uploaded samples with an age control, applied last on the outer
   surface only. The step exists in the workflow as a placeholder. Needs: texture samples.
2. **Nose and orbit on real data.** Both run on the shared workflow but are untested on real scans.
   Needs: face scan with a nose defect and with an eye defect.
3. **Nostrils as anatomical openings.** Currently straight cylinders; a curved, non-circular cutter is
   planned, ideally taken from the library nose itself.
4. **Automatic first placement.** The shape is dropped by a click and then seated by *Align to scan*;
   there is no landmark-based automatic placement and no automatic scaling yet.
5. **Retention.** Parts are placed by clicking; abutments are not detected automatically. A bar between
   magnets is not modelled. No dedicated check of the wall left above a socket (the general wall
   thickness check covers it).
6. **Free-form.** No dynamic remeshing: very large pulls stretch triangles. No symmetry option.
7. **Nose fitting by photo**, **casting mould**.

Known limits of the fitting surface: it is a 0.4 mm height field, so across sharp skin edges (e.g. the
rim of a pit) the triangles can cut the corner and use up the skin gap locally.

Technical: move geometry work to a Web Worker (the interface freezes during builds); save / load a case.
