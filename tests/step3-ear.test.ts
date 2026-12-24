import { describe, expect, it } from 'vitest';
import { fixture } from './helpers';
import { mirroredEar, selectEar } from './scenario';
import { brush, countSelected } from '../src/core/selection/region';
import { buildTopology } from '../src/core/mesh/topology';
import { bounds, meshCentroid, triCount, vectorArea } from '../src/core/mesh/TriMesh';
import { dist, dot, normalize } from '../src/core/math/vec';
import { signedDistance } from '../src/core/symmetry/plane';

describe('step 3: healthy ear selection and mirroring', () => {
  it('selects a connected ear patch on the healthy side only', async () => {
    const fx = await fixture();
    const { ear, mask } = selectEar(fx);
    expect(countSelected(mask)).toBeGreaterThan(2000);
    const topo = buildTopology(ear);
    expect(topo.nonManifoldEdges).toBe(0);
    const b = bounds(ear);
    console.log('ear patch', triCount(ear), 'tris, size', b.size.map((x) => x.toFixed(1)).join(' x '));
    // every vertex is on the healthy side of the plane
    for (let i = 0; i < ear.positions.length; i += 3) {
      expect(signedDistance([ear.positions[i], ear.positions[i + 1], ear.positions[i + 2]], fx.head.truth.plane)).toBeGreaterThan(30);
    }
  });

  it('brush adds and erases triangles', async () => {
    const fx = await fixture();
    const { mask } = selectEar(fx, 20);
    const n0 = countSelected(mask);
    brush(mask, fx.index, fx.head.truth.earCenter, 30, 1);
    const n1 = countSelected(mask);
    expect(n1).toBeGreaterThan(n0);
    brush(mask, fx.index, fx.head.truth.earCenter, 10, 0);
    expect(countSelected(mask)).toBeLessThan(n1);
  });

  it('mirrors onto the defect side with outward orientation', async () => {
    const fx = await fixture();
    const ear = mirroredEar(fx);
    const c = meshCentroid(ear);
    expect(signedDistance(c, fx.head.truth.plane)).toBeLessThan(-30);
    expect(dist(c, fx.head.truth.defectCenter)).toBeLessThan(15);
    expect(dot(normalize(vectorArea(ear)), fx.head.truth.defectOutward)).toBeGreaterThan(0.9);
  });
});
