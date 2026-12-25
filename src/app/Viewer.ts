import * as THREE from 'three';
import { TrackballControls } from 'three/examples/jsm/controls/TrackballControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { acceleratedRaycast } from 'three-mesh-bvh';
import type { Vec3 } from '../core/types';

(THREE.Mesh.prototype as any).raycast = acceleratedRaycast;

export interface PickHit {
  point: Vec3;
  faceIndex: number;
  object: THREE.Object3D;
}

export type GizmoMode = 'translate' | 'rotate' | 'scale';

/** 3D viewport: scene graph by name, camera, surface picking, painting and a transform gizmo. */
export class Viewer {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly controls: TrackballControls;
  readonly gizmo: TransformControls;
  /** Meshes that respond to clicks, in priority order of the raycast. */
  pickables: THREE.Object3D[] = [];
  /** When true, left-drag on a pickable paints instead of rotating the view. */
  paintMode = false;
  onClick: ((hit: PickHit | null, ev: PointerEvent) => void) | null = null;
  onPaint: ((hit: PickHit, ev: PointerEvent) => void) | null = null;
  onPaintEnd: (() => void) | null = null;
  /** Start of a paint drag (before the first onPaint). */
  onPaintStart: ((hit: PickHit, ev: PointerEvent) => void) | null = null;
  /** Every pointer move of a paint drag, also when the pointer is off the mesh. */
  onDrag: ((ev: PointerEvent, hit: PickHit | null) => void) | null = null;
  onHover: ((hit: PickHit | null) => void) | null = null;

  private readonly objects = new Map<string, THREE.Object3D>();
  private readonly raycaster = new THREE.Raycaster();
  private down: { x: number; y: number; button: number } | null = null;
  private painting = false;
  private gizmoChange: (() => void) | null = null;

  constructor(readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.setClearColor(0x14181d);
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(32, 1, 1, 5000);
    this.camera.position.set(0, 0, 600);
    this.scene.add(this.camera);
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(-0.4, 0.6, 1);
    this.camera.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.6);
    fill.position.set(0.8, -0.3, 0.6);
    this.camera.add(fill);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x30363d, 0.9));

    this.controls = new TrackballControls(this.camera, this.renderer.domElement);
    this.controls.rotateSpeed = 3;
    this.controls.zoomSpeed = 1.4;
    this.controls.panSpeed = 0.5;
    this.controls.staticMoving = true;

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setSize(0.9);
    this.scene.add(this.gizmo.getHelper());
    this.gizmo.addEventListener('dragging-changed', (e: any) => { this.controls.enabled = !e.value; });
    this.gizmo.addEventListener('objectChange', () => this.gizmoChange?.());

    (this.raycaster as any).firstHitOnly = true;
    // capture phase on the container: runs before the camera controls see the event
    container.addEventListener('pointerdown', this.onPointerDown, true);
    container.addEventListener('pointermove', this.onPointerMove, true);
    window.addEventListener('pointerup', this.onPointerUp, true);
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    const loop = () => {
      requestAnimationFrame(loop);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    loop();
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.controls.handleResize();
  }

  /** Add, replace or (with null) remove a named scene object. Old geometry/material are disposed. */
  set(name: string, obj: THREE.Object3D | null): void {
    const old = this.objects.get(name);
    if (old === obj) return;
    if (old) {
      if (this.gizmo.object === old) this.detachGizmo();
      this.scene.remove(old);
      old.traverse((o: any) => {
        if (o.geometry && !o.geometry.userData.shared) o.geometry.dispose();
        if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m: THREE.Material) => m.dispose());
      });
      this.objects.delete(name);
    }
    if (obj) { this.objects.set(name, obj); this.scene.add(obj); }
  }

  get<T extends THREE.Object3D = THREE.Object3D>(name: string): T | undefined {
    return this.objects.get(name) as T | undefined;
  }

  show(name: string, visible: boolean): void {
    const o = this.objects.get(name);
    if (o) o.visible = visible;
  }

  attachGizmo(obj: THREE.Object3D, mode: GizmoMode, onChange: () => void): void {
    this.gizmo.attach(obj);
    this.gizmo.setMode(mode);
    this.gizmo.setSpace(mode === 'translate' ? 'world' : 'local');
    this.gizmoChange = onChange;
  }

  detachGizmo(): void {
    this.gizmo.detach();
    this.gizmoChange = null;
    this.controls.enabled = true;
  }

  /** Frame a sphere, optionally from a given direction (target -> camera). */
  frame(center: Vec3, radius: number, dir?: Vec3, up?: Vec3): void {
    const c = new THREE.Vector3(...center);
    const d = dir ? new THREE.Vector3(...dir).normalize() : this.camera.position.clone().sub(this.controls.target).normalize();
    const distance = (radius / Math.sin((this.camera.fov * Math.PI) / 360)) * 1.15;
    if (up) this.camera.up.set(...up).normalize();
    this.camera.position.copy(c).addScaledVector(d, distance);
    this.camera.near = Math.max(0.5, distance / 200);
    this.camera.far = distance * 20;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(c);
    this.camera.lookAt(c);
    this.controls.update();
  }

  /** Client (page) coordinates of a 3D point; used by automated tests. */
  project(p: Vec3): { x: number; y: number; visible: boolean } {
    this.camera.updateMatrixWorld();
    const v = new THREE.Vector3(...p).project(this.camera);
    const r = this.renderer.domElement.getBoundingClientRect();
    return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height, visible: v.z < 1 && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 };
  }

  pick(ev: { clientX: number; clientY: number }): PickHit | null {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables.filter((o) => o.visible), false);
    if (!hits.length) return null;
    const h = hits[0];
    return { point: [h.point.x, h.point.y, h.point.z], faceIndex: h.faceIndex ?? -1, object: h.object };
  }

  /** Where the pointer ray meets the camera-facing plane through `through` (for dragging in screen space). */
  pointOnViewPlane(ev: { clientX: number; clientY: number }, through: Vec3): Vec3 {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, this.camera);
    const n = this.camera.getWorldDirection(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, new THREE.Vector3(...through));
    const out = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(plane, out)) return through;
    return [out.x, out.y, out.z];
  }

  /** Every surface hit under the pointer, nearest first. */
  pickAll(ev: { clientX: number; clientY: number }): PickHit[] {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, this.camera);
    (this.raycaster as any).firstHitOnly = false;
    const hits = this.raycaster.intersectObjects(this.pickables.filter((o) => o.visible), false);
    (this.raycaster as any).firstHitOnly = true;
    return hits.map((h) => ({ point: [h.point.x, h.point.y, h.point.z] as Vec3, faceIndex: h.faceIndex ?? -1, object: h.object }));
  }

  private gizmoBusy(): boolean {
    return !!this.gizmo.object && (this.gizmo.dragging || (this.gizmo as any).axis !== null);
  }

  private onPointerDown = (ev: PointerEvent): void => {
    if (ev.target !== this.renderer.domElement) return;
    this.down = { x: ev.clientX, y: ev.clientY, button: ev.button };
    if (this.paintMode && ev.button === 0 && !this.gizmoBusy()) {
      const hit = this.pick(ev);
      if (hit) {
        this.painting = true;
        this.controls.enabled = false;
        this.onPaintStart?.(hit, ev);
        this.onPaint?.(hit, ev);
      }
    }
  };

  private onPointerMove = (ev: PointerEvent): void => {
    if (this.painting) {
      const hit = this.pick(ev);
      this.onDrag?.(ev, hit);
      if (hit) this.onPaint?.(hit, ev);
    } else if (this.onHover && !this.down) {
      this.onHover(this.pick(ev));
    }
  };

  private onPointerUp = (ev: PointerEvent): void => {
    const d = this.down;
    this.down = null;
    if (this.painting) {
      this.painting = false;
      this.controls.enabled = true;
      this.onPaintEnd?.();
      return;
    }
    if (!d || d.button !== 0 || ev.target !== this.renderer.domElement) return;
    if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 4 || this.gizmo.dragging) return;
    if (this.gizmo.object && (this.gizmo as any).axis !== null) return;
    this.onClick?.(this.pick(ev), ev);
  };
}
