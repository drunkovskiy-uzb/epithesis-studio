import { initCSG } from '../src/core/prosthesis/csg';
import { makeTestHead, type TestHead } from '../src/dev/testHead';
import { MeshIndex } from '../src/core/mesh/MeshIndex';
import { buildTopology, type Topology } from '../src/core/mesh/topology';

export interface Fixture { head: TestHead; index: MeshIndex; topo: Topology }
let cached: Promise<Fixture> | null = null;

export function fixture(): Promise<Fixture> {
  cached ??= (async () => {
    await initCSG();
    const head = makeTestHead();
    return { head, index: new MeshIndex(head.mesh), topo: buildTopology(head.mesh) };
  })();
  return cached;
}
