import Module from 'manifold-3d';
import type { TriMesh } from '../types';

type Wasm = Awaited<ReturnType<typeof Module>>;
export type Solid = InstanceType<Wasm['Manifold']>;

let wasm: Wasm | null = null;
let pending: Promise<Wasm> | null = null;

/** Load the Manifold WASM kernel once. In the browser pass the bundled .wasm URL. */
export async function initCSG(wasmUrl?: string): Promise<Wasm> {
  if (wasm) return wasm;
  if (!pending) {
    pending = Module(wasmUrl ? { locateFile: () => wasmUrl } : undefined).then((w) => {
      w.setup();
      wasm = w;
      return w;
    });
  }
  return pending;
}

export function csg(): Wasm {
  if (!wasm) throw new Error('CSG kernel is not initialised (call initCSG first)');
  return wasm;
}

/** Convert a closed, edge-manifold TriMesh to a Manifold solid. */
export function toSolid(mesh: TriMesh, label = 'mesh'): Solid {
  const { Manifold, Mesh } = csg();
  const m = new Mesh({ numProp: 3, vertProperties: mesh.positions, triVerts: mesh.indices });
  m.merge();
  let solid: Solid;
  try {
    solid = new Manifold(m);
  } catch (e) {
    throw new Error(`Cannot build a solid from ${label}: ${(e as Error).message ?? e}`);
  }
  const status = String(solid.status());
  if (status !== 'NoError') {
    solid.delete();
    throw new Error(`Cannot build a solid from ${label}: ${status}`);
  }
  return solid;
}

export function fromSolid(solid: Solid): TriMesh {
  const m = solid.getMesh();
  const n = m.numProp;
  const count = m.vertProperties.length / n;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    positions[3 * i] = m.vertProperties[n * i];
    positions[3 * i + 1] = m.vertProperties[n * i + 1];
    positions[3 * i + 2] = m.vertProperties[n * i + 2];
  }
  return { positions, indices: new Uint32Array(m.triVerts) };
}
