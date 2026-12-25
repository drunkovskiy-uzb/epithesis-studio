import * as THREE from 'three';
import type { Plane, TriMesh, Vec3 } from '../core/types';
import { addScaled, dot, normalize, orthoBasis, scale as vscale, sub } from '../core/math/vec';
import { bounds, meshCentroid, scaleMesh, toBufferGeometry, transformMesh, triCount, vertCount, vertexNormals } from '../core/mesh/TriMesh';
import { MeshIndex } from '../core/mesh/MeshIndex';
import { buildTopology, cleanPatch, submesh } from '../core/mesh/topology';
import { formatFromName, parseMesh, UNIT_SCALE } from '../core/io/importMesh';
import { exportBinaryStl } from '../core/io/exportStl';
import { adjustPlane, fitPlaneFromLandmarks, mirrorMesh, refinePlaneICP, reflectPoint, reflectionMatrix, signedDistance } from '../core/symmetry/plane';
import { brush, countSelected, growSphere } from '../core/selection/region';
import { buildMarginLoop, distanceToLoop } from '../core/prosthesis/margin';
import { suggestMargin } from '../core/prosthesis/autoMargin';
import { buildOnlayProsthesis, type BoreParams, type SocketInput } from '../core/prosthesis/buildOnlay';
import { prepareImportedShape } from '../core/prosthesis/shapeImport';
import { analyzePart, insideSocket, placementMatrix, type RetentionPart } from '../core/retention/part';
import { alignToScan } from '../core/align/icp';
import { SculptMesh, type SculptToolId } from '../core/sculpt/brush';
import { validateMesh } from '../core/validate/validate';
import { makeTestMagnet } from '../dev/testMagnet';
import { Viewer, type GizmoMode, type PickHit } from './Viewer';
import { download, h, numberField } from './dom';
import { Library, type LibraryItem } from './library';
import { newSession, type PartId, type RetentionItem, type Session, type ShapeOriginId } from './session';

type StepId = 'symmetry' | 'shape' | 'adapt' | 'retention' | 'openings' | 'sculpt' | 'texture' | 'check';
type WizardId = 'welcome' | 'part' | 'source';
interface Step { id: StepId; title: string; hint: string; visible: () => boolean; enabled: () => boolean; done: () => boolean; render: () => HTMLElement[] }

interface PartInfo {
  label: string;
  /** Short description on the choice card. */
  blurb: string;
  /** Preview = runs on the shared fitting pipeline, not yet tried on real scans of this region. */
  preview: boolean;
  canMirror: boolean;
  opening: null | { label: string; stepTitle: string; max: number; diameter: number; lengthIn: number; lengthOut: number; where: string };
}

export const PARTS: Record<PartId, PartInfo> = {
  ear: { label: 'Ear', blurb: 'Auricular prosthesis with an auditory canal.', preview: false, canMirror: true,
    opening: { label: 'Auditory canal', stepTitle: 'Auditory canal', max: 1, diameter: 7, lengthIn: 20, lengthOut: 4, where: 'usually in the concha' } },
  nose: { label: 'Nose', blurb: 'Nasal prosthesis with nostril openings.', preview: true, canMirror: false,
    opening: { label: 'Nostril', stepTitle: 'Nostrils', max: 2, diameter: 9, lengthIn: 25, lengthOut: 15, where: 'on the underside of the nose' } },
  orbit: { label: 'Orbit', blurb: 'Orbital prosthesis.', preview: true, canMirror: true, opening: null },
};

const DEMO_PART = 'Demo magnet Ø6 × 3 (not a real product)';
const COLORS = {
  scan: new THREE.Color(0xcdb9a8), selected: new THREE.Color(0x2bb3a3), ear: 0x5b9bf0, result: 0xe7a58c,
  midline: 0xffd24a, pairA: 0xff7a59, pairB: 0x59c1ff, margin: 0xff4f7b, plane: 0x59c1ff, canal: 0xff3b30,
  part: 0xc9d2dc, partActive: 0x3fb6a8,
};
const fmt = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '–');
const MODEL_ACCEPT = '.stl,.obj,.ply';

export class App {
  session: Session = newSession();
  readonly viewer: Viewer;
  readonly library = new Library();
  /** Retention parts available in this session (library + demo). */
  readonly parts = new Map<string, RetentionPart>();
  private readonly partsRaw = new Map<string, TriMesh>();
  stepIndex = 0;
  wizard: WizardId | null = 'welcome';
  /** Free-form edit layer on top of the built prosthesis. */
  sculpt: SculptMesh | null = null;
  private readonly steps: Step[];
  private readonly stepList: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly busyEl: HTMLElement;
  private readonly toastEl: HTMLElement;
  private readonly wizardEl: HTMLElement;
  private readonly caseEl: HTMLElement;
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
  private sculptTool: SculptToolId | 'navigate' = 'grab';
  private brush = { radius: 6, strength: 0.5 };
  private grabOrigin: Vec3 | null = null;
  private lastDab: Vec3 | null = null;
  private showScanInSculpt = false;

  constructor(root: HTMLElement) {
    const viewport = h('div', { class: 'viewport' });
    this.stepList = h('ol', { class: 'steps' });
    this.panel = h('div', { class: 'panel' });
    this.hint = h('div', { class: 'hint' });
    this.busyEl = h('div', { class: 'busy', hidden: true }, h('div', { class: 'spinner' }), h('span', {}, 'Working…'));
    this.toastEl = h('div', { class: 'toast', hidden: true, role: 'status' });
    this.wizardEl = h('div', { class: 'wizard' });
    this.caseEl = h('div', { class: 'case' });
    root.append(
      h('header', { class: 'topbar' },
        h('div', { class: 'brand' }, h('img', { class: 'logo', src: './logo-mark.svg', alt: '', width: 26, height: 26 }), 'Epithesis Studio'),
        this.caseEl,
        h('div', { class: 'privacy', title: 'Scans are processed in this browser tab only. Nothing is uploaded.' }, '● Local processing — no data leaves this device'),
      ),
      h('main', { class: 'layout' },
        h('aside', { class: 'sidebar' }, this.stepList, this.panel, h('footer', { class: 'credit' }, 'Designed by Dr. Unkovskiy')),
        h('section', { class: 'stage' }, viewport, this.hint, this.toastEl,
          h('div', { class: 'viewtools' },
            h('button', { title: 'Frame everything', onClick: () => this.frameAll() }, 'Fit view'),
            h('span', { class: 'mousehelp' }, 'Drag: rotate · Right-drag: pan · Wheel: zoom'))),
        this.wizardEl, this.busyEl,
      ),
    );
    this.viewer = new Viewer(viewport);
    this.viewer.onClick = (hit, ev) => this.onClick(hit, ev);
    this.viewer.onPaintStart = (hit) => this.onPaintStart(hit);
    this.viewer.onPaint = (hit) => this.onPaint(hit);
    this.viewer.onDrag = (ev) => this.onDrag(ev);
    this.viewer.onPaintEnd = () => this.onPaintEnd();
    this.viewer.onHover = (hit) => this.onHover(hit);

    const s = () => this.session;
    const built = () => !!s().result;
    this.steps = [
      { id: 'symmetry', title: 'Symmetry plane', hint: 'Click landmarks on the scan to define the mid-sagittal plane.', visible: () => s().origin === 'mirror', enabled: () => !!s().scan, done: () => !!s().symmetry.plane, render: () => this.renderSymmetry() },
      { id: 'shape', title: 'Shape', hint: 'Place the shape on the defect.', visible: () => true, enabled: () => !!s().scan, done: () => !!s().ear.local, render: () => this.renderShape() },
      { id: 'adapt', title: 'Adapt to defect', hint: 'Outline the margin, then build: the fitting side follows the skin and the edge feathers out.', visible: () => true, enabled: () => !!s().scan, done: () => built() && !s().stale, render: () => this.renderAdapt() },
      { id: 'retention', title: 'Magnets', hint: 'Choose a part, then click on the scan where it sits (for example on an abutment).', visible: () => true, enabled: built, done: () => built() && s().retention.items.length > 0 && !s().stale, render: () => this.renderRetention() },
      { id: 'openings', title: 'Openings', hint: 'Click on the prosthesis where the opening should be.', visible: () => !!s().part && !!PARTS[s().part!].opening, enabled: built, done: () => built() && s().openings.length > 0 && !s().stale, render: () => this.renderOpenings() },
      { id: 'sculpt', title: 'Free-form', hint: 'Drag on the prosthesis to sculpt. Drag beside it to rotate the view.', visible: () => true, enabled: () => built() && !s().stale, done: () => !!this.sculpt?.edited, render: () => this.renderSculpt() },
      { id: 'texture', title: 'Texture', hint: 'Skin texture is a separate layer on top of the finished geometry.', visible: () => true, enabled: () => built() && !s().stale, done: () => false, render: () => this.renderTexture() },
      { id: 'check', title: 'Check & export', hint: 'Review the mesh check, then export the STL.', visible: () => true, enabled: built, done: () => !!s().check.report?.ok && !s().stale, render: () => this.renderCheck() },
    ];
    this.setupDrop(root);
    this.renderAll();
    void this.library.open().then(() => { this.loadLibraryParts(); this.renderAll(); });
  }

  // ---------------------------------------------------------------- shell

  private get visibleSteps(): Step[] { return this.steps.filter((st) => st.visible()); }
  private get step(): Step { const v = this.visibleSteps; return v[Math.min(this.stepIndex, v.length - 1)]; }
  private get stepId(): StepId { return this.step.id; }
  private get partInfo(): PartInfo { return PARTS[this.session.part ?? 'ear']; }

  goto(i: number): void {
    const v = this.visibleSteps;
    if (!v[i] || !v[i].enabled()) return;
    this.stepIndex = i;
    this.viewer.detachGizmo();
    this.planeGizmo = null;
    const id = this.stepId;
    if (id === 'shape') this.earTool = this.session.ear.local ? 'translate' : this.session.origin === 'mirror' ? 'pick' : 'place';
    if (id === 'retention') this.ensureDemoPart();
    if (id === 'sculpt' || id === 'texture') this.ensureSculpt();
    this.renderPanel();
    this.syncScene();
    if (id === 'check' && this.session.result && !this.session.stale && !this.session.check.report) void this.runCheck();
  }

  gotoStep(id: StepId): void {
    const i = this.visibleSteps.findIndex((st) => st.id === id);
    if (i >= 0) this.goto(i);
  }

  private renderAll(): void {
    this.renderWizard();
    this.renderPanel();
    this.syncScene();
  }

  private renderPanel(): void {
    const s = this.session;
    this.caseEl.replaceChildren(...(s.scan && this.wizard !== 'welcome' ? [
      h('span', { class: 'chip', id: 'case-part' }, s.part ? PARTS[s.part].label : 'No part chosen'),
      h('span', { class: 'case-name', title: s.scan.name }, s.scan.name),
      h('button', { class: 'ghost', id: 'new-case', onClick: () => this.newCase() }, 'New case'),
    ] : []));
    const v = this.visibleSteps;
    this.stepList.replaceChildren(...v.map((st, i) => h('li', {},
      h('button', {
        class: 'step' + (i === this.stepIndex ? ' current' : '') + (st.done() ? ' done' : ''), id: 'step-' + st.id,
        disabled: !st.enabled(), 'aria-current': i === this.stepIndex ? 'step' : undefined, onClick: () => this.goto(i),
      }, h('span', { class: 'num' }, st.done() ? '✓' : String(i + 1)), this.stepTitle(st)))));
    const step = this.step;
    const next = v[this.stepIndex + 1];
    const content: HTMLElement[] = [h('h2', {}, this.stepTitle(step)), ...step.render().filter(Boolean)];
    if (next) content.push(h('div', { class: 'nav' }, h('button', { class: 'primary', id: 'next-step', disabled: !next.enabled(), onClick: () => this.goto(this.stepIndex + 1) }, `Next: ${this.stepTitle(next)} →`)));
    this.panel.replaceChildren(...content);
    this.hint.textContent = step.hint;
  }

  private stepTitle(st: Step): string {
    if (st.id === 'shape') return `${this.partInfo.label} shape`;
    if (st.id === 'openings') return this.partInfo.opening?.stepTitle ?? st.title;
    return st.title;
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
      if (!f) return;
      if (this.wizard === 'welcome') void this.openFile(f);
      else if (this.wizard === 'source') void this.chooseFile(f, 'preop');
      else this.toast('Start a new case to load another scan.');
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

  /** Look at the prosthesis from outside (+1) or from the fitting side (-1). */
  viewDesign(side: 1 | -1): void {
    const r = this.session.result;
    if (!r) return;
    const b = bounds(this.designMesh()!);
    this.viewer.frame(b.center, Math.hypot(...b.size) * 0.6, vscale(r.fitting.axis, side));
  }

  // ---------------------------------------------------------------- wizard: case set-up

  newCase(): void {
    this.session = newSession();
    this.sculpt = null;
    for (const n of ['scan', 'landmarks', 'plane', 'mirror', 'ear', 'margin', 'result', 'openings', 'retention', 'brush']) this.viewer.set(n, null);
    this.wizard = 'welcome';
    this.stepIndex = 0;
    this.renderAll();
  }

  private fileButton(label: string, id: string, onFiles: (files: File[]) => void, opts: { primary?: boolean; multiple?: boolean; disabled?: boolean } = {}): HTMLElement {
    const input = h('input', { type: 'file', accept: MODEL_ACCEPT, id, hidden: true, multiple: !!opts.multiple, onChange: (e: Event) => {
      const el = e.target as HTMLInputElement;
      const files = Array.from(el.files ?? []);
      el.value = '';
      if (files.length) onFiles(files);
    } });
    return h('span', { class: 'filebtn' }, h('button', { class: opts.primary ? 'primary' : '', disabled: !!opts.disabled, onClick: () => input.click() }, label), input);
  }

  private renderWizard(): void {
    const w = this.wizard, s = this.session;
    this.wizardEl.hidden = !w;
    if (!w) { this.wizardEl.replaceChildren(); return; }
    const dots = (n: number) => h('div', { class: 'wsteps', 'aria-label': `Step ${n} of 3` }, ...[1, 2, 3].map((i) => h('i', { class: i === n ? 'on' : i < n ? 'past' : '' })));
    let body: HTMLElement[];
    if (w === 'welcome') {
      body = [
        h('img', { class: 'wlogo', src: './favicon.svg', alt: '', width: 84, height: 84 }),
        h('h1', {}, 'Epithesis Studio'),
        h('p', { class: 'wlead' }, 'Design a facial prosthesis on the patient’s scan.'),
        dots(1),
        h('div', { class: 'dropzone', id: 'dropzone' },
          h('h2', {}, 'Load the defect scan'),
          h('p', {}, 'Drop the scan here, or choose a file. STL, OBJ or PLY, in millimetres.'),
          h('div', { class: 'row center' },
            this.fileButton('Open scan…', 'scan-file', (f) => void this.openFile(f[0]), { primary: true }),
            h('button', { id: 'load-sample', onClick: () => void this.loadSample() }, 'Try the sample head'))),
        h('p', { class: 'wnote' }, 'Files are read in this browser only. Nothing is uploaded.'),
        h('p', { class: 'wcredit' }, 'Designed by Dr. Unkovskiy'),
      ];
    } else if (w === 'part') {
      const sc = s.scan!;
      const b = bounds(sc.mesh);
      const maxDim = Math.max(...b.size);
      const unit = h('select', { id: 'unit', 'aria-label': 'File units', onChange: (e: Event) => this.loadScan(sc.raw, sc.name, (e.target as HTMLSelectElement).value) },
        ...Object.keys(UNIT_SCALE).map((u) => h('option', { value: u, selected: u === sc.unit }, u)));
      body = [
        dots(2),
        h('h1', {}, 'What are you restoring?'),
        h('div', { class: 'cards', id: 'part-cards' }, ...(Object.keys(PARTS) as PartId[]).map((id) => h('button', { class: 'card', id: 'part-' + id, onClick: () => this.choosePart(id) },
          h('span', { class: 'card-title' }, PARTS[id].label, PARTS[id].preview ? h('span', { class: 'soon' }, 'preview') : null),
          h('span', { class: 'card-text' }, PARTS[id].blurb),
          PARTS[id].preview ? h('span', { class: 'card-note' }, 'Uses the shared fitting workflow; not yet tried on real scans of this region.') : null))),
        h('dl', { class: 'facts wfacts', id: 'scan-info' },
          h('dt', {}, 'Scan'), h('dd', {}, sc.name),
          h('dt', {}, 'Size'), h('dd', {}, `${fmt(b.size[0])} × ${fmt(b.size[1])} × ${fmt(b.size[2])} mm · ${triCount(sc.mesh).toLocaleString('en')} triangles`),
          h('dt', {}, 'File units'), h('dd', {}, unit)),
        maxDim < 15 || maxDim > 600 ? h('p', { class: 'warn', id: 'unit-warning' }, `The scan measures ${fmt(maxDim)} mm across. Check the file units.`) : null as any,
        h('div', { class: 'row center' }, h('button', { class: 'ghost', onClick: () => this.newCase() }, '← Load a different scan')),
      ];
    } else {
      const info = this.partInfo, noun = info.label.toLowerCase();
      const saved = this.library.list('shape', s.part ?? undefined);
      body = [
        dots(3),
        h('h1', {}, `Where does the ${noun} shape come from?`),
        h('div', { class: 'cards', id: 'source-cards' },
          h('div', { class: 'card static' },
            h('span', { class: 'card-title' }, 'Pre-operative scan'),
            h('span', { class: 'card-text' }, `The patient’s own ${noun} from a scan taken before surgery.`),
            this.fileButton('Open pre-op scan…', 'preop-file', (f) => void this.chooseFile(f[0], 'preop'), { primary: true })),
          h('div', { class: 'card static' },
            h('span', { class: 'card-title' }, 'Library'),
            h('span', { class: 'card-text' }, `A ${noun} model from your own library on this computer.`),
            saved.length
              ? h('ul', { class: 'list', id: 'library-list' }, ...saved.map((it) => h('li', {},
                h('button', { class: 'link', onClick: () => void this.chooseLibrary(it) }, it.name),
                h('button', { class: 'x', 'aria-label': `Remove ${it.name} from the library`, onClick: () => void this.library.remove(it.id).then(() => this.renderWizard()) }, '×'))))
              : h('span', { class: 'card-note' }, 'The library is empty. Add model files once; they stay in this browser.'),
            this.fileButton('Add files to library…', 'library-file', (f) => void this.addToLibrary(f), { multiple: true }),
            !this.library.persistent ? h('span', { class: 'card-note' }, 'Storage is not available here: the library lasts until this tab is closed.') : null),
          info.canMirror ? h('div', { class: 'card static' },
            h('span', { class: 'card-title' }, 'Mirror the healthy side'),
            h('span', { class: 'card-text' }, `Copy the patient’s other ${noun} across the symmetry plane. Needs a scan that shows both sides.`),
            h('button', { id: 'source-mirror', onClick: () => this.chooseMirror() }, 'Use the healthy side')) : null),
        h('div', { class: 'row center' },
          h('button', { class: 'ghost', onClick: () => { this.wizard = 'part'; this.renderWizard(); } }, '← Back'),
          h('button', { class: 'ghost', id: 'source-none', title: 'Build only the fitted base plate', onClick: () => { this.wizard = null; this.gotoFirst('adapt'); } }, 'Continue without a shape')),
      ];
    }
    this.wizardEl.replaceChildren(h('div', { class: 'wizard-box ' + w }, ...body.filter(Boolean)));
  }

  private gotoFirst(id: StepId): void {
    this.renderAll();
    this.gotoStep(id);
  }

  choosePart(part: PartId): void {
    this.session.part = part;
    this.wizard = 'source';
    this.renderAll();
  }

  chooseMirror(): void {
    const s = this.session;
    s.origin = 'mirror';
    s.ear.source = 'scan';
    this.wizard = null;
    this.gotoFirst('symmetry');
  }

  /** Use a model file as the shape (pre-operative scan or a one-off file). */
  async chooseFile(file: File, origin: ShapeOriginId): Promise<void> {
    const data = await file.arrayBuffer();
    await this.importShape(() => parseMesh(data, formatFromName(file.name)), file.name, origin);
  }

  async chooseLibrary(item: LibraryItem): Promise<void> {
    await this.importShape(() => this.library.mesh(item), item.name, 'library');
  }

  async addToLibrary(files: File[]): Promise<void> {
    for (const f of files) {
      const data = await f.arrayBuffer();
      await this.busy(async () => {
        const { mesh } = prepareImportedShape(parseMesh(data, formatFromName(f.name)));
        await this.library.add('shape', f.name.replace(/\.[^.]+$/, ''), mesh, this.session.part ?? undefined);
      });
    }
    this.renderWizard();
  }

  // ---------------------------------------------------------------- scene

  /** The current design: the built prosthesis with free-form edits, if any. */
  designMesh(): TriMesh | null {
    return this.sculpt ? this.sculpt.mesh : this.session.result?.mesh ?? null;
  }

  private invalidate(): void {
    const s = this.session;
    if (s.result) s.stale = true;
    s.check.report = null;
    s.check.clearance = null;
  }

  private syncScene(): void {
    const v = this.viewer, s = this.session, id = this.stepId;
    const scan = v.get<THREE.Mesh>('scan');
    const hasResult = !!s.result;
    v.show('scan', !(id === 'check' && !this.showScanInCheck) && !((id === 'sculpt' || id === 'texture') && !this.showScanInSculpt));
    v.show('landmarks', id === 'symmetry');
    v.show('plane', id === 'symmetry');
    v.show('mirror', id === 'symmetry' && this.showMirror);
    v.show('ear', id === 'shape' || (id === 'adapt' && this.showEarInMargin && (!hasResult || s.stale)));
    v.show('margin', id === 'adapt' || id === 'openings');
    v.show('result', hasResult && id !== 'symmetry' && id !== 'shape');
    v.show('openings', id === 'openings');
    v.show('retention', id === 'retention');
    v.show('brush', false);
    const see = id === 'retention'; // look through skin and prosthesis to see the parts
    if (scan) { const m = scan.material as THREE.MeshStandardMaterial; m.transparent = see; m.opacity = see ? 0.35 : 1; m.depthWrite = !see; m.needsUpdate = true; }
    const result = v.get<THREE.Mesh>('result');
    if (result) { const m = result.material as THREE.MeshStandardMaterial; m.transparent = see; m.opacity = see ? 0.5 : 1; m.depthWrite = !see; m.needsUpdate = true; }
    v.pickables = (id === 'openings' ? [result, scan] : id === 'sculpt' ? [result] : [scan]).filter(Boolean) as THREE.Object3D[];
    v.paintMode = (id === 'shape' && (this.earTool === 'add' || this.earTool === 'erase')) || (id === 'sculpt' && this.sculptTool !== 'navigate');
    this.paintScan();
    this.paintResult();
    const earObj = v.get('ear');
    if (id === 'shape' && earObj && (this.earTool === 'translate' || this.earTool === 'rotate' || this.earTool === 'scale')) {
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
    if (sel && this.stepId === 'shape' && this.session.ear.source === 'scan') {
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
    const locked = this.stepId === 'sculpt' && this.sculpt ? this.sculpt.locked : null;
    const c = new THREE.Color();
    for (let i = 0; i < arr.length / 3; i++) {
      if (map) {
        const th = rep!.thickness.perVertex[i], thr = rep!.thickness.threshold;
        if (rep!.thickness.marginVertex[i]) c.setRGB(0.55, 0.62, 0.72);
        else if (th < thr) c.setRGB(0.92, 0.2, 0.18);
        else if (th < 2 * thr) c.setRGB(0.95, 0.78, 0.25).lerp(new THREE.Color(0.35, 0.75, 0.45), (th - thr) / thr);
        else c.setRGB(0.35, 0.75, 0.45);
      } else if (locked && locked[i]) c.setRGB(0.5, 0.56, 0.64);
      else c.copy(base);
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

  /** Show `mesh` as the prosthesis. The geometry shares the mesh arrays (sculpting edits them in place). */
  private showDesign(mesh: TriMesh, normals?: Float32Array): void {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
    geo.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    geo.setAttribute('normal', new THREE.BufferAttribute(normals ?? vertexNormals(mesh), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertCount(mesh) * 3), 3));
    geo.computeBoundingSphere();
    (geo as any).boundsTree = new MeshIndex(mesh).bvh;
    this.viewer.set('result', new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, side: THREE.DoubleSide })));
  }

  // ---------------------------------------------------------------- scan

  async openFile(file: File): Promise<void> {
    await this.busy(async () => {
      const raw = parseMesh(await file.arrayBuffer(), formatFromName(file.name));
      this.loadScan(raw, file.name, 'mm');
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
    this.sculpt = null;
    const v = this.viewer;
    for (const n of ['landmarks', 'plane', 'mirror', 'ear', 'margin', 'result', 'openings', 'retention', 'brush']) v.set(n, null);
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
    this.wizard = 'part';
    this.stepIndex = 0;
    this.renderAll();
  }

  // ---------------------------------------------------------------- symmetry plane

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

  // ---------------------------------------------------------------- shape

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
    if (countSelected(ear.selection) < 50) throw new Error('Select the healthy side first.');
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

  /** Use a separate model as the shape (pre-operative scan, library model). */
  async importShape(load: () => TriMesh, name: string, origin: ShapeOriginId): Promise<void> {
    let raw: TriMesh | undefined;
    await this.busy(() => {
      raw = load();
      if (triCount(raw) > 400_000) this.toast(`Dense model (${(triCount(raw) / 1e6).toFixed(1)} M triangles): simplifying, this can take up to a minute…`);
    });
    if (!raw) return;
    const ok = await this.busy(() => {
      const { scan, ear } = this.session;
      if (!scan) return false;
      const { mesh, report } = prepareImportedShape(raw!);
      const pivot = meshCentroid(mesh);
      const local = { positions: mesh.positions.slice(), indices: mesh.indices };
      for (let i = 0; i < local.positions.length; i += 3) { local.positions[i] -= pivot[0]; local.positions[i + 1] -= pivot[1]; local.positions[i + 2] -= pivot[2]; }
      this.session.origin = origin;
      ear.source = 'file';
      ear.fileName = name;
      const size = bounds(local).size;
      ear.importNote = `${triCount(mesh).toLocaleString('en')} triangles` + (report.decimatedFrom ? ` (simplified from ${report.decimatedFrom.toLocaleString('en')})` : '') +
        ` · ${fmt(size[0])} × ${fmt(size[1])} × ${fmt(size[2])} mm · ${report.closed ? 'solid model' : 'open surface'}` +
        (report.filledHoles || report.removedTriangles ? ` · repaired (${report.filledHoles} holes closed)` : '');
      ear.local = local;
      // a model that already sits on the scan (exported from the same project) keeps its place;
      // anything else starts at the middle of the scan and is dropped on the defect by the user
      const near = scan.index.closest(pivot, Math.max(...size));
      const inPlace = !!near;
      const b = bounds(scan.mesh);
      ear.pivot = inPlace ? pivot : b.center;
      ear.position = ear.pivot;
      ear.quaternion = [0, 0, 0, 1];
      ear.scale = [1, 1, 1];
      this.showEar();
      this.earTool = inPlace ? 'translate' : 'place';
      return inPlace;
    });
    if (ok === undefined) return;
    this.wizard = null;
    this.gotoFirst('shape');
    if (ok) this.toast('The model already sits on the scan: its position was kept.');
  }

  /** Mirror an imported shape left <-> right (keeps its placement). */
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

  /** Drop the shape so that it rests on a clicked point of the scan. */
  private placeEarAt(hit: PickHit): void {
    const { scan, ear } = this.session;
    if (!scan || !ear.local) return;
    const p = scan.mesh.positions, ix = scan.mesh.indices, t = hit.faceIndex;
    const A = new THREE.Vector3(p[3 * ix[3 * t]], p[3 * ix[3 * t] + 1], p[3 * ix[3 * t] + 2]);
    const B = new THREE.Vector3(p[3 * ix[3 * t + 1]], p[3 * ix[3 * t + 1] + 1], p[3 * ix[3 * t + 1] + 2]);
    const C = new THREE.Vector3(p[3 * ix[3 * t + 2]], p[3 * ix[3 * t + 2] + 1], p[3 * ix[3 * t + 2] + 2]);
    const n = B.sub(A).cross(C.sub(A)).normalize();
    // scans may be wound either way: rest the shape on the side the camera looks at
    if (n.dot(this.viewer.camera.getWorldDirection(new THREE.Vector3())) > 0) n.negate();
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

  /** Fine registration of the placed shape to the scan (trimmed ICP from the current pose). */
  async autoAlign(): Promise<void> {
    const { scan, ear } = this.session;
    const world = this.worldEar();
    if (!scan || !world || !ear.local) return;
    await this.busy(() => {
      // coarse pass over a wide band, then a fine pass on the part that actually touches the skin
      const coarse = alignToScan(world, scan.index, { keep: 0.35, maxDistance: 12, iterations: 40 });
      if (!coarse.used) throw new Error('The shape is too far from the scan to align. Drop it on the defect first.');
      const fine = alignToScan(transformMesh(world, coarse.matrix), scan.index, { keep: 0.6, maxDistance: 3, iterations: 200 });
      const res = fine.used ? { matrix: fine.matrix.multiply(coarse.matrix), rms: fine.rms, used: fine.used } : coarse;
      const cur = new THREE.Matrix4().compose(new THREE.Vector3(...ear.position), new THREE.Quaternion(...ear.quaternion), new THREE.Vector3(...ear.scale));
      const pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
      res.matrix.multiply(cur).decompose(pos, q, sc);
      this.setEarPlacement({ position: [pos.x, pos.y, pos.z], quaternion: [q.x, q.y, q.z, q.w] });
      this.toast(`Aligned to the scan: ${fmt(res.rms, 2)} mm RMS on the matching ${res.used} sample points.`);
    });
    this.renderPanel();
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
    const obj = this.viewer.get('ear');
    if (!obj) return;
    if (p.position) obj.position.set(...p.position);
    if (p.quaternion) obj.quaternion.set(...p.quaternion);
    if (p.scale) obj.scale.set(...p.scale);
    this.onEarMoved();
  }

  private renderShape(): HTMLElement[] {
    const s = this.session, e = s.ear, info = this.partInfo, noun = info.label.toLowerCase();
    const n = e.selection ? countSelected(e.selection) : 0;
    const tool = (id: typeof this.earTool, label: string, disabled = false) => h('button', {
      class: 'seg' + (this.earTool === id ? ' on' : ''), id: 'tool-' + id, disabled, 'aria-pressed': this.earTool === id,
      onClick: () => { this.earTool = id; this.renderPanel(); this.syncScene(); },
    }, label);
    const hasPlane = !!s.symmetry.plane;
    const originLabel = s.origin === 'preop' ? 'Pre-operative scan' : s.origin === 'library' ? 'Library' : s.origin === 'mirror' ? 'Mirrored healthy side' : 'None';
    const out: HTMLElement[] = [
      h('dl', { class: 'facts', id: 'shape-info' },
        h('dt', {}, 'Source'), h('dd', { id: 'shape-origin' }, originLabel),
        e.source === 'file' && e.fileName ? h('dt', {}, 'Model') : null, e.source === 'file' && e.fileName ? h('dd', {}, e.fileName) : null,
        e.source === 'file' && e.importNote ? h('dt', {}, 'Details') : null, e.source === 'file' && e.importNote ? h('dd', {}, e.importNote) : null),
      h('div', { class: 'row' }, h('button', { id: 'change-source', onClick: () => { this.wizard = 'source'; this.renderWizard(); } }, 'Change source…'),
        e.source === 'file' ? h('button', { id: 'flip-ear', disabled: !e.local, title: 'Turn a right-side model into a left-side one or back', onClick: () => this.flipEar() }, 'Flip left ↔ right') : null),
    ];
    if (s.origin === 'mirror') {
      out.push(
        !hasPlane ? h('p', { class: 'warn' }, 'Define the symmetry plane first (step 1).') : null as any,
        h('h3', {}, '1 · Select the healthy side'),
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Selection tool' }, tool('pick', `Click ${noun}`), tool('add', 'Brush +'), tool('erase', 'Brush −')),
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
    }
    if (e.local) {
      out.push(
        h('h3', {}, s.origin === 'mirror' ? '3 · Place' : 'Place on the defect'),
        h('p', { class: 'muted' }, 'Click the defect to drop the shape there, drag the handles in the 3D view to fine-tune, then let the program align it to the scan.'),
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Placement tool' }, tool('place', 'Drop on click'), tool('translate', 'Move'), tool('rotate', 'Rotate'), tool('scale', 'Scale')),
        numberField({ label: 'Uniform scale', unit: '%', min: 70, max: 130, step: 0.5, value: Math.round(e.scale[0] * 1000) / 10, id: 'ear-scale',
          onInput: (val) => this.setEarPlacement({ scale: [val / 100, val / 100, val / 100] }) }),
        h('p', { class: 'muted', id: 'ear-offset' }, this.earOffsetText()),
        h('div', { class: 'row' },
          h('button', { id: 'auto-align', title: 'Seats the shape on the skin from its current position, using the part of it that touches the scan. It does not know where the shape should sit, so place it roughly first.', onClick: () => void this.autoAlign() }, 'Align to scan'),
          h('button', { onClick: () => { this.setEarPlacement({ position: e.pivot, quaternion: [0, 0, 0, 1], scale: [1, 1, 1] }); this.renderPanel(); } }, 'Reset placement')),
      );
    } else if (s.origin !== 'mirror') {
      out.push(h('p', { class: 'muted' }, 'No shape chosen: only the fitted base plate will be built.'));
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

  // ---------------------------------------------------------------- adapt: margin, base, build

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

  /** Outline the margin automatically from where the placed shape meets the scan. */
  autoMargin(): boolean {
    const s = this.session;
    const world = this.worldEar();
    if (!s.scan || !world) return false;
    const m = suggestMargin(world, s.scan.index);
    if (!m) { this.toast('The shape does not touch the scan closely enough to outline a margin. Place it on the defect or click the margin points yourself.', 'error'); return false; }
    s.margin.points = m.points;
    this.invalidate();
    this.drawMargin();
    this.renderPanel();
    return true;
  }

  private openingDirection(o: { tiltA: number; tiltB: number }, outward = false): Vec3 {
    const a = this.session.result?.fitting.axis ?? [0, 0, 1];
    const base = outward ? a : vscale(a, -1);
    const [u, w] = orthoBasis(base);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...u), (o.tiltA * Math.PI) / 180)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...w), (o.tiltB * Math.PI) / 180));
    const d = new THREE.Vector3(...base).applyQuaternion(q);
    return normalize([d.x, d.y, d.z]);
  }

  private bores(): BoreParams[] {
    return this.session.openings.map((o) => ({ enabled: true, position: o.position, direction: this.openingDirection(o), diameter: o.diameter, lengthOut: o.lengthOut, lengthIn: o.lengthIn }));
  }

  private retentionPose(it: RetentionItem): { position: Vec3; axis: Vec3 } {
    const axis = this.openingDirection(it, true);
    return { position: addScaled(it.anchor, axis, it.depth), axis };
  }

  private sockets(): SocketInput[] {
    const r = this.session.retention, out: SocketInput[] = [];
    for (const it of r.items) {
      const part = this.parts.get(it.partId);
      if (part) out.push({ part, ...this.retentionPose(it), params: r.socket });
    }
    return out;
  }

  async build(): Promise<boolean> {
    const s = this.session;
    if (!s.scan) return false;
    const ok = await this.busy(() => {
      // openings and sockets are defined relative to the insertion axis, which the first pass provides
      const needsAxis = !s.result && (s.openings.length > 0 || s.retention.items.length > 0);
      const run = () => buildOnlayProsthesis({
        scan: s.scan!.mesh, scanTopology: s.scan!.topology, scanIndex: s.scan!.index,
        shape: this.worldEar(), marginPoints: s.margin.points, base: s.base, bores: this.bores(), sockets: this.sockets(), seamBlend: s.seamBlend,
      });
      if (needsAxis) s.result = run();
      const result = run();
      s.result = result;
      s.stale = false;
      s.check.report = null;
      s.check.clearance = null;
      this.sculpt = null;
      this.showDesign(result.mesh);
      if (result.warnings.length) this.toast(result.warnings.join(' '), 'error');
      return true;
    });
    this.drawOpenings();
    this.drawRetention();
    this.renderPanel();
    this.syncScene();
    return !!ok;
  }

  private sculptWarning(): HTMLElement | null {
    return this.sculpt?.edited ? h('p', { class: 'warn', id: 'sculpt-warning' }, 'Rebuilding starts again from the automatic result: free-form edits will be lost.') : null;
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

  private renderAdapt(): HTMLElement[] {
    const s = this.session, b = s.base;
    const param = (key: keyof typeof b, label: string, min: number, max: number, step: number, title: string) => {
      const f = numberField({ label, unit: 'mm', min, max, step, value: b[key], id: 'p-' + key, onInput: (val) => { b[key] = val; this.invalidate(); }, onChange: () => this.renderPanel() });
      f.title = title;
      return f;
    };
    const blend = numberField({ label: 'Seam blend', unit: 'mm', min: 0, max: 6, step: 0.5, value: s.seamBlend, id: 'p-seamBlend', onInput: (val) => { s.seamBlend = val; this.invalidate(); }, onChange: () => this.renderPanel() });
    blend.title = 'Width of the smoothed band where the shape runs into the base plate. 0 leaves a sharp seam.';
    return [
      h('p', { class: 'lead' }, 'Outline the margin of the prosthesis on the skin. The program then fits the underside to the scan, feathers the edge and blends the shape into the base.'),
      h('h3', {}, 'Margin'),
      h('div', { class: 'row' },
        h('button', { id: 'auto-margin', class: s.margin.points.length ? '' : 'primary', disabled: !s.ear.local, title: 'Outline where the placed shape meets the skin', onClick: () => this.autoMargin() }, 'Outline automatically'),
        h('button', { disabled: !s.margin.points.length, onClick: () => { s.margin.points.pop(); this.invalidate(); this.drawMargin(); this.renderPanel(); } }, 'Undo point'),
        h('button', { disabled: !s.margin.points.length, onClick: () => { s.margin.points = []; this.invalidate(); this.drawMargin(); this.renderPanel(); } }, 'Clear')),
      h('p', { class: 'muted', id: 'margin-count' }, `${s.margin.points.length} point${s.margin.points.length === 1 ? '' : 's'}` + (s.margin.points.length < 3 ? ' — click around the defect on the scan (at least 3)' : ' · click on the scan to add more')),
      s.ear.local ? h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'show-ear', checked: this.showEarInMargin, onChange: (e: Event) => { this.showEarInMargin = (e.target as HTMLInputElement).checked; this.syncScene(); } }), 'Show the shape while outlining') : null as any,
      h('h3', {}, 'Fit and edge'),
      param('gap', 'Skin gap', 0, 1.5, 0.05, 'Clearance between skin and the fitting surface (room for adhesive)'),
      param('baseThickness', 'Base thickness', 0.5, 6, 0.1, 'Thickness of the base away from the margin'),
      param('edgeThickness', 'Edge thickness', 0.1, 1, 0.05, 'Thickness right at the margin'),
      param('taperWidth', 'Edge taper width', 1, 15, 0.5, 'Width of the band over which the edge thins out'),
      param('overhangClearance', 'Overhang clearance', 0, 4, 0.1, 'Space kept between the skin and parts of the shape that overhang beyond the margin'),
      blend,
      !s.ear.local ? h('p', { class: 'warn' }, 'No shape: only the base plate will be built.') : null as any,
      this.sculptWarning() as any,
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'build', disabled: s.margin.points.length < 3, onClick: () => void this.build() }, s.result ? 'Rebuild prosthesis' : 'Adapt and build')),
      this.buildSummary(),
    ].filter(Boolean);
  }

  // ---------------------------------------------------------------- retention: magnets and other parts

  private loadLibraryParts(): void {
    for (const it of this.library.list('retention')) {
      try { this.registerPart(it.name, this.library.mesh(it)); } catch (e) { console.warn('Skipping library part', it.name, e); }
    }
  }

  private registerPart(name: string, raw: TriMesh, opening?: 'low' | 'high'): RetentionPart {
    const part = analyzePart(raw, name, opening);
    this.partsRaw.set(name, raw);
    this.parts.set(name, part);
    return part;
  }

  /** A generic part so that the workflow can be tried without catalogue files. */
  private ensureDemoPart(): void {
    if (this.parts.has(DEMO_PART)) return;
    try { this.registerPart(DEMO_PART, makeTestMagnet()); } catch { /* geometry kernel not ready yet */ }
    if (!this.session.retention.partId) this.session.retention.partId = [...this.parts.keys()].find((k) => k !== DEMO_PART) ?? DEMO_PART;
  }

  /** Add manufacturer part files (STL/OBJ/PLY, mm) to the local library. */
  async addParts(files: File[]): Promise<void> {
    let last: string | null = null;
    for (const f of files) {
      const data = await f.arrayBuffer();
      await this.busy(async () => {
        const raw = parseMesh(data, formatFromName(f.name));
        const name = f.name.replace(/\.[^.]+$/, '');
        this.registerPart(name, raw);
        await this.library.add('retention', name, raw);
        last = name;
      });
    }
    if (last) this.session.retention.partId = last;
    this.renderPanel();
  }

  /** Swap which end of a part faces the skin. */
  flipPart(name: string): void {
    const raw = this.partsRaw.get(name), part = this.parts.get(name);
    if (!raw || !part) return;
    this.registerPart(name, raw, part.opening === 'low' ? 'high' : 'low');
    if (this.session.retention.items.some((i) => i.partId === name)) this.invalidate();
    this.drawRetention();
    this.renderPanel();
  }

  private drawRetention(): void {
    const r = this.session.retention;
    if (!r.items.length || !this.session.result) { this.viewer.set('retention', null); return; }
    const g = new THREE.Group();
    r.items.forEach((it, i) => {
      const part = this.parts.get(it.partId);
      if (!part) return;
      const m = new THREE.Mesh(toBufferGeometry(part.mesh), new THREE.MeshStandardMaterial({ color: i === r.active ? COLORS.partActive : COLORS.part, metalness: 0.5, roughness: 0.35 }));
      m.matrixAutoUpdate = false;
      m.matrix.copy(placementMatrix(this.retentionPose(it)));
      m.renderOrder = 3;
      g.add(m);
    });
    this.viewer.set('retention', g);
    this.viewer.show('retention', this.stepId === 'retention');
  }

  private renderRetention(): HTMLElement[] {
    const s = this.session, r = s.retention;
    const names = [...this.parts.keys()];
    const part = r.partId ? this.parts.get(r.partId) : undefined;
    const active = r.items[r.active];
    const field = (key: 'depth' | 'tiltA' | 'tiltB', label: string, unit: string, min: number, max: number, step: number) => numberField({
      label, unit, min, max, step, value: active[key], id: 'r-' + key,
      onInput: (val) => { active[key] = val; this.invalidate(); this.drawRetention(); }, onChange: () => this.renderPanel(),
    });
    const out: HTMLElement[] = [
      h('p', { class: 'lead' }, 'Sockets for magnets or other retention parts are cut into the fitting side. Choose a part, then click on the scan where it sits.'),
      h('h3', {}, 'Part'),
      h('select', { id: 'part-select', class: 'wide', 'aria-label': 'Retention part', onChange: (e: Event) => { r.partId = (e.target as HTMLSelectElement).value; this.renderPanel(); } },
        ...names.map((nm) => h('option', { value: nm, selected: nm === r.partId }, nm))),
      part ? h('dl', { class: 'facts', id: 'part-info' },
        h('dt', {}, 'Size'), h('dd', {}, `Ø ${fmt(part.maxRadius * 2)} × ${fmt(part.height)} mm`),
        h('dt', { title: 'The end that faces the skin. The socket opens on this side.' }, 'Skin-side end'), h('dd', {}, `Ø ${fmt(part.profile.radius[0] * 2)} mm`)) : null as any,
      h('div', { class: 'row' },
        this.fileButton('Add part files…', 'part-file', (f) => void this.addParts(f), { multiple: true }),
        h('button', { id: 'flip-part', disabled: !part, title: 'Use the other end of the part as the skin side', onClick: () => r.partId && this.flipPart(r.partId) }, 'Flip part'),
        h('button', { disabled: !part || r.partId === DEMO_PART, title: 'Remove this part from the library', onClick: () => {
          const nm = r.partId!;
          this.parts.delete(nm); this.partsRaw.delete(nm);
          r.items = r.items.filter((i) => i.partId !== nm); r.active = 0; r.partId = [...this.parts.keys()][0] ?? null;
          void this.library.remove('retention:' + nm);
          this.invalidate(); this.drawRetention(); this.renderPanel();
        } }, 'Remove')),
      h('p', { class: 'muted' }, 'Part files are STL, OBJ or PLY in millimetres, standing on their axis. They are kept in this browser only.'),
      h('h3', {}, 'Placed parts'),
      r.items.length
        ? h('ul', { class: 'list', id: 'retention-list' }, ...r.items.map((it, i) => h('li', { class: i === r.active ? 'current' : '' },
          h('button', { class: 'link', 'aria-pressed': i === r.active, onClick: () => { r.active = i; this.drawRetention(); this.renderPanel(); } }, `${i + 1} · ${it.partId}`),
          h('button', { class: 'x', 'aria-label': `Remove part ${i + 1}`, onClick: () => { r.items.splice(i, 1); r.active = Math.max(0, Math.min(r.active, r.items.length - 1)); this.invalidate(); this.drawRetention(); this.renderPanel(); } }, '×'))))
        : h('p', { class: 'muted', id: 'retention-empty' }, 'None yet. Click on the scan to place the chosen part.'),
      h('div', { class: 'row' }, h('button', { onClick: () => this.viewDesign(-1) }, 'View fitting side'), h('button', { onClick: () => this.viewDesign(1) }, 'View outside')),
    ];
    if (active) {
      out.push(
        h('h3', {}, `Part ${r.active + 1}`),
        field('depth', 'Depth', 'mm', -10, 10, 0.1),
        field('tiltA', 'Tilt A', '°', -30, 30, 1),
        field('tiltB', 'Tilt B', '°', -30, 30, 1),
        h('p', { class: 'muted' }, 'Depth moves the part along its axis: positive is deeper into the prosthesis.'),
      );
    }
    const mode = h('select', { id: 'socket-mode', 'aria-label': 'Socket shape', onChange: (e: Event) => { r.socket.mode = (e.target as HTMLSelectElement).value as 'insertable' | 'exact'; this.invalidate(); this.renderPanel(); } },
      h('option', { value: 'insertable', selected: r.socket.mode === 'insertable' }, 'Insertable pocket'),
      h('option', { value: 'exact', selected: r.socket.mode === 'exact' }, 'Exact outline'));
    out.push(
      h('h3', {}, 'Socket'),
      numberField({ label: 'Fit clearance', unit: 'mm', min: 0, max: 0.6, step: 0.05, value: r.socket.clearance, id: 'socket-clearance', onInput: (val) => { r.socket.clearance = val; this.invalidate(); }, onChange: () => this.renderPanel() }),
      h('label', { class: 'inline' }, h('span', { class: 'field-label' }, 'Shape'), mode),
      h('p', { class: 'muted' }, r.socket.mode === 'insertable' ? 'The pocket never narrows towards the opening, so the part can be pushed in from the fitting side.' : 'The pocket follows the part exactly, including undercuts (for parts that are cast in).'),
      this.sculptWarning() as any,
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'apply-retention', disabled: !s.stale, onClick: () => void this.build() }, 'Cut sockets')),
      this.buildSummary(),
    );
    return out.filter(Boolean);
  }

  // ---------------------------------------------------------------- openings: auditory canal, nostrils

  private drawOpenings(): void {
    const s = this.session;
    if (!s.openings.length) { this.viewer.set('openings', null); return; }
    const g = new THREE.Group();
    s.openings.forEach((c, i) => {
      const d = this.openingDirection(c);
      const geo = new THREE.CylinderGeometry(c.diameter / 2, c.diameter / 2, c.lengthOut + c.lengthIn, 40, 1, false);
      const obj = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: COLORS.canal, transparent: true, opacity: i === s.activeOpening ? 0.5 : 0.25, depthWrite: false }));
      obj.position.set(...addScaled(c.position, d, (c.lengthIn - c.lengthOut) / 2));
      obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...d));
      obj.renderOrder = 5;
      g.add(obj);
    });
    this.viewer.set('openings', g);
    this.viewer.show('openings', this.stepId === 'openings');
  }

  private renderOpenings(): HTMLElement[] {
    const s = this.session, info = this.partInfo.opening!;
    const c = s.openings[s.activeOpening];
    const field = (key: 'diameter' | 'lengthOut' | 'lengthIn' | 'tiltA' | 'tiltB', label: string, unit: string, min: number, max: number, step: number) => numberField({
      label, unit, min, max, step, value: c[key], id: 'c-' + key, onInput: (val) => { c[key] = val; this.invalidate(); this.drawOpenings(); }, onChange: () => this.renderPanel(),
    });
    const full = s.openings.length >= info.max;
    const out: HTMLElement[] = [
      h('p', { class: 'lead' }, `Click on the prosthesis where the ${info.label.toLowerCase()} should open (${info.where}).`),
      h('p', { class: 'muted', id: 'canal-status' }, !s.openings.length ? 'None yet.' : full ? `Click again to move ${info.max > 1 ? 'the selected one' : 'it'}.` : 'Click again to add another.'),
    ];
    if (s.openings.length) {
      out.push(h('ul', { class: 'list', id: 'opening-list' }, ...s.openings.map((_, i) => h('li', { class: i === s.activeOpening ? 'current' : '' },
        h('button', { class: 'link', 'aria-pressed': i === s.activeOpening, onClick: () => { s.activeOpening = i; this.drawOpenings(); this.renderPanel(); } }, `${info.label}${info.max > 1 ? ' ' + (i + 1) : ''}`),
        h('button', { class: 'x', 'aria-label': 'Remove', onClick: () => { s.openings.splice(i, 1); s.activeOpening = Math.max(0, Math.min(s.activeOpening, s.openings.length - 1)); this.invalidate(); this.drawOpenings(); this.renderPanel(); } }, '×')))));
    }
    if (c) {
      out.push(
        field('diameter', 'Diameter', 'mm', 2, 16, 0.5),
        field('tiltA', 'Direction tilt A', '°', -60, 60, 1),
        field('tiltB', 'Direction tilt B', '°', -60, 60, 1),
        field('lengthIn', 'Depth inward', 'mm', 2, 40, 1),
        field('lengthOut', 'Extension outward', 'mm', 0, 40, 1),
      );
    }
    out.push(
      this.sculptWarning() as any,
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'apply-canal', disabled: !s.stale, onClick: () => void this.build() }, 'Cut openings')),
      this.buildSummary(),
    );
    return out.filter(Boolean);
  }

  // ---------------------------------------------------------------- free-form editing (geometry layer)

  /** Start the free-form layer on the current build. Fitting surface and sockets are protected. */
  private ensureSculpt(): void {
    const s = this.session;
    if (this.sculpt || !s.result || s.stale) return;
    const mesh = s.result.mesh, nV = vertCount(mesh);
    const locked = new Uint8Array(nV);
    const fit = new MeshIndex(s.result.fittingSurface);
    const sockets = this.sockets();
    for (let v = 0; v < nV; v++) {
      const p: Vec3 = [mesh.positions[3 * v], mesh.positions[3 * v + 1], mesh.positions[3 * v + 2]];
      if (fit.closest(p, 0.05)) { locked[v] = 1; continue; }
      for (const sk of sockets) if (insideSocket(sk.part, sk, sk.params, p, 0.15)) { locked[v] = 1; break; }
    }
    this.sculpt = new SculptMesh(mesh, locked);
    this.showDesign(this.sculpt.mesh, this.sculpt.vertexNormals);
  }

  private refreshDesign(refit: boolean): void {
    const obj = this.viewer.get<THREE.Mesh>('result');
    if (!obj) return;
    obj.geometry.getAttribute('position').needsUpdate = true;
    obj.geometry.getAttribute('normal').needsUpdate = true;
    if (refit) { (obj.geometry as any).boundsTree?.refit(); obj.geometry.computeBoundingSphere(); }
  }

  private sculptChanged(): void {
    this.session.check.report = null;
    this.refreshDesign(true);
    this.renderPanel();
  }

  private renderSculpt(): HTMLElement[] {
    const sc = this.sculpt;
    const tool = (id: typeof this.sculptTool, label: string, title: string) => h('button', {
      class: 'seg' + (this.sculptTool === id ? ' on' : ''), id: 'sculpt-' + id, title, 'aria-pressed': this.sculptTool === id,
      onClick: () => { this.sculptTool = id; this.renderPanel(); this.syncScene(); },
    }, label);
    return [
      h('p', { class: 'lead' }, 'Refine the design by hand. This changes the geometry only; texture is added afterwards as its own layer.'),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Sculpt tool' },
        tool('grab', 'Move', 'Grab a region and drag it, e.g. shift the tip sideways'),
        tool('add', 'Add wax', 'Build material up'),
        tool('remove', 'Remove', 'Carve material away'),
        tool('smooth', 'Smooth', 'Even out the surface')),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'View' }, tool('navigate', 'Rotate view only', 'Dragging never edits')),
      numberField({ label: 'Brush size', unit: 'mm', min: 1, max: 30, step: 0.5, value: this.brush.radius, id: 'brush-radius', onInput: (v) => { this.brush.radius = v; } }),
      numberField({ label: 'Strength', unit: '%', min: 5, max: 100, step: 5, value: Math.round(this.brush.strength * 100), id: 'brush-strength', onInput: (v) => { this.brush.strength = v / 100; } }),
      h('div', { class: 'row' },
        h('button', { id: 'sculpt-undo', disabled: !sc?.canUndo, onClick: () => { if (this.sculpt?.undo()) this.sculptChanged(); } }, 'Undo'),
        h('button', { id: 'sculpt-redo', disabled: !sc?.canRedo, onClick: () => { if (this.sculpt?.redo()) this.sculptChanged(); } }, 'Redo'),
        h('button', { id: 'sculpt-reset', disabled: !sc?.edited, onClick: () => { this.sculpt = null; this.ensureSculpt(); this.session.check.report = null; this.renderPanel(); this.syncScene(); } }, 'Reset to automatic result')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'sculpt-scan', checked: this.showScanInSculpt, onChange: (e: Event) => { this.showScanInSculpt = (e.target as HTMLInputElement).checked; this.syncScene(); } }), 'Show scan'),
      h('div', { class: 'row' }, h('button', { onClick: () => this.viewDesign(1) }, 'View outside'), h('button', { onClick: () => this.viewDesign(-1) }, 'View fitting side')),
      h('p', { class: 'muted' }, 'Grey areas are protected: the fitting surface and the sockets keep their shape. Drag beside the prosthesis to rotate the view. To turn or resize the whole shape, go back to the Shape step.'),
    ];
  }

  // ---------------------------------------------------------------- texture (surface layer)

  private renderTexture(): HTMLElement[] {
    return [
      h('p', { class: 'lead' }, 'Skin texture is the last layer: it is applied on top of the finished geometry and can be changed without redoing the shape.'),
      h('p', { class: 'warn', id: 'texture-status' }, 'Not available yet. This layer needs skin texture samples, which have not been provided.'),
      h('p', { class: 'muted' }, 'Planned: load texture samples, choose one, set age (pore size and wrinkle depth), preview on the prosthesis, and apply to the outer surface only. The fitting side and sockets stay smooth.'),
    ];
  }

  // ---------------------------------------------------------------- check & export

  async runCheck(): Promise<void> {
    const s = this.session;
    const mesh = this.designMesh();
    if (!s.result || !s.scan || !mesh) return;
    await this.busy(() => {
      const r = s.result!;
      const zone = s.base.taperWidth + 1;
      s.check.report = validateMesh(mesh, { minThickness: s.check.minThickness, isMarginZone: (c) => distanceToLoop(c, r.marginLoop) < zone });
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
    const s = this.session, mesh = this.designMesh();
    if (!mesh) return;
    const base = (s.scan?.name ?? 'scan').replace(/\.[^.]+$/, '');
    download(exportBinaryStl(mesh), `${base}-${s.part ?? 'ear'}-prosthesis.stl`, 'model/stl');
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
    if (this.sculpt?.edited) out.push(h('p', { class: 'muted', id: 'check-sculpted' }, 'Checking the design including free-form edits.'));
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
      !rep.watertight ? h('p', { class: 'warn' }, 'Export is disabled until the mesh is closed. Rebuild with a simpler margin or adjust the shape placement.') : null as any,
    );
    return out.filter(Boolean);
  }


  // ---------------------------------------------------------------- viewport input

  private onClick(hit: PickHit | null, ev?: PointerEvent): void {
    const s = this.session;
    if (!hit || !s.scan || this.wizard) return;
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
      case 'shape': {
        if (hit.object !== scanObj) return;
        if (this.earTool === 'place') { this.placeEarAt(hit); this.renderPanel(); return; }
        if (this.earTool !== 'pick' || s.ear.source !== 'scan') return;
        this.earSeed = { tri: hit.faceIndex, center: hit.point };
        this.regrow();
        if (s.symmetry.plane) s.ear.healthySide = Math.sign(signedDistance(hit.point, s.symmetry.plane)) || 1;
        this.renderPanel();
        break;
      }
      case 'adapt': {
        if (hit.object !== scanObj) return;
        s.margin.points.push(hit.point);
        this.invalidate();
        this.drawMargin();
        this.renderPanel();
        break;
      }
      case 'retention': {
        const r = s.retention;
        if (!r.partId || !this.parts.has(r.partId)) { this.toast('Choose a part first.'); return; }
        // a whole-head scan is hit several times along the view ray: take the hit under the prosthesis
        let anchor = hit.point;
        if (ev && s.result) {
          const fit = new MeshIndex(s.result.fittingSurface);
          let best = Infinity;
          for (const q of this.viewer.pickAll(ev)) { const d = fit.closest(q.point)?.distance ?? Infinity; if (d < best) { best = d; anchor = q.point; } }
        }
        // the part's skin-side end sits one skin gap above the clicked point
        r.items.push({ partId: r.partId, anchor, tiltA: 0, tiltB: 0, depth: s.base.gap });
        r.active = r.items.length - 1;
        this.invalidate();
        this.drawRetention();
        this.renderPanel();
        break;
      }
      case 'openings': {
        const info = this.partInfo.opening;
        if (!info) return;
        if (s.openings.length < info.max) {
          s.openings.push({ position: hit.point, tiltA: 0, tiltB: 0, diameter: info.diameter, lengthOut: info.lengthOut, lengthIn: info.lengthIn });
          s.activeOpening = s.openings.length - 1;
        } else s.openings[s.activeOpening].position = hit.point;
        this.invalidate();
        this.drawOpenings();
        this.renderPanel();
        break;
      }
    }
  }

  private onPaintStart(hit: PickHit): void {
    if (this.stepId !== 'sculpt' || !this.sculpt) return;
    this.sculpt.beginStroke();
    this.lastDab = null;
    this.grabOrigin = null;
    if (this.sculptTool === 'grab') {
      this.sculpt.grabStart(hit.point, hit.faceIndex, this.brush);
      this.grabOrigin = hit.point;
    }
  }

  private onPaint(hit: PickHit): void {
    const { scan, ear } = this.session;
    if (this.stepId === 'shape') {
      if (!scan) return;
      ear.selection ??= new Uint8Array(triCount(scan.mesh));
      if (brush(ear.selection, scan.index, hit.point, ear.brushRadius, this.earTool === 'add' ? 1 : 0)) this.paintScan();
      return;
    }
    const sc = this.sculpt, tool = this.sculptTool;
    if (this.stepId !== 'sculpt' || !sc || tool === 'grab' || tool === 'navigate') return;
    // space the dabs so that the effect depends on the path, not on the pointer event rate
    if (this.lastDab && Math.hypot(hit.point[0] - this.lastDab[0], hit.point[1] - this.lastDab[1], hit.point[2] - this.lastDab[2]) < this.brush.radius * 0.2) return;
    this.lastDab = hit.point;
    if (tool === 'smooth') sc.smooth(hit.point, hit.faceIndex, this.brush);
    else sc.inflate(hit.point, hit.faceIndex, this.brush, tool === 'add' ? 1 : -1);
    this.refreshDesign(true);
  }

  private onDrag(ev: PointerEvent): void {
    if (this.stepId !== 'sculpt' || !this.sculpt || this.sculptTool !== 'grab' || !this.grabOrigin) return;
    const p = this.viewer.pointOnViewPlane(ev, this.grabOrigin);
    this.sculpt.grabMove(sub(p, this.grabOrigin));
    this.refreshDesign(false);
  }

  private onPaintEnd(): void {
    if (this.stepId === 'sculpt' && this.sculpt) { this.grabOrigin = null; this.sculptChanged(); return; }
    this.renderPanel();
  }

  private onHover(hit: PickHit | null): void {
    const v = this.viewer;
    if (this.stepId !== 'sculpt' || this.sculptTool === 'navigate' || !hit) { v.show('brush', false); return; }
    let ring = v.get<THREE.Mesh>('brush');
    if (!ring) {
      ring = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.16, depthWrite: false }));
      ring.renderOrder = 6;
      v.set('brush', ring);
    }
    ring.visible = true;
    ring.position.set(...hit.point);
    ring.scale.setScalar(this.brush.radius);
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
