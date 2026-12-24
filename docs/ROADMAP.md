# Roadmap (from the clinical requirements)

Stage 1 (done): ear module - scan import, symmetry plane, mirrored or imported ear, margin, fitting
surface with gap and feathered edge, auditory canal, mesh check, STL export.

Planned, in the order they build on each other:

1. **Module switch: ear / nose / orbit.** The top bar already lists them; each module is a workflow on
   the shared kernel (`buildOnlayProsthesis`). Needs: face scan with nose defect and with eye defect.
2. **Shape source prompt.** At the shape step the program asks: mirrored healthy side, pre-operative
   scan of the patient, library model, or a file (`ShapeOrigin`). Needs: library scans.
3. **Automatic adaptation.** Initial placement and scale of the shape on the defect (landmarks +
   registration to the surrounding skin), followed by manual move / rotate (full 360 degrees) / scale.
4. **Retention: magnets and bar.** Catalogue of magnet geometries (`RetentionElement`); sockets are cut
   into the thickness of the prosthesis at the scanned abutment positions, with a wall-thickness check.
   Needs: magnet data.
5. **Openings.** Nostrils (curved bores from the library shape) and the auditory canal share the bore
   mechanism; nostrils need a swept, non-cylindrical cutter.
6. **Sculpt layer.** After the automatic build: grab/move (e.g. nose tip left-right), add wax, remove
   wax, smooth (`SculptTool`). Geometry only.
7. **Texture layer.** Skin relief from uploaded samples with an age control, applied last as a
   `SurfaceFinisher`, so geometry and texture stay two independent levels. Needs: texture samples.
8. **Casting mould** from the finished prosthesis.

Technical prerequisites: move geometry work to a Web Worker; save / load a case (Session is plain data).
