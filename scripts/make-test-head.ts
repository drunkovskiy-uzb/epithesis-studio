import { writeFileSync, mkdirSync } from 'node:fs';
import { initCSG } from '../src/core/prosthesis/csg';
import { makeTestHead } from '../src/dev/testHead';
import { exportBinaryStl } from '../src/core/io/exportStl';
import { buildTopology } from '../src/core/mesh/topology';
import { bounds, triCount } from '../src/core/mesh/TriMesh';

await initCSG();
const head = makeTestHead();
mkdirSync('public/samples', { recursive: true });
writeFileSync('public/samples/test-head.stl', Buffer.from(exportBinaryStl(head.mesh, 'Synthetic test head (mm)')));
writeFileSync('public/samples/test-head.truth.json', JSON.stringify(head.truth, null, 1));
const topo = buildTopology(head.mesh);
console.log('triangles', triCount(head.mesh), 'size', bounds(head.mesh).size.map((x) => x.toFixed(1)).join(' x '),
  'boundary edges', topo.boundaryEdges, 'non-manifold', topo.nonManifoldEdges);
