import * as THREE from 'three';
import type { Plane, TriMesh, Vec3 } from '../core/types';
import { addScaled, dot, normalize, orthoBasis, scale as vscale, sub } from '../core/math/vec';
import { bounds, meshCentroid, scaleMesh, toBufferGeometry, transformMesh, triCount, vertCount } from '../core/mesh/TriMesh';
import { MeshIndex } from '../core/mesh/MeshIndex';
import { buildTopology, cleanPatch, submesh } from '../core/mesh/topology';
import { formatFromName, parseMesh, UNIT_SCALE } from '../core/io/importMesh';
import { exportBinaryStl } from '../core/io/exportStl';
import { adjustPlane, fitPlaneFromLandmarks, mirrorMesh, refinePlaneICP, reflectPoint, reflectionMatrix, signedDistance } from '../core/symmetry/plane';
import { brush, countSelected, growSphere } from '../core/selection/region';
import { buildMarginLoop, distanceToLoop } from '../core/prosthesis/margin';
import { buildOnlayProsthesis, type BoreParams } from '../core/prosthesis/buildOnlay';
import { prepareImportedShape } from '../core/prosthesis/shapeImport';
import { validateMesh } from '../core/validate/validate';
import { MODULES } from '../modules/registry';
import { Viewer, type GizmoMode, type PickHit } from './Viewer';
import { download, h, numberField } from './dom';
import { newSession, type Session } from './session';

type StepId = 'scan' | 'symmetry' | 'ear' | 'margin' | 'canal' | 'check';
interface Step { id: StepId; title: string; hint: string; enabled: () => boolean; done: () => boolean; render: () => HTMLElement[] }

const COLORS = {
  scan: new THREE.Color(0xcdb9a8), selected: new THREE.Color(0x2bb3a3), ear: 0x5b9bf0, result: 0xe7a58c,
  midline: 0xffd24a, pairA: 0xff7a59, pairB: 0x59c1ff, margin: 0xff4f7b, plane: 0x59c1ff, canal: 0xff3b30,
};
const fmt = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '–');

export class App {
  session: Session = newSession();
  readonly viewer: Viewer;
  stepIndex = 0;
  private readonly steps: Step[];
  private readonly stepList: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly busyEl: HTMLElement;
  private readonly toastEl: HTMLElement;
  // transient UI state
  private landmarkMode: 'midline' | 'pair' = 'midline';
  private showMirror = false;
  private planeGizmo: GizmoMode | null = null;
  private earTool: 'pick' | 'add' | 'erase' | 'place' | GizmoMode = 'pick';
  private earSeed: { tri: number; center: Vec3 } | null = null;
  private showThickness = true;
  private showScanInCheck = true;
  private showEarInMargin = true;
  private deviationTimer = 0;

  constructor(root: HTMLElement) {
    const viewport = h('div', { class: 'viewport' });
    this.stepList = h('ol', { class: 'steps' });
    this.panel = h('div', { class: 'panel' });
    this.hint = h('div', { class: 'hint' });
    this.busyEl = h('div', { class: 'busy', hidden: true }, h('div', { class: 'spinner' }), h('span', {}, 'Working…'));
    this.toastEl = h('div', { class: 'toast', hidden: true, role: 'status' });
    root.append(
      h('header', { class: 'topbar' },
        h('div', { class: 'brand' }, h('img', { class: 'logo', src: './logo-mark.svg', alt: '', width: 26, height: 26 }), 'Epithesis Studio'),
        h('nav', { class: 'modules', 'aria-label': 'Prosthesis type' },
          ...MODULES.map((m) => h('button', {
            class: 'module' + (m.status === 'ready' ? ' active' : ''), disabled: m.status !== 'ready', title: m.summary,
          }, m.label, m.status !== 'ready' ? h('span', { class: 'soon' }, 'planned') : null))),
        h('div', { class: 'privacy', title: 'Scans are processed in this browser tab only. Nothing is uploaded.' }, '● Local processing — no data leaves this device'),
      ),
      h('main', { class: 'layout' },
        h('aside', { class: 'sidebar' }, this.stepList, this.panel, h('footer', { class: 'credit' }, 'Designed by Dr. Unkovskiy')),
        h('section', { class: 'stage' }, viewport, this.hint, this.busyEl, this.toastEl,
          h('div', { class: 'viewtools' },
            h('button', { title: 'Frame everything', onClick: () => this.frameAll() }, 'Fit view'),
            h('span', { class: 'mousehelp' }, 'Drag: rotate · Right-drag: pan · Wheel: zoom'))),
      ),
    );
    this.viewer = new Viewer(viewport);
    this.viewer.onClick = (hit) => this.onClick(hit);
    this.viewer.onPaint = (hit) => this.onPaint(hit);
    this.viewer.onPaintEnd = () => this.renderPanel();

    const s = () => this.session;
    this.steps = [
      { id: 'scan', title: 'Scan', hint: 'Open a face scan (STL, OBJ or PLY).', enabled: () => true, done: () => !!s().scan, render: () => this.renderScan() },
      { id: 'symmetry', title: 'Symmetry plane', hint: 'Click landmarks on the scan to define the mid-sagittal plane. Skip this step if you import a separate ear model.', enabled: () => !!s().scan, done: () => !!s().symmetry.plane, render: () => this.renderSymmetry() },
      { id: 'ear', title: 'Ear shape', hint: 'Mirror the healthy ear from the scan, or import an ear model, and fit it to the defect.', enabled: () => !!s().scan, done: () => !!s().ear.local, render: () => this.renderEar() },
      { id: 'margin', title: 'Margin & base', hint: 'Click points around the defect to outline the prosthesis margin.', enabled: () => !!s().scan, done: () => !!s().result && !s().stale, render: () => this.renderMargin() },
      { id: 'canal', title: 'Auditory canal', hint: 'Click where the canal should open, then adjust direction and diameter.', enabled: () => !!s().result, done: () => !!s().result && s().canal.enabled && !s().stale, render: () => this.renderCanal() },
      { id: 'check', title: 'Check & export', hint: 'Review the mesh check, then export the STL.', enabled: () => !!s().result, done: () => !!s().check.report?.ok && !s().stale, render: () => this.renderCheck() },
    ];
    this.setupDrop(root);
    this.goto(0);
  }

  // ---------------------------------------------------------------- shell

  private get stepId(): StepId { return this.steps[this.stepIndex].id; }

  goto(i: number): void {
    if (!this.steps[i].enabled()) return;
    this.stepIndex = i;
    this.viewer.detachGizmo();
    this.planeGizmo = null;
    if (this.stepId === 'ear') {
      if (!this.session.symmetry.plane && !this.session.ear.local) this.session.ear.source = 'file';
      this.earTool = this.session.ear.local ? 'translate' : 'pick';
    }
    this.renderPanel();
    this.syncScene();
    if (this.stepId === 'check' && this.session.result && !this.session.stale && !this.session.check.report) void this.runCheck();
  }

  private renderPanel(): void {
    this.stepList.replaceChildren(...this.steps.map((st, i) => h('li', {},
      h('button', {
        class: 'step' + (i === this.stepIndex ? ' current' : '') + (st.done() ? ' done' : ''),
        disabled: !st.enabled(), 'aria-current': i === this.stepIndex ? 'step' : undefined, onClick: () => this.goto(i),
      }, h('span', { class: 'num' }, st.done() ? '✓' : String(i + 1)), st.title))));
    const step = this.steps[this.stepIndex];
    const next = this.steps[this.stepIndex + 1];
    const content: HTMLElement[] = [h('h2', {}, step.title), ...step.render().filter(Boolean)];
    if (next) content.push(h('div', { class: 'nav' }, h('button', { class: 'primary', id: 'next-step', disabled: !next.enabled(), onClick: () => this.goto(this.stepIndex + 1) }, `Next: ${next.title} →`)));
    this.panel.replaceChildren(...content);
    this.hint.textContent = step.hint;
  }

  toast(text: string, kind: 'info' | 'error' = 'info'): void {
    this.toastEl.textContent = text;
    this.toastEl.className = 'toast ' + kind;
    this.toastEl.hidden = false;
    clearTimeout((this.toastEl as any)._t);
    (this.toastEl as any)._t = setTimeout(() => { this.toastEl.hidden = true; }, kind === 'error' ? 9000 : 4000);
  }

  /** Run a heavy synchronous job with a visible busy state and error reporting. */
  async busy<T>(fn: () => T | Promise<T>): Promise<T | undefined> {
    this.busyEl.hidden = false;
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 20)));
    try {
      return await fn();
    } catch (e) {
      console.error(e);
      this.toast((e as Error).message || String(e), 'error');
      return undefined;
    } finally {
      this.busyEl.hidden = true;
    }
  }

  private setupDrop(root: HTMLElement): void {
    root.addEventListener('dragover', (e) => { e.preventDefault(); });
    root.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (f) void this.openFile(f);
    });
  }

  frameAll(): void {
    const sc = this.session.scan;
    if (!sc) return;
    const b = bounds(sc.mesh);
    this.viewer.frame(b.center, sc.diagonal / 2);
  }

  /** Look at the head from one side of the symmetry plane. */
  viewSide(side: number): void {
    const { scan, symmetry } = this.session;
    if (!scan || !symmetry.plane) return;
    const c = bounds(scan.mesh).center;
    const target = addScaled(c, symmetry.plane.normal, side * scan.diagonal * 0.2);
    this.viewer.frame(target, scan.diagonal * 0.28, vscale(symmetry.plane.normal, side));
  }

  // ---------------------------------------------------------------- scene

  private invalidate(): void {
    const s = this.session;
    if (s.result) s.stale = true;
    s.check.report = null;
    s.check.clearance = null;
  }

  private syncScene(): void {
    const v = this.viewer, s = this.session, id = this.stepId;
    const scan = v.get<THREE.Mesh>('scan');
    v.show('scan', id !== 'check' || this.showScanInCheck);
    v.show('landmarks', id === 'symmetry');
    v.show('plane', id === 'symmetry');
    v.show('mirror', id === 'symmetry' && this.showMirror);
    v.show('ear', id === 'ear' || (id === 'margin' && this.showEarInMargin && (!s.result || s.stale)));
    v.show('margin', id === 'margin' || id === 'canal');
    v.show('result', (id === 'margin' || id === 'canal' || id === 'check') && !!s.result);
    v.show('canal', id === 'canal');
    const result = v.get('result');
    v.pickables = id === 'canal' ? [result, scan].filter(Boolean) as THREE.Object3D[] : scan ? [scan] : [];
    v.paintMode = id === 'ear' && (this.earTool === 'add' || this.earTool === 'erase');
    this.paintScan();
    this.paintResult();
    const earObj = v.get('ear');
    if (id === 'ear' && earObj && (this.earTool === 'translate' || this.earTool === 'rotate' || this.earTool === 'scale')) {
      v.attachGizmo(earObj, this.earTool, () => this.onEarMoved());
    } else if (id === 'symmetry' && this.planeGizmo && v.get('plane')) {
      v.attachGizmo(v.get('plane')!, this.planeGizmo, () => this.onPlaneDragged());
    } else v.detachGizmo();
  }

  private paintScan(): void {
    const mesh = this.viewer.get<THREE.Mesh>('scan');
    const sc = this.session.scan;
    if (!mesh || !sc) return;
    const col = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    const arr = col.array as Float32Array;
    const base = COLORS.scan;
    for (let i = 0; i < arr.length; i += 3) { arr[i] = base.r; arr[i + 1] = base.g; arr[i + 2] = base.b; }
    const sel = this.session.ear.selection;
    if (sel && this.stepId === 'ear' && this.session.ear.source === 'scan') {
      const c = COLORS.selected, ix = sc.mesh.indices;
      for (let t = 0; t < sel.length; t++) {
        if (!sel[t]) continue;
        for (let k = 0; k < 3; k++) { const vi = ix[3 * t + k] * 3; arr[vi] = c.r; arr[vi + 1] = c.g; arr[vi + 2] = c.b; }
      }
    }
    col.needsUpdate = true;
  }

  private paintResult(): void {
    const mesh = this.viewer.get<THREE.Mesh>('result');
    const rep = this.session.check.report;
    if (!mesh) return;
    const col = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    const arr = col.array as Float32Array;
    const base = new THREE.Color(COLORS.result);
    const map = this.stepId === 'check' && this.showThickness && rep && rep.thickness.perVertex.length * 3 === arr.length;
    const c = new THREE.Color();
    for (let i = 0; i < arr.length / 3; i++) {
      if (map) {
        const th = rep!.thickness.perVertex[i], thr = rep!.thickness.threshold;
        if (rep!.thickness.marginVertex[i]) c.setRGB(0.55, 0.62, 0.72);
        else if (th < thr) c.setRGB(0.92, 0.2, 0.18);
        else if (th < 2 * thr) c.setRGB(0.95, 0.78, 0.25).lerp(new THREE.Color(0.35, 0.75, 0.45), (th - thr) / thr);
        else c.setRGB(0.35, 0.75, 0.45);
      } else c.copy(base);
      arr[3 * i] = c.r; arr[3 * i + 1] = c.g; arr[3 * i + 2] = c.b;
    }
    col.needsUpdate = true;
  }

  private markers(points: Array<{ p: Vec3; color: number }>, radius: number): THREE.Group {
    const g = new THREE.Group();
    const geo = new THREE.SphereGeometry(radius, 16, 12);
    for (const { p, color } of points) {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color }));
      m.position.set(...p);
      g.add(m);
    }
    return g;
  }

  // ---------------------------------------------------------------- step 1: scan

  async openFile(file: File): Promise<void> {
    await this.busy(async () => {
      const raw = parseMesh(await file.arrayBuffer(), formatFromName(file.name));
      this.loadScan(raw, file.name, this.session.scan?.unit ?? 'mm');
    });
  }

  async loadSample(): Promise<void> {
    await this.busy(async () => {
      const res = await fetch('./samples/test-head.stl');
      if (!res.ok) throw new Error('Sample scan is not available');
      this.loadScan(parseMesh(await res.arrayBuffer(), 'stl'), 'test-head.stl', 'mm');
    });
  }

  loadScan(raw: TriMesh, name: string, unit: string): void {
    const mesh = unit === 'mm' ? raw : scaleMesh(raw, UNIT_SCALE[unit]);
    const index = new MeshIndex(mesh);
    const b = bounds(mesh);
    const fresh = newSession();
    fresh.base = this.session.base;
    fresh.check.minThickness = this.session.check.minThickness;
    fresh.scan = { name, raw, unit, mesh, index, topology: buildTopology(mesh), diagonal: Math.hypot(...b.size) };
    this.session = fresh;
    const v = this.viewer;
    for (const n of ['landmarks', 'plane', 'mirror', 'ear', 'margin', 'result', 'canal']) v.set(n, null);
    const geo = index.geometry;
    geo.computeVertexNormals();
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertCount(mesh) * 3), 3));
    (geo as any).boundsTree = index.bvh;
    const obj = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.75, metalness: 0, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    }));
    v.set('scan', obj);
    v.camera.up.set(0, 1, 0);
    v.frame(b.center, fresh.scan.diagonal / 2, [0.3, 0.15, 1]);
    this.goto(0);
  }

  private renderScan(): HTMLElement[] {
    const sc = this.session.scan;
    const file = h('input', { type: 'file', accept: '.stl,.obj,.ply', id: 'scan-file', hidden: true, onChange: (e: Event) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) void this.openFile(f);
    } });
    const out: HTMLElement[] = [
      h('p', { class: 'lead' }, 'Open a 3D scan of the face. Files are read locally and never uploaded.'),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onClick: () => file.click() }, 'Open scan…'), file,
        h('button', { id: 'load-sample', onClick: () => void this.loadSample() }, 'Load sample head')),
      h('p', { class: 'muted' }, 'STL, OBJ or PLY · you can also drop a file anywhere in the window.'),
    ];
    if (sc) {
      const b = bounds(sc.mesh);
      const maxDim = Math.max(...b.size);
      const unit = h('select', { id: 'unit', 'aria-label': 'File units', onChange: (e: Event) => this.loadScan(sc.raw, sc.name, (e.target as HTMLSelectElement).value) },
        ...Object.keys(UNIT_SCALE).map((u) => h('option', { value: u, selected: u === sc.unit }, u)));
      out.push(
        h('dl', { class: 'facts', id: 'scan-info' },
          h('dt', {}, 'File'), h('dd', {}, sc.name),
          h('dt', {}, 'Triangles'), h('dd', {}, triCount(sc.mesh).toLocaleString('en')),
          h('dt', {}, 'Size'), h('dd', {}, `${fmt(b.size[0])} × ${fmt(b.size[1])} × ${fmt(b.size[2])} mm`),
          h('dt', {}, 'Surface'), h('dd', {}, sc.topology.boundaryEdges ? 'open scan' : 'closed mesh', sc.topology.nonManifoldEdges ? ` · ${sc.topology.nonManifoldEdges} non-manifold edges` : ''),
          h('dt', {}, 'File units'), h('dd', {}, unit)),
      );
      if (maxDim < 80 || maxDim > 600) {
        out.push(h('p', { class: 'warn', id: 'unit-warning' }, `The scan measures ${fmt(maxDim)} mm across, which is unusual for a head. Check the file units above.`));
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- step 2: symmetry

  private updatePlane(refit: boolean): void {
    const sym = this.session.symmetry;
    if (refit) {
      const pairs = sym.pairs.filter((p): p is [Vec3, Vec3] => !!p[1]);
      sym.auto = fitPlaneFromLandmarks(sym.midline, pairs);
      sym.source = 'landmarks';
    }
    sym.plane = sym.auto ? adjustPlane(sym.auto, sym.adjust) : null;
    sym.deviation = null;
    this.drawSymmetry();
    this.remirrorEar();
    clearTimeout(this.deviationTimer);
    this.deviationTimer = window.setTimeout(() => this.computeDeviation(), 120);
  }

  private computeDeviation(): void {
    const { scan, symmetry } = this.session;
    if (!scan || !symmetry.plane) return;
    const n = vertCount(scan.mesh), d: number[] = [];
    const stepSize = Math.max(1, Math.floor(n / 1500));
    for (let i = 0; i < n; i += stepSize) {
      const p: Vec3 = [scan.mesh.positions[3 * i], scan.mesh.positions[3 * i + 1], scan.mesh.positions[3 * i + 2]];
      d.push(scan.index.closest(reflectPoint(p, symmetry.plane))!.distance);
    }
    d.sort((a, b) => a - b);
    symmetry.deviation = d[d.length >> 1];
    const el = document.getElementById('deviation');
    if (el) el.textContent = `${fmt(symmetry.deviation, 2)} mm`;
  }

  private drawSymmetry(): void {
    const { scan, symmetry: sym } = this.session;
    if (!scan) return;
    const v = this.viewer;
    const pts: Array<{ p: Vec3; color: number }> = sym.midline.map((p) => ({ p, color: COLORS.midline }));
    for (const [a, b] of sym.pairs) { pts.push({ p: a, color: COLORS.pairA }); if (b) pts.push({ p: b, color: COLORS.pairB }); }
    v.set('landmarks', this.markers(pts, scan.diagonal * 0.006));
    if (!sym.plane) { v.set('plane', null); v.set('mirror', null); this.syncScene(); return; }
    let obj = v.get<THREE.Mesh>('plane');
    if (!obj) {
      const size = scan.diagonal * 0.75;
      obj = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({
        color: COLORS.plane, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false,
      }));
      obj.add(new THREE.LineSegments(new THREE.EdgesGeometry(obj.geometry), new THREE.LineBasicMaterial({ color: COLORS.plane })));
      v.set('plane', obj);
    }
    if (!v.gizmo.dragging) {
      const c = bounds(scan.mesh).center;
      const onPlane = addScaled(c, sym.plane.normal, -signedDistance(c, sym.plane));
      obj.position.set(...onPlane);
      obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...sym.plane.normal));
    }
    let mirror = v.get<THREE.Mesh>('mirror');
    if (!mirror) {
      const geo = v.get<THREE.Mesh>('scan')!.geometry;
      geo.userData.shared = true;
      mirror = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x4f9dff, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false, roughness: 0.8 }));
      mirror.matrixAutoUpdate = false;
      v.set('mirror', mirror);
    }
    mirror.matrix.copy(reflectionMatrix(sym.plane));
    mirror.matrixWorldNeedsUpdate = true;
    this.syncScene();
  }

  private onPlaneDragged(): void {
    const obj = this.viewer.get('plane');
    if (!obj) return;
    const n = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
    const sym = this.session.symmetry;
    sym.auto = { point: [obj.position.x, obj.position.y, obj.position.z], normal: normalize([n.x, n.y, n.z]) };
    sym.adjust = { offset: 0, tiltA: 0, tiltB: 0 };
    sym.source = 'manual';
    this.invalidate();
    this.updatePlane(false);
  }

  private renderSymmetry(): HTMLElement[] {
    const sym = this.session.symmetry;
    const mode = (id: 'midline' | 'pair', label: string) => h('button', {
      class: 'seg' + (this.landmarkMode === id ? ' on' : ''), id: 'mode-' + id, 'aria-pressed': this.landmarkMode === id,
      onClick: () => { this.landmarkMode = id; this.renderPanel(); },
    }, label);
    const pendingPair = sym.pairs.some((p) => !p[1]);
    const items: HTMLElement[] = [
      ...sym.midline.map((_, i) => h('li', {}, h('span', { class: 'dot', style: { background: '#ffd24a' } }), `Midline point ${i + 1}`,
        h('button', { class: 'x', 'aria-label': 'Remove', onClick: () => { sym.midline.splice(i, 1); this.invalidate(); this.updatePlane(true); this.renderPanel(); } }, '×'))),
      ...sym.pairs.map((p, i) => h('li', {}, h('span', { class: 'dot', style: { background: '#ff7a59' } }), `Pair ${i + 1}` + (p[1] ? '' : ' — click the matching point on the other side'),
        h('button', { class: 'x', 'aria-label': 'Remove', onClick: () => { sym.pairs.splice(i, 1); this.invalidate(); this.updatePlane(true); this.renderPanel(); } }, '×'))),
    ];
    const adjust = (key: 'offset' | 'tiltA' | 'tiltB', label: string, unit: string, range: number) => numberField({
      label, unit, min: -range, max: range, step: 0.1, value: sym.adjust[key], id: 'adj-' + key,
      onInput: (val) => { sym.adjust[key] = val; this.invalidate(); this.updatePlane(false); },
    });
    const gizmoBtn = (m: GizmoMode | null, label: string) => h('button', {
      class: 'seg' + (this.planeGizmo === m ? ' on' : ''), disabled: !sym.plane,
      onClick: () => { this.planeGizmo = m; this.renderPanel(); this.syncScene(); },
    }, label);
    return [
      h('p', { class: 'lead' }, 'Mark points on the facial midline (nasion, nose tip, chin) or matching left–right pairs.'),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Landmark type' }, mode('midline', 'Midline point'), mode('pair', 'Left–right pair')),
      pendingPair ? h('p', { class: 'muted' }, 'Pair started: click the matching point on the other side.') : null as any,
      items.length ? h('ul', { class: 'list', id: 'landmarks' }, ...items) : h('p', { class: 'muted' }, 'No landmarks yet. Needs 3 midline points or 1 pair.'),
      h('div', { class: 'row' },
        h('button', { disabled: !items.length, onClick: () => { sym.midline = []; sym.pairs = []; this.invalidate(); this.updatePlane(true); this.renderPanel(); } }, 'Clear landmarks')),
      h('h3', {}, 'Plane'),
      sym.plane
        ? h('dl', { class: 'facts' },
          h('dt', {}, 'Source'), h('dd', { id: 'plane-source' }, sym.source === 'landmarks' ? 'landmarks' : sym.source === 'refined' ? 'automatic refinement' : 'dragged in 3D'),
          h('dt', { title: 'Median distance between the scan and its mirror image. Lower is more symmetric.' }, 'Mirror deviation'), h('dd', { id: 'deviation' }, sym.deviation === null ? '…' : `${fmt(sym.deviation, 2)} mm`))
        : h('p', { class: 'muted', id: 'plane-missing' }, 'Not defined yet.'),
      h('div', { class: 'row' },
        h('button', { id: 'refine', disabled: !sym.plane, title: 'Registers the mirrored scan to the original and takes the plane half-way', onClick: () => void this.refinePlane() }, 'Refine automatically'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'show-mirror', checked: this.showMirror, disabled: !sym.plane, onChange: (e: Event) => { this.showMirror = (e.target as HTMLInputElement).checked; this.syncScene(); } }), 'Show mirrored scan')),
      h('h3', {}, 'Manual correction'),
      adjust('offset', 'Shift', 'mm', 15), adjust('tiltA', 'Tilt A', '°', 15), adjust('tiltB', 'Tilt B', '°', 15),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Drag plane in 3D' }, gizmoBtn(null, 'No handle'), gizmoBtn('translate', 'Drag: move'), gizmoBtn('rotate', 'Drag: rotate')),
      h('div', { class: 'row' }, h('button', { disabled: !sym.plane, onClick: () => { sym.adjust = { offset: 0, tiltA: 0, tiltB: 0 }; this.invalidate(); this.updatePlane(false); this.renderPanel(); } }, 'Reset correction')),
    ].filter(Boolean);
  }

  async refinePlane(): Promise<void> {
    const { scan, symmetry: sym } = this.session;
    if (!scan || !sym.plane) return;
    await this.busy(() => {
      const r = refinePlaneICP(scan.mesh, scan.index, sym.plane!);
      sym.auto = r.plane;
      sym.adjust = { offset: 0, tiltA: 0, tiltB: 0 };
      sym.source = 'refined';
      this.invalidate();
      this.updatePlane(false);
      this.toast(`Plane refined (fit ${fmt(r.rms, 2)} mm RMS).`);
    });
    this.renderPanel();
  }

  // ---------------------------------------------------------------- step 3: ear

  private worldEar(): TriMesh | null {
    const e = this.session.ear;
    if (!e.local) return null;
    const m = new THREE.Matrix4().compose(new THREE.Vector3(...e.position), new THREE.Quaternion(...e.quaternion), new THREE.Vector3(...e.scale));
    return transformMesh(e.local, m);
  }

  private remirrorEar(keepPlacement = true): void {
    const { scan, symmetry, ear } = this.session;
    if (!scan || !symmetry.plane || !ear.selection || !ear.local || ear.source !== 'scan') return;
    this.mirrorEar(keepPlacement);
  }

  mirrorEar(keepPlacement = false): void {
    const { scan, symmetry, ear } = this.session;
    if (!scan || !symmetry.plane || !ear.selection) return;
    if (countSelected(ear.selection) < 50) throw new Error('Select the healthy ear first.');
    const patch = cleanPatch(submesh(scan.mesh, (t) => ear.selection![t] === 1));
    ear.healthySide = Math.sign(signedDistance(meshCentroid(patch), symmetry.plane)) || 1;
    const mirrored = mirrorMesh(patch, symmetry.plane);
    const oldPivot = ear.pivot;
    const pivot = meshCentroid(mirrored);
    const local = { positions: mirrored.positions.slice(), indices: mirrored.indices };
    for (let i = 0; i < local.positions.length; i += 3) { local.positions[i] -= pivot[0]; local.positions[i + 1] -= pivot[1]; local.positions[i + 2] -= pivot[2]; }
    const hadPlacement = keepPlacement && !!ear.local;
    ear.source = 'scan';
    ear.local = local;
    ear.pivot = pivot;
    if (hadPlacement) ear.position = [ear.position[0] + pivot[0] - oldPivot[0], ear.position[1] + pivot[1] - oldPivot[1], ear.position[2] + pivot[2] - oldPivot[2]];
    else { ear.position = pivot; ear.quaternion = [0, 0, 0, 1]; ear.scale = [1, 1, 1]; }
    this.showEar();
  }

  private showEar(): void {
    const ear = this.session.ear;
    if (!ear.local) { this.viewer.set('ear', null); return; }
    const obj = new THREE.Mesh(toBufferGeometry(ear.local), new THREE.MeshStandardMaterial({ color: COLORS.ear, roughness: 0.6, side: THREE.DoubleSide }));
    obj.position.set(...ear.position);
    obj.quaternion.set(...ear.quaternion);
    obj.scale.set(...ear.scale);
    this.viewer.set('ear', obj);
    this.invalidate();
  }

  /** Use a separate model file as the ear shape (library ear, sculpt, scan of the other side). */
  async importEar(file: File): Promise<void> {
    const data = await file.arrayBuffer();
    const format = formatFromName(file.name);
    await this.busy(() => {
      const raw = parseMesh(data, format);
      if (triCount(raw) > 400_000) this.toast(`Dense model (${(triCount(raw) / 1e6).toFixed(1)} M triangles): simplifying, this can take up to a minute…`);
    });
    await this.busy(() => {
      const { scan, ear } = this.session;
      if (!scan) return;
      const { mesh, report } = prepareImportedShape(parseMesh(data, format));
      const pivot = meshCentroid(mesh);
      const local = { positions: mesh.positions.slice(), indices: mesh.indices };
      for (let i = 0; i < local.positions.length; i += 3) { local.positions[i] -= pivot[0]; local.positions[i + 1] -= pivot[1]; local.positions[i + 2] -= pivot[2]; }
      ear.source = 'file';
      ear.fileName = file.name;
      const size = bounds(local).size;
      ear.importNote = `${triCount(mesh).toLocaleString('en')} triangles` + (report.decimatedFrom ? ` (simplified from ${report.decimatedFrom.toLocaleString('en')})` : '') +
        ` · ${fmt(size[0])} × ${fmt(size[1])} × ${fmt(size[2])} mm · ${report.closed ? 'solid model' : 'open surface'}` +
        (report.filledHoles || report.removedTriangles ? ` · repaired (${report.filledHoles} holes closed)` : '');
      ear.local = local;
      // start next to the scan, in the model's own orientation; the user then drops it on the defect
      const b = bounds(scan.mesh);
      ear.pivot = b.center;
      ear.position = b.center;
      ear.quaternion = [0, 0, 0, 1];
      ear.scale = [1, 1, 1];
      this.showEar();
      this.earTool = 'place';
    });
    this.renderPanel();
    this.syncScene();
  }

  /** Mirror an imported ear left <-> right (keeps its placement). */
  flipEar(): void {
    const ear = this.session.ear;
    if (!ear.local) return;
    const local = { positions: ear.local.positions.slice(), indices: ear.local.indices.slice() };
    for (let i = 0; i < local.positions.length; i += 3) local.positions[i] = -local.positions[i];
    for (let t = 0; t < local.indices.length; t += 3) { const tmp = local.indices[t + 1]; local.indices[t + 1] = local.indices[t + 2]; local.indices[t + 2] = tmp; }
    ear.local = local;
    this.showEar();
    this.syncScene();
  }

  /** Drop the ear so that it rests on a clicked point of the scan. */
  private placeEarAt(hit: PickHit): void {
    const { scan, ear } = this.session;
    if (!scan || !ear.local) return;
    const p = scan.mesh.positions, ix = scan.mesh.indices, t = hit.faceIndex;
    const A = new THREE.Vector3(p[3 * ix[3 * t]], p[3 * ix[3 * t] + 1], p[3 * ix[3 * t] + 2]);
    const B = new THREE.Vector3(p[3 * ix[3 * t + 1]], p[3 * ix[3 * t + 1] + 1], p[3 * ix[3 * t + 1] + 2]);
    const C = new THREE.Vector3(p[3 * ix[3 * t + 2]], p[3 * ix[3 * t + 2] + 1], p[3 * ix[3 * t + 2] + 2]);
    const n = B.sub(A).cross(C.sub(A)).normalize();
    // rest the shape on the skin with a small embed
    const m = new THREE.Matrix4().compose(new THREE.Vector3(), new THREE.Quaternion(...ear.quaternion), new THREE.Vector3(...ear.scale));
    const v = new THREE.Vector3();
    let lo = Infinity;
    const lp = ear.local.positions;
    const stride = Math.max(1, Math.floor(lp.length / 3 / 20000));
    // only the part of the shape near its centre line decides the resting height: a curved or
    // tilted base would otherwise leave the middle floating
    let loAll = Infinity;
    for (let i = 0; i < lp.length / 3; i += stride) {
      v.set(lp[3 * i], lp[3 * i + 1], lp[3 * i + 2]).applyMatrix4(m);
      const hgt = v.dot(n);
      loAll = Math.min(loAll, hgt);
      if (v.lengthSq() - hgt * hgt < 12 * 12) lo = Math.min(lo, hgt);
    }
    if (!Number.isFinite(lo)) lo = loAll;
    const lift = -lo - 1.5;
    this.setEarPlacement({ position: [hit.point[0] + n.x * lift, hit.point[1] + n.y * lift, hit.point[2] + n.z * lift] });
  }

  private onEarMoved(): void {
    const obj = this.viewer.get('ear');
    if (!obj) return;
    const e = this.session.ear;
    e.position = [obj.position.x, obj.position.y, obj.position.z];
    e.quaternion = [obj.quaternion.x, obj.quaternion.y, obj.quaternion.z, obj.quaternion.w];
    e.scale = [obj.scale.x, obj.scale.y, obj.scale.z];
    this.invalidate();
    const el = document.getElementById('ear-offset');
    if (el) el.textContent = this.earOffsetText();
  }

  private earOffsetText(): string {
    const e = this.session.ear;
    const d = sub(e.position, e.pivot);
    const q = new THREE.Quaternion(...e.quaternion);
    const angle = (2 * Math.acos(Math.min(1, Math.abs(q.w))) * 180) / Math.PI;
    return `moved ${fmt(Math.hypot(...d))} mm · rotated ${fmt(angle)}° · scale ${fmt(e.scale[0] * 100, 0)}/${fmt(e.scale[1] * 100, 0)}/${fmt(e.scale[2] * 100, 0)} %`;
  }

  /** Programmatic placement (numeric controls and tests). */
  setEarPlacement(p: Partial<{ position: Vec3; quaternion: [number, number, number, number]; scale: Vec3 }>): void {
    const e = this.session.ear, obj = this.viewer.get('ear');
    if (!obj) return;
    if (p.position) obj.position.set(...p.position);
    if (p.quaternion) obj.quaternion.set(...p.quaternion);
    if (p.scale) obj.scale.set(...p.scale);
    void e;
    this.onEarMoved();
  }

  private renderEar(): HTMLElement[] {
    const e = this.session.ear;
    const n = e.selection ? countSelected(e.selection) : 0;
    const tool = (id: typeof this.earTool, label: string, disabled = false) => h('button', {
      class: 'seg' + (this.earTool === id ? ' on' : ''), id: 'tool-' + id, disabled, 'aria-pressed': this.earTool === id,
      onClick: () => { this.earTool = id; this.renderPanel(); this.syncScene(); },
    }, label);
    const hasPlane = !!this.session.symmetry.plane;
    const src = (id: 'scan' | 'file', label: string, disabled = false) => h('button', {
      class: 'seg' + (e.source === id ? ' on' : ''), id: 'src-' + id, disabled, 'aria-pressed': e.source === id,
      onClick: () => { e.source = id; this.earTool = e.local ? 'translate' : 'pick'; this.renderPanel(); this.syncScene(); },
    }, label);
    const out: HTMLElement[] = [
      h('p', { class: 'lead' }, 'Choose where the ear shape comes from, then fit it to the defect.'),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Ear source' },
        src('scan', 'Mirror healthy ear', !hasPlane), src('file', 'Import ear model')),
    ];
    if (e.source === 'scan') {
      out.push(
        !hasPlane ? h('p', { class: 'warn' }, 'Define the symmetry plane first (step 2).') : null as any,
        h('h3', {}, '1 · Select'),
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Selection tool' }, tool('pick', 'Click ear'), tool('add', 'Brush +'), tool('erase', 'Brush −')),
        numberField({ label: 'Selection radius', unit: 'mm', min: 10, max: 70, step: 1, value: e.selectionRadius, id: 'sel-radius',
          onInput: (val) => { e.selectionRadius = val; this.regrow(); }, onChange: () => this.renderPanel() }),
        numberField({ label: 'Brush radius', unit: 'mm', min: 1, max: 20, step: 0.5, value: e.brushRadius, onInput: (val) => { e.brushRadius = val; } }),
        h('p', { class: 'muted', id: 'sel-count' }, n ? `${n.toLocaleString('en')} triangles selected` : 'Nothing selected yet.'),
        h('div', { class: 'row' },
          h('button', { disabled: !n, onClick: () => { e.selection = null; this.earSeed = null; this.paintScan(); this.renderPanel(); } }, 'Clear selection'),
          hasPlane ? h('button', { onClick: () => this.viewSide(e.healthySide) }, 'View healthy side') : null),
        h('h3', {}, '2 · Mirror'),
        h('div', { class: 'row' },
          h('button', { class: 'primary', id: 'mirror-ear', disabled: n < 50 || !hasPlane, onClick: () => {
            void this.busy(() => { this.mirrorEar(); this.earTool = 'translate'; this.viewSide(-this.session.ear.healthySide); }).then(() => { this.renderPanel(); this.syncScene(); });
          } }, e.local ? 'Mirror again' : 'Mirror to defect side'),
          h('button', { disabled: !e.local || !hasPlane, onClick: () => this.viewSide(-e.healthySide) }, 'View defect side')),
      );
    } else {
      const file = h('input', { type: 'file', accept: '.stl,.obj,.ply', id: 'ear-file', hidden: true, onChange: (ev: Event) => {
        const f = (ev.target as HTMLInputElement).files?.[0];
        if (f) void this.importEar(f);
      } });
      const imported = e.local && e.fileName;
      out.push(
        h('h3', {}, '1 · Model'),
        h('p', { class: 'muted' }, 'An ear from a library, a sculpt, or a scan of the other side (STL, OBJ, PLY; mm).'),
        h('div', { class: 'row' },
          h('button', { class: imported ? '' : 'primary', onClick: () => file.click() }, imported ? 'Replace model…' : 'Open ear model…'), file,
          h('button', { id: 'flip-ear', disabled: !imported, title: 'Turn a right ear into a left ear or back', onClick: () => this.flipEar() }, 'Flip left ↔ right')),
        imported ? h('dl', { class: 'facts', id: 'ear-info' }, h('dt', {}, 'File'), h('dd', {}, e.fileName!), h('dt', {}, 'Model'), h('dd', {}, e.importNote ?? '')) : null as any,
      );
    }
    if (e.local) {
      out.push(
        h('h3', {}, e.source === 'file' ? '2 · Place' : '3 · Place'),
        h('p', { class: 'muted' }, 'Click the defect to drop the ear there, then drag the handles in the 3D view to fine-tune.'),
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Placement tool' }, tool('place', 'Drop on click'), tool('translate', 'Move'), tool('rotate', 'Rotate'), tool('scale', 'Scale')),
        numberField({ label: 'Uniform scale', unit: '%', min: 70, max: 130, step: 0.5, value: Math.round(e.scale[0] * 1000) / 10, id: 'ear-scale',
          onInput: (val) => this.setEarPlacement({ scale: [val / 100, val / 100, val / 100] }) }),
        h('p', { class: 'muted', id: 'ear-offset' }, this.earOffsetText()),
        h('div', { class: 'row' }, h('button', { onClick: () => { this.setEarPlacement({ position: e.pivot, quaternion: [0, 0, 0, 1], scale: [1, 1, 1] }); this.renderPanel(); } }, 'Reset placement')),
      );
    }
    return out.filter(Boolean);
  }

  private regrow(): void {
    const { scan, ear } = this.session;
    if (!scan || !this.earSeed) return;
    ear.selection = growSphere(scan.mesh, scan.topology, this.earSeed.tri, this.earSeed.center, ear.selectionRadius);
    this.paintScan();
    const el = document.getElementById('sel-count');
    if (el) el.textContent = `${countSelected(ear.selection).toLocaleString('en')} triangles selected`;
  }

  // ---------------------------------------------------------------- step 4: margin & base

  private drawMargin(): void {
    const { scan, margin } = this.session;
    if (!scan) return;
    const g = this.markers(margin.points.map((p) => ({ p, color: COLORS.margin })), scan.diagonal * 0.004);
    const loop = buildMarginLoop(margin.points, scan.index);
    if (loop.length) {
      const pts = [...loop, loop[0]].map((p) => new THREE.Vector3(...p));
      g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: COLORS.margin })));
    } else if (margin.points.length === 2) {
      g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(margin.points.map((p) => new THREE.Vector3(...p))), new THREE.LineBasicMaterial({ color: COLORS.margin })));
    }
    this.viewer.set('margin', g);
    this.syncScene();
  }

  private bores(): BoreParams[] {
    const { canal, result } = this.session;
    if (!canal.enabled || !canal.position) return [];
    return [{ enabled: true, position: canal.position, direction: this.canalDirection(result?.fitting.axis), diameter: canal.diameter, lengthOut: canal.lengthOut, lengthIn: canal.lengthIn }];
  }

  async build(): Promise<boolean> {
    const s = this.session;
    if (!s.scan) return false;
    const ok = await this.busy(() => {
      const result = buildOnlayProsthesis({
        scan: s.scan!.mesh, scanTopology: s.scan!.topology, scanIndex: s.scan!.index,
        shape: this.worldEar(), marginPoints: s.margin.points, base: s.base, bores: this.bores(),
      });
      s.result = result;
      s.stale = false;
      s.check.report = null;
      s.check.clearance = null;
      const geo = toBufferGeometry(result.mesh);
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertCount(result.mesh) * 3), 3));
      (geo as any).boundsTree = new MeshIndex(result.mesh).bvh;
      this.viewer.set('result', new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, side: THREE.DoubleSide })));
      if (result.warnings.length) this.toast(result.warnings.join(' '), 'error');
      return true;
    });
    this.drawCanal();
    this.renderPanel();
    this.syncScene();
    return !!ok;
  }

  private buildSummary(): HTMLElement {
    const s = this.session;
    if (!s.result) return h('p', { class: 'muted', id: 'build-status' }, 'Not built yet.');
    return h('div', { id: 'build-status', class: s.stale ? 'stale' : '' },
      s.stale ? h('p', { class: 'warn' }, 'Inputs changed since the last build. Rebuild to update.') : null,
      h('dl', { class: 'facts' },
        h('dt', {}, 'Volume'), h('dd', {}, `${fmt(s.result.volume / 1000, 2)} cm³`),
        h('dt', {}, 'Triangles'), h('dd', {}, triCount(s.result.mesh).toLocaleString('en')),
        h('dt', {}, 'Build time'), h('dd', {}, `${fmt(s.result.timingMs / 1000, 1)} s`)),
      ...s.result.warnings.map((w) => h('p', { class: 'warn' }, w)));
  }

  private renderMargin(): HTMLElement[] {
    const s = this.session, b = s.base;
    const param = (key: keyof typeof b, label: string, min: number, max: number, step: number, title: string) => {
      const f = numberField({ label, unit: 'mm', min, max, step, value: b[key], id: 'p-' + key, onInput: (val) => { b[key] = val; this.invalidate(); }, onChange: () => this.renderPanel() });
      f.title = title;
      return f;
    };
    return [
      h('p', { class: 'lead' }, 'Click points around the defect. The margin is a smooth closed curve through them.'),
      h('p', { class: 'muted', id: 'margin-count' }, `${s.margin.points.length} point${s.margin.points.length === 1 ? '' : 's'}` + (s.margin.points.length < 3 ? ' — at least 3 needed' : '')),
      h('div', { class: 'row' },
        h('button', { disabled: !s.margin.points.length, onClick: () => { s.margin.points.pop(); this.invalidate(); this.drawMargin(); this.renderPanel(); } }, 'Undo point'),
        h('button', { disabled: !s.margin.points.length, onClick: () => { s.margin.points = []; this.invalidate(); this.drawMargin(); this.renderPanel(); } }, 'Clear'),
        s.symmetry.plane ? h('button', { onClick: () => this.viewSide(-s.ear.healthySide) }, 'View defect side') : null),
      s.ear.local ? h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'show-ear', checked: this.showEarInMargin, onChange: (e: Event) => { this.showEarInMargin = (e.target as HTMLInputElement).checked; this.syncScene(); } }), 'Show ear shape while outlining') : null as any,
      h('h3', {}, 'Base plate'),
      param('gap', 'Skin gap', 0, 1.5, 0.05, 'Clearance between skin and the fitting surface (room for adhesive)'),
      param('baseThickness', 'Base thickness', 0.5, 5, 0.1, 'Thickness of the base away from the margin'),
      param('edgeThickness', 'Edge thickness', 0.1, 1, 0.05, 'Thickness right at the margin'),
      param('taperWidth', 'Taper width', 1, 15, 0.5, 'Width of the band over which the edge thins out'),
      param('overhangClearance', 'Overhang clearance', 0, 4, 0.1, 'Space kept between the skin and parts of the ear that overhang beyond the margin'),
      !s.ear.local ? h('p', { class: 'warn' }, 'No ear shape yet: only the base plate will be built.') : null as any,
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'build', disabled: s.margin.points.length < 3, onClick: () => void this.build() }, s.result ? 'Rebuild prosthesis' : 'Build prosthesis')),
      this.buildSummary(),
    ].filter(Boolean);
  }

  // ---------------------------------------------------------------- step 5: canal

  private canalDirection(axis?: Vec3): Vec3 {
    const c = this.session.canal;
    const a = axis ?? this.session.result?.fitting.axis ?? [0, 0, 1];
    const inward = vscale(a, -1);
    const [u, w] = orthoBasis(inward);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...u), (c.tiltA * Math.PI) / 180)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...w), (c.tiltB * Math.PI) / 180));
    const d = new THREE.Vector3(...inward).applyQuaternion(q);
    return normalize([d.x, d.y, d.z]);
  }

  private drawCanal(): void {
    const c = this.session.canal;
    if (!c.position || !c.enabled) { this.viewer.set('canal', null); return; }
    const d = this.canalDirection();
    const len = c.lengthOut + c.lengthIn;
    const geo = new THREE.CylinderGeometry(c.diameter / 2, c.diameter / 2, len, 40, 1, false);
    const obj = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: COLORS.canal, transparent: true, opacity: 0.45, depthWrite: false }));
    const mid = addScaled(c.position, d, (c.lengthIn - c.lengthOut) / 2);
    obj.position.set(...mid);
    obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...d));
    obj.renderOrder = 5;
    this.viewer.set('canal', obj);
    this.viewer.show('canal', this.stepId === 'canal');
  }

  private renderCanal(): HTMLElement[] {
    const s = this.session, c = s.canal;
    const field = (key: 'diameter' | 'lengthOut' | 'lengthIn' | 'tiltA' | 'tiltB', label: string, unit: string, min: number, max: number, step: number) => numberField({
      label, unit, min, max, step, value: c[key], id: 'c-' + key, onInput: (val) => { c[key] = val; this.invalidate(); this.drawCanal(); }, onChange: () => this.renderPanel(),
    });
    return [
      h('p', { class: 'lead' }, 'Click on the prosthesis where the auditory canal should open (usually in the concha).'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'canal-enabled', checked: c.enabled, disabled: !c.position, onChange: (e: Event) => { c.enabled = (e.target as HTMLInputElement).checked; this.invalidate(); this.drawCanal(); this.renderPanel(); } }), 'Add auditory canal'),
      h('p', { class: 'muted', id: 'canal-status' }, c.position ? 'Position set. Click again to move it.' : 'No position yet.'),
      field('diameter', 'Diameter', 'mm', 2, 14, 0.5),
      field('tiltA', 'Direction tilt A', '°', -45, 45, 1),
      field('tiltB', 'Direction tilt B', '°', -45, 45, 1),
      field('lengthIn', 'Depth inward', 'mm', 2, 40, 1),
      field('lengthOut', 'Extension outward', 'mm', 0, 40, 1),
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'apply-canal', disabled: !s.stale, onClick: () => void this.build() }, 'Apply to prosthesis')),
      this.buildSummary(),
    ];
  }

  // ---------------------------------------------------------------- step 6: check & export

  async runCheck(): Promise<void> {
    const s = this.session;
    if (!s.result || !s.scan) return;
    await this.busy(() => {
      const r = s.result!;
      const zone = s.base.taperWidth + 1;
      s.check.report = validateMesh(r.mesh, { minThickness: s.check.minThickness, isMarginZone: (c) => distanceToLoop(c, r.marginLoop) < zone });
      const d: number[] = [];
      const p = r.fittingSurface.positions;
      const stride = Math.max(1, Math.floor(p.length / 3 / 6000));
      for (let i = 0; i < p.length / 3; i += stride) d.push(s.scan!.index.closest([p[3 * i], p[3 * i + 1], p[3 * i + 2]])!.distance);
      d.sort((a, b) => a - b);
      s.check.clearance = { min: d[0], median: d[d.length >> 1] };
    });
    this.renderPanel();
    this.syncScene();
  }

  exportStl(): void {
    const s = this.session;
    if (!s.result) return;
    const base = (s.scan?.name ?? 'scan').replace(/\.[^.]+$/, '');
    download(exportBinaryStl(s.result.mesh), `${base}-ear-prosthesis.stl`, 'model/stl');
  }

  private renderCheck(): HTMLElement[] {
    const s = this.session, rep = s.check.report;
    const row = (ok: boolean | null, label: string, value: string, id?: string) => h('tr', { class: ok === null ? '' : ok ? 'ok' : 'bad', id },
      h('td', { class: 'mark' }, ok === null ? '' : ok ? '✓' : '✕'), h('th', { scope: 'row' }, label), h('td', {}, value));
    const out: HTMLElement[] = [];
    if (s.stale) {
      out.push(h('p', { class: 'warn' }, 'Inputs changed since the last build.'),
        h('div', { class: 'row' }, h('button', { class: 'primary', onClick: () => void this.build().then(() => this.runCheck()) }, 'Rebuild and check')));
      return out;
    }
    out.push(
      numberField({ label: 'Minimum wall thickness', unit: 'mm', min: 0.3, max: 3, step: 0.1, value: s.check.minThickness, id: 'min-thickness',
        onInput: (val) => { s.check.minThickness = val; }, onChange: () => void this.runCheck() }),
    );
    if (!rep) { out.push(h('div', { class: 'row' }, h('button', { class: 'primary', id: 'run-check', onClick: () => void this.runCheck() }, 'Run check'))); return out; }
    const th = rep.thickness;
    out.push(
      h('div', { class: 'verdict ' + (rep.ok ? 'ok' : 'bad'), id: 'verdict' }, rep.ok ? 'Ready to print' : rep.watertight ? 'Printable, but review thin areas' : 'Not printable: mesh is not closed'),
      h('table', { class: 'report', id: 'report' }, h('tbody', {},
        row(rep.watertight, 'Watertight', rep.watertight ? 'closed, single solid' : rep.issues.slice(0, 3).join('; '), 'r-watertight'),
        row(rep.boundaryEdges === 0, 'Open edges', String(rep.boundaryEdges)),
        row(rep.nonManifoldEdges === 0, 'Non-manifold edges', String(rep.nonManifoldEdges)),
        row(rep.components === 1, 'Pieces', String(rep.components)),
        row(th.minBody >= th.threshold, 'Min. wall thickness', (th.minBody >= th.threshold ? `≥ ${fmt(th.threshold, 1)} mm` : `${fmt(th.minBody, 2)} mm`) + (th.thinFaces ? ` · ${fmt(th.thinAreaFraction * 100, 2)} % of surface below ${fmt(th.threshold, 1)} mm` : ''), 'r-thickness'),
        row(null, 'Margin edge', `${fmt(s.base.edgeThickness, 2)} mm (feathered by design)`),
        s.check.clearance ? row(s.check.clearance.min >= s.base.gap - 0.05, 'Skin clearance', `min ${fmt(s.check.clearance.min, 2)} · median ${fmt(s.check.clearance.median, 2)} mm`, 'r-clearance') : null,
        row(null, 'Volume', `${fmt(rep.volumeMm3 / 1000, 2)} cm³`),
        row(null, 'Size', `${fmt(rep.size[0])} × ${fmt(rep.size[1])} × ${fmt(rep.size[2])} mm`),
        row(null, 'Triangles', rep.triangles.toLocaleString('en')),
      )),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'show-thickness', checked: this.showThickness, onChange: (e: Event) => { this.showThickness = (e.target as HTMLInputElement).checked; this.paintResult(); } }), 'Colour by wall thickness'),
      h('div', { class: 'legend' },
        h('span', {}, h('i', { style: { background: '#eb332e' } }), `below ${fmt(th.threshold, 1)} mm`),
        h('span', {}, h('i', { style: { background: '#f2c740' } }), 'near limit'),
        h('span', {}, h('i', { style: { background: '#59bf73' } }), 'ok'),
        h('span', {}, h('i', { style: { background: '#8c9eb8' } }), 'margin zone')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: this.showScanInCheck, onChange: (e: Event) => { this.showScanInCheck = (e.target as HTMLInputElement).checked; this.syncScene(); } }), 'Show scan'),
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'export-stl', disabled: !rep.watertight, onClick: () => this.exportStl() }, 'Export STL (mm)')),
      !rep.watertight ? h('p', { class: 'warn' }, 'Export is disabled until the mesh is closed. Rebuild with a simpler margin or adjust the ear placement.') : null as any,
    );
    return out.filter(Boolean);
  }

  // ---------------------------------------------------------------- viewport input

  private onClick(hit: PickHit | null): void {
    const s = this.session;
    if (!hit || !s.scan) return;
    const scanObj = this.viewer.get('scan');
    switch (this.stepId) {
      case 'symmetry': {
        if (hit.object !== scanObj || this.planeGizmo) return;
        const sym = s.symmetry;
        if (this.landmarkMode === 'midline') sym.midline.push(hit.point);
        else {
          const open = sym.pairs.find((p) => !p[1]);
          if (open) open[1] = hit.point; else sym.pairs.push([hit.point, null]);
        }
        this.invalidate();
        this.updatePlane(true);
        this.renderPanel();
        break;
      }
      case 'ear': {
        if (hit.object !== scanObj) return;
        if (this.earTool === 'place') { this.placeEarAt(hit); this.renderPanel(); return; }
        if (this.earTool !== 'pick' || s.ear.source !== 'scan') return;
        this.earSeed = { tri: hit.faceIndex, center: hit.point };
        this.regrow();
        if (s.symmetry.plane) s.ear.healthySide = Math.sign(signedDistance(hit.point, s.symmetry.plane)) || 1;
        this.renderPanel();
        break;
      }
      case 'margin': {
        if (hit.object !== scanObj) return;
        s.margin.points.push(hit.point);
        this.invalidate();
        this.drawMargin();
        this.renderPanel();
        break;
      }
      case 'canal': {
        s.canal.position = hit.point;
        s.canal.enabled = true;
        this.invalidate();
        this.drawCanal();
        this.renderPanel();
        break;
      }
    }
  }

  private onPaint(hit: PickHit): void {
    const { scan, ear } = this.session;
    if (!scan || this.stepId !== 'ear') return;
    ear.selection ??= new Uint8Array(triCount(scan.mesh));
    if (brush(ear.selection, scan.index, hit.point, ear.brushRadius, this.earTool === 'add' ? 1 : 0)) this.paintScan();
  }

  /** Symmetry plane for tests and future modules. */
  get plane(): Plane | null { return this.session.symmetry.plane; }
  /** Unit vector from the plane towards the defect side. */
  get defectDirection(): Vec3 | null {
    const p = this.plane;
    return p ? vscale(p.normal, -this.session.ear.healthySide) : null;
  }
  dot = dot;
}
