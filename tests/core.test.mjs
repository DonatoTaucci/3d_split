// Core geometry tests (run with `npm test`). Uses the procedural demo bust, no downloads.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import * as csg from '../src/core/csg.js';
import { buildDemoBust } from '../src/core/demo.js';
import { weld, MeshData } from '../src/core/meshdata.js';
import { analyzeMesh } from '../src/core/patches.js';
import { smartSelect, autoSegment, refineFaceLabels, cleanFaceMask } from '../src/core/segment.js';
import { splitByMask } from '../src/core/split.js';
import { fitPlaneToSelection, performCut, cleanCutFor, disposeCleanCut } from '../src/core/cutter.js';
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

// --- clean natural-border cut (volume field + booleans) ------------------------------------

const peg = { type: 'peg-round', auto: true, diameter: 5, length: 6, tolerance: 0.2, count: 1, maleOn: 'A' };
const raw = (m) => { const md = new MeshData(m.pos, m.tri); return { closed: md.isClosed(), comps: md.numComponents, vol: md.signedVolume(), area: md.totalArea }; };

test('clean cut: closed pieces, nothing lost or added, one sliding joint', () => {
  const part = { mesh };
  const cut = cleanCutFor(part, hairSel, { resolution: 90 });
  try {
    const res = performCut({ part, sel: hairSel, method: 'membrane', spec: { type: 'none' }, cut });
    const a = raw(res.A), b = raw(res.B), m = mesh.signedVolume();
    assert.ok(a.closed && b.closed, 'both pieces closed');
    assert.equal(a.comps, 1);
    assert.equal(b.comps, 1);
    // the two mating faces are the same surface: volumes add up exactly
    assert.ok(Math.abs(a.vol + b.vol - m) < m * 1e-5, `volumes ${a.vol} + ${b.vol} vs ${m}`);
    // and each piece carries the whole cut surface
    const capArea = cut.caps.reduce((s, c) => s + c.area, 0);
    assert.ok(Math.abs(a.area + b.area - mesh.totalArea - 2 * capArea) < capArea * 0.02, 'cut surface on both sides');
    assert.equal(cut.joints.length, 1);
    assert.ok(cut.joints[0].sliding, 'the hair can be pushed on');
    assert.ok(cut.joints[0].axis[2] < -0.8, `pulled up: axis ${cut.joints[0].axis}`);
  } finally {
    disposeCleanCut(cut);
    part._manifold?.man.delete();
  }
});

test('clean cut: pegs parallel to the insertion axis and engraved number, pieces closed', () => {
  const part = { mesh };
  const cut = cleanCutFor(part, hairSel, { resolution: 90 });
  try {
    const plan = planConnectors({ part, sel: hairSel, method: 'membrane', spec: peg, preview: true, cut });
    assert.ok(plan.placements.length >= 1, plan.warning || 'no pegs');
    const ax = cut.joints[0].axis;
    for (const p of plan.placements) assert.ok(p.axis[0] * ax[0] + p.axis[1] * ax[1] + p.axis[2] * ax[2] > 0.9999);
    const res = performCut({ part, sel: hairSel, method: 'membrane', spec: peg, cut, label: 7, up: [0, 0, 1] });
    assert.equal(res.engraved, 1);
    assert.equal(res.glued, 0);
    const a = raw(res.A), b = raw(res.B);
    assert.ok(a.closed && b.closed);
    assert.equal(a.comps, 1);
    assert.equal(b.comps, 1);
    // the cached pieces are still usable (the preview's cut is reused by the final one)
    assert.ok(cut.A.numTri() > 0 && cut.B.numTri() > 0);
  } finally {
    disposeCleanCut(cut);
    part._manifold?.man.delete();
  }
});

test('clean cut can keep the selected border exactly', () => {
  const part = { mesh };
  const cut = cleanCutFor(part, hairSel, { resolution: 90, fixBorder: false });
  try {
    let n = 0;
    for (let f = 0; f < mesh.nf; f++) if (hairSel[f]) n++;
    assert.ok(cut.moved.length < n * 0.01, `moved ${cut.moved.length} of ${n}`);
  } finally {
    disposeCleanCut(cut);
    part._manifold?.man.delete();
  }
});

test('clean cut of the end of a bar: the grid starts inside the model, the cut is still right', () => {
  // the sampling grid only covers the selection, so its rows begin inside the rest of the bar
  const w = csg.getW();
  const cube = w.Manifold.cube([100, 12, 12], true);
  const fine = cube.refine(40);
  const m = csg.fromManifold(fine);
  cube.delete(); fine.delete();
  const ww = weld(m.pos, m.tri);
  const bar = new MeshData(ww.pos, ww.tri);
  const sel = new Uint8Array(bar.nf);
  for (let f = 0; f < bar.nf; f++) sel[f] = bar.faceCenter[3 * f] > 30 ? 1 : 0;
  const part = { mesh: bar };
  const cut = cleanCutFor(part, sel, { resolution: 90 });
  try {
    const res = performCut({ part, sel, method: 'membrane', spec: { type: 'none' }, cut });
    const a = raw(res.A), b = raw(res.B);
    assert.ok(a.closed && b.closed, 'both pieces closed');
    assert.equal(a.comps, 1);
    assert.equal(b.comps, 1);
    assert.ok(Math.abs(a.vol - 20 * 144) < 20 * 144 * 0.06, `end piece volume ${a.vol}`);
    assert.equal(cut.joints.length, 1);
    assert.ok(cut.joints[0].sliding, 'the end can be pulled off');
    assert.ok(Math.abs(cut.joints[0].axis[0]) > 0.95, `along the bar: ${cut.joints[0].axis}`);
  } finally {
    disposeCleanCut(cut);
    part._manifold?.man.delete();
  }
});

test('clean cut of a patch in the middle of a large face (every grid row starts inside)', () => {
  const w = csg.getW();
  const cube = w.Manifold.cube([60, 60, 60], true);
  const fine = cube.refine(60);
  const m = csg.fromManifold(fine);
  cube.delete(); fine.delete();
  const ww = weld(m.pos, m.tri);
  const box = new MeshData(ww.pos, ww.tri);
  const C = box.faceCenter;
  const sel = new Uint8Array(box.nf);
  for (let f = 0; f < box.nf; f++) sel[f] = C[3 * f + 2] > 29.9 && Math.hypot(C[3 * f], C[3 * f + 1]) < 8 ? 1 : 0;
  const part = { mesh: box };
  const cut = cleanCutFor(part, sel, { resolution: 90 });
  try {
    const res = performCut({ part, sel, method: 'membrane', spec: { type: 'none' }, cut });
    const a = raw(res.A), b = raw(res.B);
    assert.ok(a.closed && b.closed, 'both pieces closed');
    assert.equal(a.comps, 1);
    assert.equal(b.comps, 1);
    // a dome under the patch: about a half ball of radius 8
    assert.ok(a.vol > 300 && a.vol < 3000, `patch piece volume ${a.vol}`);
    assert.ok(Math.abs(a.vol + b.vol - 216000) < 216000 * 1e-5, 'volumes add up');
  } finally {
    disposeCleanCut(cut);
    part._manifold?.man.delete();
  }
});

test('gap between the pieces: the selected piece moves back, nothing overlaps, pegs stay attached', () => {
  const part = { mesh };
  const cut = cleanCutFor(part, hairSel, { resolution: 90 });
  try {
    const capArea = cut.caps.reduce((s, c) => s + c.area, 0);
    const spec = { type: 'peg-square', auto: true, diameter: 5, length: 6, tolerance: 0.2, count: 1, maleOn: 'A' };
    const tight = performCut({ part, sel: hairSel, method: 'membrane', spec: { type: 'none' }, cut });
    const loose = performCut({ part, sel: hairSel, method: 'membrane', spec: { type: 'none' }, cut, gap: 0.3 });
    const lost = raw(tight.A).vol - raw(loose.A).vol;
    assert.ok(lost > 0.3 * capArea * 0.6 && lost < 0.3 * capArea * 1.5, `layer removed ${lost} for ${capArea} mm² of cut`);
    const res = performCut({ part, sel: hairSel, method: 'membrane', spec, cut, gap: 0.3, label: 3, up: [0, 0, 1] });
    assert.ok(res.placements.length >= 1);
    const a = raw(res.A), b = raw(res.B);
    assert.ok(a.closed && b.closed);
    assert.equal(a.comps, 1, 'pegs still grow out of the piece');
    assert.equal(b.comps, 1);
    const ma = csg.toManifold(res.A), mb = csg.toManifold(res.B);
    const both = ma.intersect(mb);
    assert.ok(Math.abs(csg.manifoldVolume(both)) < 1e-3, `overlap ${csg.manifoldVolume(both)}`);
    both.delete(); ma.delete(); mb.delete();
  } finally {
    disposeCleanCut(cut);
    part._manifold?.man.delete();
  }
});

// --- holes never come out on the other side of a thin piece -------------------------------

/** elliptic base slab (bottom tilted by `tilt`) with a block standing on it */
function baseModel(tilt, thick) {
  const M = csg.getW().Manifold;
  const cyl = M.cylinder(thick + 10, 40, 40, 96).scale([1, 0.75, 1]).translate([0, 0, -10]);
  const below = M.cube([200, 200, 100], true).translate([0, 0, -50]).rotate([0, -Math.atan(tilt) * 180 / Math.PI, 0]);
  const base = cyl.subtract(below);
  const body = M.cube([30, 30, 60], true).translate([0, 0, thick + 30]);
  const all = base.add(body);
  const fine = all.refine(8);
  const m = csg.fromManifold(fine);
  [cyl, below, base, body, all, fine].forEach((x) => x.delete());
  const ww = weld(m.pos, m.tri);
  return new MeshData(ww.pos, ww.tri);
}

/** ray parity: is p inside the closed mesh md? */
function insideMesh(md, p) {
  const d = [0.5773, 0.5774, 0.5772];
  const P = md.pos, T = md.tri;
  let n = 0;
  for (let t = 0; t < md.nf; t++) {
    const a = 3 * T[3 * t], b = 3 * T[3 * t + 1], c = 3 * T[3 * t + 2];
    const e1 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const e2 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const q = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
    const det = e1[0] * q[0] + e1[1] * q[1] + e1[2] * q[2];
    if (Math.abs(det) < 1e-12) continue;
    const s = [p[0] - P[a], p[1] - P[a + 1], p[2] - P[a + 2]];
    const u = (s[0] * q[0] + s[1] * q[1] + s[2] * q[2]) / det;
    if (u < 0 || u > 1) continue;
    const r = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const v = (d[0] * r[0] + d[1] * r[1] + d[2] * r[2]) / det;
    if (v < 0 || u + v > 1) continue;
    if ((e2[0] * r[0] + e2[1] * r[1] + e2[2] * r[2]) / det > 0) n++;
  }
  return n % 2 === 1;
}

/** material under the bottom of every hole, sampled over the hole's square/round footprint */
function holeFloors(res) {
  return res.placements.map((pl) => {
    const sp = pl.spec || res.spec;
    const maleA = sp.maleOn !== 'B';
    const female = maleA ? res.B : res.A;
    const md = new MeshData(female.pos, female.tri);
    const d = maleA ? pl.axis : pl.axis.map((x) => -x);
    const { u, v } = csg.planeBasis(d);
    const R = sp.diameter / 2 + sp.tolerance - 0.05;
    const depth = sp.length + sp.tolerance + 0.3;
    let solid = true;
    for (let i = -2; i <= 2 && solid; i++) {
      for (let j = -2; j <= 2 && solid; j++) {
        for (const s of [0.05, 0.6, 1.1]) {
          const p = [0, 1, 2].map((k) => pl.point[k] + u[k] * (i / 2) * R + v[k] * (j / 2) * R + d[k] * (depth + s));
          if (!insideMesh(md, p)) { solid = false; break; }
        }
      }
    }
    return { solid, maleOn: sp.maleOn, length: sp.length };
  });
}

test('the hole in a thin base with a sloping bottom keeps a solid floor under its whole footprint', () => {
  const m = baseModel(0.2, 11);
  const part = { mesh: m };
  const sel = new Uint8Array(m.nf);
  for (let f = 0; f < m.nf; f++) sel[f] = m.faceCenter[3 * f + 2] > 13.5 ? 1 : 0;
  try {
    for (const type of ['peg-square', 'peg-round']) {
      const spec = { type, auto: true, diameter: 5, length: 6, tolerance: 0.2, count: 1, maleOn: 'A' };
      const res = performCut({ part, sel, method: 'plane', plane: { normal: [0, 0, 1], origin: [0, 0, 12.5] }, spec, onlySelected: false });
      assert.ok(res.placements.length >= 1, `${type}: ${res.warnings}`);
      for (const f of holeFloors(res)) {
        assert.ok(f.solid, `${type}: hole of a ${f.length} mm peg breaks through the base`);
        assert.equal(f.maleOn, 'A');
      }
    }
  } finally {
    part._manifold?.man.delete();
  }
});

test('when the piece meant for the hole is too thin, peg and hole swap pieces', () => {
  const m = baseModel(0.1, 5);
  const part = { mesh: m };
  const sel = new Uint8Array(m.nf);
  for (let f = 0; f < m.nf; f++) sel[f] = m.faceCenter[3 * f + 2] > 7 ? 1 : 0;
  try {
    for (const auto of [true, false]) {
      const spec = { type: 'peg-square', auto, diameter: 8, length: 10, tolerance: 0.2, count: 1, maleOn: 'A' };
      const res = performCut({ part, sel, method: 'plane', plane: { normal: [0, 0, 1], origin: [0, 0, 6] }, spec, onlySelected: false });
      assert.ok(res.placements.length >= 1);
      for (const f of holeFloors(res)) {
        assert.equal(f.maleOn, 'B', 'the peg goes on the thin base');
        assert.ok(f.solid, 'the hole in the block has a floor');
      }
      assert.ok(raw(res.A).closed && raw(res.B).closed);
    }
  } finally {
    part._manifold?.man.delete();
  }
});

test('square peg and hole: the hole is exactly the peg plus the tolerance on every side', () => {
  const m = baseModel(0, 20);
  const part = { mesh: m };
  const sel = new Uint8Array(m.nf);
  for (let f = 0; f < m.nf; f++) sel[f] = m.faceCenter[3 * f + 2] > 22 ? 1 : 0;
  try {
    const spec = { type: 'peg-square', auto: false, diameter: 8, length: 8, tolerance: 0.2, count: 1, maleOn: 'A' };
    const res = performCut({ part, sel, method: 'plane', plane: { normal: [0, 0, 1], origin: [0, 0, 21] }, spec, onlySelected: false });
    assert.equal(res.placements.length, 1);
    const pl = res.placements[0];
    // the square's sides follow the connector frame (csg.buildConnectorSolids)
    const F = csg.planeBasis(pl.axis);
    const extents = (mesh3, z) => {
      const man = csg.toManifold(mesh3);
      const sec = csg.sliceAtPlane(man, { normal: [0, 0, 1], origin: [0, 0, z] });
      man.delete();
      const { u, v } = sec.basis;
      const o = sec.origin;
      const toF = (q) => {
        const w = [0, 1, 2].map((k) => o[k] + u[k] * q[0] + v[k] * q[1] - pl.point[k]);
        return [w[0] * F.u[0] + w[1] * F.u[1] + w[2] * F.u[2], w[0] * F.v[0] + w[1] * F.v[1] + w[2] * F.v[2]];
      };
      // the smallest loop around the connector centre: peg outline in A, hole outline in B
      let best = null;
      for (const poly of sec.cs.toPolygons()) {
        const P = poly.map((q) => toF([q[0] ?? q.x, q[1] ?? q.y]));
        const xs = P.map((q) => q[0]), ys = P.map((q) => q[1]);
        if (!(Math.min(...xs) < 0 && Math.max(...xs) > 0 && Math.min(...ys) < 0 && Math.max(...ys) > 0)) continue;
        const e = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
        if (!best || e[0] * e[1] < best[0] * best[1]) best = e;
      }
      sec.cs.delete();
      return best;
    };
    const peg = extents(res.A, 17), hole = extents(res.B, 17);
    for (const w of peg) assert.ok(Math.abs(w - 8) < 0.01, `peg side ${peg}`);
    for (const w of hole) assert.ok(Math.abs(w - 8.4) < 0.01, `hole side ${hole}`);
  } finally {
    part._manifold?.man.delete();
  }
});
