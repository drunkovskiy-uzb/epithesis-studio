import { describe, expect, it } from 'vitest';
import { fixture } from './helpers';
import { exportBinaryStl } from '../src/core/io/exportStl';
import { formatFromName, parseMesh } from '../src/core/io/importMesh';
import { bounds, triCount, vertCount } from '../src/core/mesh/TriMesh';
import { buildTopology } from '../src/core/mesh/topology';

const objOf = (m: { positions: Float32Array; indices: Uint32Array }) => {
  const lines: string[] = [];
  for (let i = 0; i < m.positions.length; i += 3) lines.push(`v ${m.positions[i]} ${m.positions[i + 1]} ${m.positions[i + 2]}`);
  for (let i = 0; i < m.indices.length; i += 3) lines.push(`f ${m.indices[i] + 1} ${m.indices[i + 1] + 1} ${m.indices[i + 2] + 1}`);
  return new TextEncoder().encode(lines.join('\n')).buffer as ArrayBuffer;
};
const plyOf = (m: { positions: Float32Array; indices: Uint32Array }) => {
  const lines = ['ply', 'format ascii 1.0', `element vertex ${m.positions.length / 3}`, 'property float x', 'property float y', 'property float z',
    `element face ${m.indices.length / 3}`, 'property list uchar int vertex_indices', 'end_header'];
  for (let i = 0; i < m.positions.length; i += 3) lines.push(`${m.positions[i]} ${m.positions[i + 1]} ${m.positions[i + 2]}`);
  for (let i = 0; i < m.indices.length; i += 3) lines.push(`3 ${m.indices[i]} ${m.indices[i + 1]} ${m.indices[i + 2]}`);
  return new TextEncoder().encode(lines.join('\n') + '\n').buffer as ArrayBuffer;
};

describe('step 1: scan import', () => {
  it('test head is a plausible open scan in mm', async () => {
    const { head, topo } = await fixture();
    const size = bounds(head.mesh).size;
    expect(Math.max(...size)).toBeGreaterThan(150);
    expect(Math.max(...size)).toBeLessThan(300);
    expect(topo.nonManifoldEdges).toBe(0);
    expect(topo.boundaryEdges).toBeGreaterThan(0); // open at the neck
  });

  it('round-trips through STL, OBJ and PLY with identical topology', async () => {
    const { head, topo } = await fixture();
    for (const [name, data] of [
      ['a.STL', exportBinaryStl(head.mesh)], ['a.obj', objOf(head.mesh)], ['a.ply', plyOf(head.mesh)],
    ] as Array<[string, ArrayBuffer]>) {
      const m = parseMesh(data, formatFromName(name));
      expect(triCount(m), name).toBe(triCount(head.mesh));
      expect(vertCount(m), name).toBe(vertCount(head.mesh));
      const t = buildTopology(m);
      expect(t.boundaryEdges, name).toBe(topo.boundaryEdges);
      expect(t.nonManifoldEdges, name).toBe(0);
      const b0 = bounds(head.mesh), b1 = bounds(m);
      for (let k = 0; k < 3; k++) expect(b1.size[k]).toBeCloseTo(b0.size[k], 2);
    }
  });

  it('rejects unknown formats', () => {
    expect(() => formatFromName('scan.3mf')).toThrow();
  });
});
