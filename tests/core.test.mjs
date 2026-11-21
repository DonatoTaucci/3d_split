// Core geometry tests (run with `npm test`). Uses the procedural demo bust, no downloads.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import * as csg from '../src/core/csg.js';
import { buildDemoBust } from '../src/core/demo.js';
import { weld, MeshData } from '../src/core/meshdata.js';
import { analyzeMesh } from '../src/core/patches.js';
import { smartSelect, autoSegment, refineFaceLabels, cleanFaceMask } from '../src/core/segment.js';
import { splitByMask } from '../src/core/split.js';
import { fitPlaneToSelection, performCut } from '../src/core/cutter.js';
import { repairMesh } from '../src/core/repair.js';
import { parse3MF } from '../src/io/threemf.js';
import { to3MF } from '../src/io/exporters.js';

let mesh, an, hairSel;

function closedSingle(m) {
  const w = weld(m.pos, m.tri);
  const md = new MeshData(w.pos, w.tri);
  return { closed: md.isClosed(), comps: md.numComponents, vol: md.signedVolume() };
}

before(async () => {
  await csg.initManifold();
  const d = buildDemoBust();
  const w = weld(d.pos, d.tri);
  mesh = new MeshData(w.pos, w.tri);
  an = analyzeMesh(mesh);
  // click on the top of the head (hair)
  let top = 0;
  for (let p = 0; p < an.graph.n; p++) if (an.graph.centroid[3 * p + 2] > an.graph.centroid[3 * top + 2]) top = p;
  const r = smartSelect(an.graph, top);
  const lab = new Int32Array(an.graph.n);
  for (let p = 0; p < an.graph.n; p++) lab[p] = r.candidates[r.best].mask[p];
  const fl = refineFaceLabels(mesh, an.aff, an.graph, lab);
  hairSel = new Uint8Array(mesh.nf);
  for (let f = 0; f < mesh.nf; f++) hairSel[f] = fl[f] === 1 ? 1 : 0;
  cleanFaceMask(mesh, hairSel);
});

test('demo bust is a closed single solid', () => {
  assert.equal(mesh.isClosed(), true);
  assert.equal(mesh.numComponents, 1);
  assert.ok(mesh.signedVolume() > 0);
});

test('weld merges a triangle soup', () => {
  const soup = new Float32Array(mesh.nf * 9);
  for (let f = 0; f < mesh.nf; f++) for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) soup[9 * f + 3 * k + c] = mesh.pos[3 * mesh.tri[3 * f + k] + c];
  const w = weld(soup, null);
  assert.equal(w.pos.length / 3, mesh.nv);
  assert.equal(w.tri.length / 3, mesh.nf);
});

test('clicking the hair selects the hair cap', () => {
  let a = 0, zmin = Infinity;
  for (let f = 0; f < mesh.nf; f++) if (hairSel[f]) { a += mesh.faceArea[f]; zmin = Math.min(zmin, mesh.faceCenter[3 * f + 2]); }
  const frac = a / mesh.totalArea;
  assert.ok(frac > 0.18 && frac < 0.32, `hair area fraction ${frac}`);
  assert.ok(zmin > 60, `hair should stay above the ears, min z ${zmin}`);
});

test('automatic segmentation finds several parts', () => {
  const seg = autoSegment(an.graph, { threshold: 0.9 });
  assert.ok(seg.count >= 3 && seg.count <= 12, `segments ${seg.count}`);
});

test('membrane split gives two closed pieces whose volumes add up', () => {
  const r = splitByMask(mesh, hairSel);
  const a = closedSingle(r.A), b = closedSingle(r.B);
  assert.equal(a.closed, true);
  assert.equal(b.closed, true);
  assert.equal(a.comps, 1);
  assert.equal(b.comps, 1);
  assert.ok(Math.abs(a.vol + b.vol - mesh.signedVolume()) < 1e-3 * mesh.signedVolume());
});

for (const method of ['membrane', 'plane']) {
  for (const type of ['peg-round', 'peg-square', 'magnet', 'dovetail']) {
    if (method === 'membrane' && type === 'dovetail') continue;
    for (const maleOn of ['A', 'B']) {
      test(`${method} cut with ${type} on ${maleOn} yields closed single solids`, () => {
        const part = { mesh };
        const plane = fitPlaneToSelection(mesh, hairSel);
        const spec = { type, diameter: 6, length: 4, tolerance: 0.2, count: 2, maleOn, angle: 15 };
        const res = performCut({ part, sel: hairSel, method, plane, spec, onlySelected: true });
        part._manifold?.man.delete();
        assert.deepEqual(res.warnings, []);
        const a = closedSingle(res.A), b = closedSingle(res.B);
        assert.equal(a.closed && b.closed, true);
        assert.equal(a.comps, 1);
        assert.equal(b.comps, 1);
      });
    }
  }
}

test('repair closes holes and removes non-manifold fins', () => {
  // punch a hole and add a fin triangle on an existing edge
  const tri = Array.from(mesh.tri.slice(30));
  const e0 = mesh.tri[100], e1 = mesh.tri[101];
  const pos = Array.from(mesh.pos);
  pos.push(0, 0, 200);
  const fin = pos.length / 3 - 1;
  tri.push(e0, e1, fin);
  const w = weld(Float32Array.from(pos), Uint32Array.from(tri));
  const broken = new MeshData(w.pos, w.tri);
  assert.equal(broken.isClosed(), false);
  const { mesh: fixed } = repairMesh(broken);
  assert.equal(fixed.isClosed(), true);
});

test('3MF export round-trips through the fast parser', () => {
  const bytes = to3MF([{ name: 'a', pos: mesh.pos, tri: mesh.tri, color: '#ff8800' }]);
  const parsed = parse3MF(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].indices.length, mesh.tri.length);
  const w = weld(parsed[0].positions, parsed[0].indices);
  assert.equal(new MeshData(w.pos, w.tri).isClosed(), true);
});

// ---------------------------------------------------------------------------
// automatic connector sizing & region re-segmentation
// ---------------------------------------------------------------------------
import { availableDepths, autoConnectorSpec } from '../src/core/autoconnect.js';
import { segmentRegion } from '../src/core/region.js';
import { planConnectors, disposePlan } from '../src/core/cutter.js';

test('available depth is measured exactly through the solid', () => {
  // neck plane at z=46: the head goes up to ~95 mm, the bust bottom is at z=4
  const d = availableDepths(mesh, [0, 2, 46], [0, 0, -1], 2);
  assert.ok(d.A > 50 && d.A < 56, `towards top of the hair ${d.A}`);
  assert.ok(d.B > 40 && d.B < 43, `towards base ${d.B}`);
});

test('auto sizing picks a peg that fits the neck and the hole depth', () => {
  const sel = new Uint8Array(mesh.nf);
  for (let f = 0; f < mesh.nf; f++) if (mesh.faceCenter[3 * f + 2] > 46) sel[f] = 1;
  cleanFaceMask(mesh, sel);
  const part = { mesh };
  const spec = { type: 'peg-round', auto: true, diameter: 5, length: 6, tolerance: 0.2, count: 1, maleOn: 'A', angle: 15 };
  const plan = planConnectors({ part, sel, method: 'plane', plane: { normal: [0, 0, 1], origin: [0, 0, 46] }, spec, onlySelected: true, preview: true });
  disposePlan(plan);
  part._manifold?.man.delete();
  assert.ok(plan.spec, plan.warning || 'no spec');
  const W = 2 * plan.maxDepth;
  assert.ok(plan.spec.diameter >= 2 && plan.spec.diameter <= W / 2, `diameter ${plan.spec.diameter} in section ${W}`);
  assert.ok(plan.spec.length >= 3 && plan.spec.length <= 12);
  assert.equal(plan.placements.length, plan.spec.count);
});

test('auto sizing refuses connectors in a too thin section', () => {
  const stats = { area: 6, maxDepth: 1.2, elong: 1, deepest: [0, 0] };
  const r = autoConnectorSpec({ type: 'peg-round', tolerance: 0.2, maleOn: 'A' }, stats, { A: 20, B: 20 }, null);
  assert.ok(r.unfit);
});

test('magnets are chosen among standard sizes', () => {
  const sel = new Uint8Array(mesh.nf);
  for (let f = 0; f < mesh.nf; f++) if (mesh.faceCenter[3 * f + 2] > 46) sel[f] = 1;
  cleanFaceMask(mesh, sel);
  const part = { mesh };
  const spec = { type: 'magnet', auto: true, diameter: 6, length: 3, tolerance: 0.2, count: 1, maleOn: 'A' };
  const plan = planConnectors({ part, sel, method: 'membrane', plane: null, spec, preview: true });
  assert.ok(plan.spec, plan.warning);
  assert.ok([3, 4, 5, 6, 8, 10, 12, 15].includes(plan.spec.diameter));
});

test('re-segmenting one region splits it without touching the rest', () => {
  // region = head + hair + neck: should split into at least hair and the rest
  const region = new Uint8Array(mesh.nf);
  for (let f = 0; f < mesh.nf; f++) if (mesh.faceCenter[3 * f + 2] > 40) region[f] = 1;
  const r = segmentRegion(mesh, region, { threshold: 1.2, minFraction: 0.03 });
  assert.ok(r.count >= 2, `count ${r.count}`);
  assert.equal(r.faces.length, region.reduce((a, b) => a + b, 0));
  for (const f of r.faces) assert.equal(region[f], 1);
});

// ---------------------------------------------------------------------------
// assembly direction, parallel pegs, engraved numbers
// ---------------------------------------------------------------------------
import { planAssembly, countCrossings, untangle } from '../src/core/assembly.js';
import { textCrossSection } from '../src/core/digits.js';

test('the hair slides straight off the head with no collisions', () => {
  const plan = planAssembly(mesh, hairSel);
  assert.equal(plan.joints.length, 1);
  assert.ok(plan.joints[0].collisions < 0.005, `collisions ${plan.joints[0].collisions}`);
  assert.ok(plan.caps.every((c) => c.sliding), 'cut surface built as a sliding surface');
  // pulled up and slightly back (the hair line is higher on the forehead)
  const [x, y, z] = plan.joints[0].axis; // A -> B
  assert.ok(z < -0.8 && Math.abs(x) < 0.1, `axis ${plan.joints[0].axis}`);
  assert.equal(plan.moved.length, 0);
});

test('all pegs of a joint are parallel to its slide axis', () => {
  const part = { mesh };
  const spec = { type: 'peg-round', auto: true, diameter: 5, length: 6, tolerance: 0.2, count: 1, maleOn: 'A' };
  const plan = planConnectors({ part, sel: hairSel, method: 'membrane', spec, preview: true });
  assert.ok(plan.placements.length >= 2);
  const ax = plan.asm.joints[0].axis;
  for (const p of plan.placements) {
    const d = p.axis[0] * ax[0] + p.axis[1] * ax[1] + p.axis[2] * ax[2];
    assert.ok(d > 0.9999, `peg axis ${p.axis} vs ${ax}`);
  }
});

test('engraved numbers keep both pieces closed', () => {
  for (const method of ['membrane', 'plane']) {
    const part = { mesh };
    const res = performCut({ part, sel: hairSel, method, plane: fitPlaneToSelection(mesh, hairSel), spec: { type: 'peg-round', auto: true, diameter: 5, length: 6, tolerance: 0.2, count: 1, maleOn: 'A' }, onlySelected: true, label: 12, up: [0, 0, 1] });
    part._manifold?.man.delete();
    assert.equal(res.engraved, 1, method);
    const a = closedSingle(res.A), b = closedSingle(res.B);
    assert.equal(a.closed && b.closed, true, method);
    assert.equal(a.comps, 1);
    assert.equal(b.comps, 1);
  }
});

test('digit font produces solid outlines', () => {
  const cs = textCrossSection('0123456789', 10);
  assert.ok(cs.area() > 200);
  cs.delete();
});

test('outline untangling removes small zig-zags but not real overlaps', () => {
  const circle = Array.from({ length: 200 }, (_, i) => [Math.cos((i / 200) * Math.PI * 2) * 10, Math.sin((i / 200) * Math.PI * 2) * 10]);
  const zig = circle.map(([x, y], i) => (i % 2 ? [x * 1.04, y * 1.04] : [x, y]));
  zig[50] = [zig[52][0], zig[52][1] + 0.3]; // a tiny local fold
  assert.ok(countCrossings(zig) > 0);
  assert.ok(untangle(zig, 1.0), 'small tangle fixed');
  const eight = Array.from({ length: 200 }, (_, i) => { const t = (i / 200) * Math.PI * 2; return [Math.sin(t) * 10, Math.sin(t) * Math.cos(t) * 10]; });
  assert.equal(untangle(eight, 1.0), null, 'figure eight is a real overlap');
});
