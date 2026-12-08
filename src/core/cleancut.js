// Clean natural-border cut: the pieces are A = M ∩ K and B = M − K, with K the volumetric
// cutter of volumecut.js. The two mating faces are the same surface (no gap, nothing crosses the
// outer surface) and the seam follows the selection border.
// This module also reads the joints back from the result: the cut surface of every connected
// piece of A, its insertion direction (the cut surface must be a height field along it and the
// rest of the model must not be in the way), and cap-like patches for connectors and numbers.
import * as csg from './csg.js';
import { buildCutter, chooseInsertionAxis, offsetCutter } from './volumecut.js';
import { borderNeighbourhood, directionsAround, Collider } from './assembly.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// share of the cut surface allowed to face against the insertion direction (marching-cube
// wiggles right at the seam), and of the border allowed to graze the other piece
const UNDERCUT_OK = 0.015;
const COLLISION_OK = 0.015;
const DESIGN_UNDERCUT_OK = 0.06;

/**
 * Small pieces of A or B created by the cut itself (not separate shells of the model) are
 * handed to the other piece; degenerate slivers are dropped.
 */
function tidy(A, B, idK, h) {
  const w = csg.getW();
  let thr = 2 * h * h * h;
  const split = (M) => {
    const comps = M.decompose();
    if (comps.length < 2) { comps.forEach((c) => c.delete()); return { M, moved: [], changed: false }; }
    const keep = [], moved = [];
    let changed = false;
    for (const c of comps) {
      const v = Math.abs(csg.manifoldVolume(c));
      if (v >= thr) { keep.push(c); continue; }
      const onCut = Array.from(c.getMesh().runOriginalID).includes(idK);
      if (!onCut) { keep.push(c); continue; } // a separate shell of the model: leave it alone
      changed = true;
      if (v < thr * 0.02) c.delete();
      else moved.push(c);
    }
    if (!changed) { keep.forEach((c) => c.delete()); return { M, moved: [], changed }; }
    const k = w.Manifold.compose(keep);
    keep.forEach((c) => c.delete());
    M.delete();
    return { M: k, moved, changed };
  };
  // islands made by the cut are small next to the piece itself
  thr = Math.max(thr, Math.abs(csg.manifoldVolume(A)) * 0.002);
  const a = split(A), b = split(B);
  const give = (M, list) => {
    if (!list.length) return M;
    const u = w.Manifold.union(list);
    list.forEach((c) => c.delete());
    const r = M.add(u);
    u.delete(); M.delete();
    return r;
  };
  return { A: give(a.M, b.moved), B: give(b.M, a.moved), fragments: a.moved.length + b.moved.length };
}

function sampleEvery(arr, max) {
  if (arr.length <= max) return arr;
  const out = [];
  const step = arr.length / max;
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

/** Fibonacci points on the whole sphere */
function sphereDirections(count) {
  const out = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const z = 1 - (2 * (i + 0.5)) / count;
    const r = Math.sqrt(1 - z * z);
    out.push([r * Math.cos(golden * i), r * Math.sin(golden * i), z]);
  }
  return out;
}

/**
 * Share of the border region that runs into the other piece when the piece (faces with
 * isA) slides off along -axis: rays from its leading faces, and from the rest's faces along +axis.
 */
function collisions(mesh, sel, axis, near, isA, maxRays = 6000) {
  const col = Collider.for(mesh);
  const A = sampleEvery(near.A.filter(isA), maxRays), B = sampleEvery(near.B, maxRays);
  const away = [-axis[0], -axis[1], -axis[2]];
  const blocked = col.firstHits(A, away, (g) => !sel[g]);
  const blocking = col.firstHits(B, axis, (g) => !!sel[g] && isA(g));
  const area = (fs) => { let a = 0; for (const f of fs) a += mesh.faceArea[f]; return a; };
  return area(blocked) / (area(A) || 1) + area(blocking) / (area(B) || 1);
}

/** union-find over the vertices of a MeshGL: connected component of every triangle */
function triComponents(g) {
  const nv = g.vertProperties.length / g.numProp;
  const parent = new Int32Array(nv);
  for (let i = 0; i < nv; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const unite = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
  const T = g.triVerts;
  for (let t = 0; t < T.length; t += 3) { unite(T[t], T[t + 1]); unite(T[t], T[t + 2]); }
  if (g.mergeFromVert) for (let i = 0; i < g.mergeFromVert.length; i++) unite(g.mergeFromVert[i], g.mergeToVert[i]);
  // canonical vertex: property duplicates of the same position share one id
  const canon = new Int32Array(nv);
  for (let i = 0; i < nv; i++) canon[i] = i;
  if (g.mergeFromVert) for (let i = 0; i < g.mergeFromVert.length; i++) canon[g.mergeFromVert[i]] = g.mergeToVert[i];
  const vid = (v) => canon[v];
  const id = new Map();
  const comp = new Int32Array(T.length / 3);
  for (let t = 0; t < comp.length; t++) {
    const r = find(T[3 * t]);
    let c = id.get(r);
    if (c === undefined) { c = id.size; id.set(r, c); }
    comp[t] = c;
  }
  return { comp, count: id.size, vid };
}

/** boundary loops (vertex index lists) of a set of triangles */
function boundaryLoopsOf(T, tris, vid) {
  const key = (a, b) => a * 4294967296 + b;
  const edges = new Map();
  for (const t of tris) {
    for (let k = 0; k < 3; k++) {
      const a = vid(T[3 * t + k]), b = vid(T[3 * t + ((k + 1) % 3)]);
      const rk = key(b, a);
      if (edges.has(rk)) edges.delete(rk);
      else edges.set(key(a, b), [a, b]);
    }
  }
  const out = new Map();
  for (const [a, b] of edges.values()) {
    if (!out.has(a)) out.set(a, []);
    out.get(a).push(b);
  }
  const loops = [];
  for (const start of [...out.keys()]) {
    while (out.get(start)?.length) {
      const loop = [start];
      let cur = out.get(start).pop();
      let guard = edges.size + 2;
      while (cur !== start && guard-- > 0) {
        loop.push(cur);
        const nx = out.get(cur);
        if (!nx || !nx.length) break;
        cur = nx.pop();
      }
      if (loop.length >= 3) loops.push(loop);
    }
  }
  return loops;
}

function projectedArea(P, axis) {
  // Newell normal of the loop, along the axis
  const n = P.length / 3;
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    x += (P[3 * i + 1] - P[3 * j + 1]) * (P[3 * i + 2] + P[3 * j + 2]);
    y += (P[3 * i + 2] - P[3 * j + 2]) * (P[3 * i] + P[3 * j]);
    z += (P[3 * i] - P[3 * j]) * (P[3 * i + 1] + P[3 * j + 1]);
  }
  return Math.abs(dot([x, y, z], axis)) / 2;
}

/**
 * The joints of a clean cut: for every connected piece of A, its cut surface split in
 * connected patches, an insertion axis (A -> B) and whether it can actually be inserted.
 */
function readJoints(mesh, sel, A, id, idK, opts) {
  const g = A.getMesh();
  const np = g.numProp, V = g.vertProperties, T = g.triVerts;
  const { comp, count, vid } = triComponents(g);
  const nt = T.length / 3;
  const P = (v, k) => V[np * v + k];
  const triArea = (t) => {
    const a = T[3 * t], b = T[3 * t + 1], c = T[3 * t + 2];
    const e1 = [P(b, 0) - P(a, 0), P(b, 1) - P(a, 1), P(b, 2) - P(a, 2)];
    const e2 = [P(c, 0) - P(a, 0), P(c, 1) - P(a, 1), P(c, 2) - P(a, 2)];
    return Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
  };
  // per triangle: on the cut? which face of the model? (a face split by the seam belongs to
  // the piece that holds most of it)
  const onCut = new Uint8Array(nt);
  const areaInA = new Float32Array(mesh.nf);
  const compOf = new Int32Array(mesh.nf).fill(-1);
  for (let r = 0; r < g.runOriginalID.length; r++) {
    const oid = g.runOriginalID[r];
    for (let t = g.runIndex[r] / 3; t < g.runIndex[r + 1] / 3; t++) {
      if (oid === idK) onCut[t] = 1;
      else if (oid === id) { const f = g.faceID[t]; areaInA[f] += triArea(t); compOf[f] = comp[t]; }
    }
  }
  const inA = new Uint8Array(mesh.nf);
  const aFaceComp = new Int32Array(mesh.nf).fill(-1);
  const moved = [];
  for (let f = 0; f < mesh.nf; f++) {
    const share = areaInA[f] / (mesh.faceArea[f] || 1);
    if (share > 0.5) { inA[f] = 1; aFaceComp[f] = compOf[f]; }
    // moved: wholly on the other side (faces the seam runs across are not counted)
    if (sel[f] ? share < 0.1 : share > 0.9) moved.push(f);
  }
  const triNormalArea = (t) => {
    const a = T[3 * t], b = T[3 * t + 1], c = T[3 * t + 2];
    const e1 = [P(b, 0) - P(a, 0), P(b, 1) - P(a, 1), P(b, 2) - P(a, 2)];
    const e2 = [P(c, 0) - P(a, 0), P(c, 1) - P(a, 1), P(c, 2) - P(a, 2)];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    return { n: l ? [n[0] / l, n[1] / l, n[2] / l] : [0, 0, 0], area: l / 2 };
  };
  const byComp = Array.from({ length: count }, () => []);
  for (let t = 0; t < nt; t++) if (onCut[t]) byComp[comp[t]].push(t);

  const near = borderNeighbourhood(mesh, inA, mesh.bounds.diag * 0.15, 25000);
  const joints = [], caps = [];
  for (let c = 0; c < count; c++) {
    const tris = byComp[c];
    if (!tris.length) continue; // a separate shell that was selected whole
    const N = new Float64Array(tris.length * 3), Ar = new Float64Array(tris.length);
    let sum = [0, 0, 0], total = 0;
    tris.forEach((t, i) => {
      const { n, area } = triNormalArea(t);
      N[3 * i] = n[0]; N[3 * i + 1] = n[1]; N[3 * i + 2] = n[2]; Ar[i] = area;
      sum = [sum[0] + n[0] * area, sum[1] + n[1] * area, sum[2] + n[2] * area];
      total += area;
    });
    if (total < opts.minArea) continue; // only slivers of cut surface: nothing to join
    const undercut = (d) => {
      let bad = 0;
      // walls parallel to the axis zig-zag a little: only clearly backward faces count
      for (let i = 0; i < tris.length; i++) if (N[3 * i] * d[0] + N[3 * i + 1] * d[1] + N[3 * i + 2] * d[2] < -0.25) bad += Ar[i];
      return bad / total;
    };
    // insertion axis: the cut surface must face along it everywhere (a height field)
    const mean = norm(sum);
    const cands = [mean, ...directionsAround(mean, (70 * Math.PI) / 180, 48), ...sphereDirections(160)];
    const scored = cands.map((d) => ({ d: norm(d), u: undercut(norm(d)), t: dot(norm(d), mean) }))
      .sort((x, y) => (x.u - y.u) || (y.t - x.t));
    // keep the best few and check that nothing else of the model is in the way
    let best = null;
    // the axis the cut was built for is slidable by construction (up to the zig-zag of the
    // voxel walls): keep it unless something else of the model is in the way
    if (opts.axis) {
      const d = norm(opts.axis), u = undercut(d);
      const col = u <= DESIGN_UNDERCUT_OK ? collisions(mesh, inA, d, near, (f) => aFaceComp[f] === c) : 1;
      if (opts.debug) console.log('  design axis', d.map((x) => x.toFixed(2)).join(','), 'undercut', u.toFixed(4), 'coll', col.toFixed(4));
      if (u <= DESIGN_UNDERCUT_OK && col <= COLLISION_OK) best = { axis: d, undercut: u, collisions: col, design: true };
    }
    for (const s of best ? [] : scored.slice(0, 4)) {
      if (best && s.u > UNDERCUT_OK) break;
      const col = collisions(mesh, inA, s.d, near, (f) => aFaceComp[f] === c);
      const cand = { axis: s.d, undercut: s.u, collisions: col };
      if (opts.debug) console.log('  axis cand', s.d.map((x) => x.toFixed(2)).join(','), 'undercut', s.u.toFixed(4), 'coll', col.toFixed(4));
      if (!best || (cand.undercut <= UNDERCUT_OK && cand.collisions < best.collisions) || (best.undercut > UNDERCUT_OK && cand.undercut < best.undercut)) best = cand;
      if (best.undercut <= UNDERCUT_OK && best.collisions <= COLLISION_OK) break;
    }
    const sliding = !!best.design || (best.undercut <= UNDERCUT_OK && best.collisions <= COLLISION_OK);
    const j = joints.length;
    // patches: connected pieces of the cut surface of this piece
    const inSet = new Map(tris.map((t, i) => [t, i]));
    const vt = new Map();
    for (const t of tris) for (let k = 0; k < 3; k++) {
      const v = vid(T[3 * t + k]);
      if (!vt.has(v)) vt.set(v, []);
      vt.get(v).push(t);
    }
    const seen = new Uint8Array(tris.length);
    let jointArea = 0, center = null, centerArea = -1;
    for (let s0 = 0; s0 < tris.length; s0++) {
      if (seen[s0]) continue;
      const patch = [tris[s0]];
      seen[s0] = 1;
      for (let q = 0; q < patch.length; q++) {
        const t = patch[q];
        for (let k = 0; k < 3; k++) for (const u of vt.get(vid(T[3 * t + k]))) {
          const i = inSet.get(u);
          if (!seen[i]) { seen[i] = 1; patch.push(u); }
        }
      }
      const cap = buildCap(patch, T, V, np, vid, best.axis, N, Ar, inSet);
      if (!cap || cap.area < opts.minArea) continue;
      cap.joint = j;
      cap.sliding = sliding;
      caps.push(cap);
      jointArea += cap.area;
      if (cap.area > centerArea) { centerArea = cap.area; center = cap.centroid; }
    }
    joints.push({ axis: best.axis, sliding, undercut: best.undercut, collisions: best.collisions, center, area: jointArea, loops: caps.filter((k) => k.joint === j).length });
  }
  return { joints, caps, moved };
}

/** a cap-like description of one patch of the cut surface (for connectors and numbers) */
function buildCap(patch, T, V, np, vid, axis, N, Ar, inSet) {
  const local = new Map();
  const pos = [];
  const tri = new Uint32Array(patch.length * 3);
  let area = 0, cx = 0, cy = 0, cz = 0, mn = [0, 0, 0];
  patch.forEach((t, i) => {
    for (let k = 0; k < 3; k++) {
      const v = vid(T[3 * t + k]);
      let l = local.get(v);
      if (l === undefined) { l = pos.length / 3; local.set(v, l); pos.push(V[np * v], V[np * v + 1], V[np * v + 2]); }
      tri[3 * i + k] = l;
    }
    const q = inSet.get(t), a = Ar[q];
    area += a;
    mn = [mn[0] + N[3 * q] * a, mn[1] + N[3 * q + 1] * a, mn[2] + N[3 * q + 2] * a];
    for (let k = 0; k < 3; k++) {
      const v = vid(T[3 * t + k]);
      cx += (V[np * v] * a) / 3; cy += (V[np * v + 1] * a) / 3; cz += (V[np * v + 2] * a) / 3;
    }
  });
  if (area <= 0) return null;
  const loops = boundaryLoopsOf(T, patch, vid).map((L) => {
    const P = new Float64Array(L.length * 3);
    L.forEach((v, i) => { P[3 * i] = V[np * v]; P[3 * i + 1] = V[np * v + 1]; P[3 * i + 2] = V[np * v + 2]; });
    return P;
  });
  if (!loops.length) return null;
  loops.sort((a, b) => projectedArea(b, axis) - projectedArea(a, axis));
  return {
    loopPositions: loops[0],
    holes: loops.slice(1),
    capPositions: Float32Array.from(pos),
    capTris: tri,
    normal: axis,
    meanNormal: norm(mn),
    centroid: [cx / area, cy / area, cz / area],
    area,
  };
}

/** the pieces A = M ∩ K and B = M − K of a cutter, tidied, with their joints */
function piecesOf(mesh, man, id, sel, K, opts) {
  const w = csg.getW();
  const idK = w.Manifold.reserveIDs(1);
  const faceID = new Uint32Array(K.tri.length / 3);
  for (let i = 0; i < faceID.length; i++) faceID[i] = i;
  let Km;
  try {
    Km = csg.toManifold({ pos: K.pos, tri: K.tri }, { faceID, originalID: idK });
  } catch {
    throw new Error('Superficie di taglio non valida.');
  }
  let A = man.intersect(Km), B = man.subtract(Km);
  Km.delete();
  const t = tidy(A, B, idK, K.voxel);
  A = t.A; B = t.B;
  if (A.isEmpty() || B.isEmpty()) {
    A.delete(); B.delete();
    throw new Error('Il taglio non separa niente: controlla la selezione.');
  }
  const { joints, caps, moved } = readJoints(mesh, sel, A, id, idK, { ...opts, minArea: K.voxel * K.voxel * 2 });
  return { A, B, joints, caps, moved, fragments: t.fragments };
}

/**
 * Clean cut of `man` (the part as a manifold, original id `id`) along the selection `sel`.
 * @returns {{A, B, caps, joints, voxel, fragments}} A and B are manifolds owned by the caller.
 */
export function cleanCut(mesh, man, id, sel, opts = {}) {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const times = {};
  let t0 = now();
  const lap = (k) => { const t = now(); times[k] = Math.round(t - t0); t0 = t; };
  // insertion axis first (coarse), then the cut made slidable along it
  let axis = opts.axis || null, axisCost = null;
  const warnings = [];
  if (!axis && opts.assembly !== false) {
    const ch = chooseInsertionAxis(mesh, sel);
    axis = ch.axis; axisCost = ch.cost;
  }
  lap('axis');
  const cutOpts = { resolution: opts.resolution ?? 160, minVoxel: opts.minVoxel ?? 0.2, maxSamples: opts.maxSamples, axis, keepBorder: opts.fixBorder === false, keepField: true };
  let K = buildCutter(mesh, sel, cutOpts);
  if (K.moved && !cutOpts.keepBorder && Math.max(K.moved.fromA, K.moved.fromB) > (opts.maxMoved ?? 0.25)) {
    // inserting it would take too much of the piece: keep the border and glue instead
    warnings.push('Per infilarlo in linea retta bisognerebbe spostare troppo il bordo: il bordo resta com\'è e il pezzo va incollato.');
    K = buildCutter(mesh, sel, { ...cutOpts, keepBorder: true });
  }
  lap('cutter');
  let r = piecesOf(mesh, man, id, sel, K, { ...opts, axis });
  lap('pieces');
  let glueOnly = false;
  if (axis && !r.joints.some((j) => j.sliding) && opts.glueFallback !== false) {
    // nothing can be pushed on in a straight line (the rest of the model is in the way): a cut
    // bent for an insertion direction, or a moved border, buys nothing. Cut exactly along the
    // selection instead, with the calmest surface: the pieces are glued.
    const K2 = buildCutter(mesh, sel, { ...cutOpts, axis: null, keepBorder: false });
    const r2 = piecesOf(mesh, man, id, sel, K2, { ...opts, axis: null });
    r.A.delete(); r.B.delete();
    r = r2; K = K2; glueOnly = true;
    lap('glue');
  }
  const { A, B, joints, caps, moved, fragments } = r;
  if (opts.debug) console.log('clean cut', JSON.stringify(times), 'glueOnly', glueOnly);
  // the field stays with the cut: the gap between the faces is made from it at the end
  const field = { grid: K.grid, phi: K.phi };
  return { A, B, caps, joints, moved, warnings, axis: glueOnly ? null : axis, axisCost, voxel: K.voxel, fragments, glueOnly, field, times };
}

/**
 * Piece A with its cut faces moved back by about `gap` mm, so the two pieces go together
 * without forcing (B keeps the exact cut). Bits of A that the gap cuts loose are dropped.
 * @returns a new manifold, or null when there is nothing to do
 */
export function gapPiece(cut, gap) {
  if (!(gap > 0) || !cut.field?.phi) return null;
  const w = csg.getW();
  const K = offsetCutter(cut.field.grid, cut.field.phi, gap);
  if (!K.tri.length) return null;
  const idG = w.Manifold.reserveIDs(1);
  let Km;
  try {
    const faceID = new Uint32Array(K.tri.length / 3);
    for (let i = 0; i < faceID.length; i++) faceID[i] = i;
    Km = csg.toManifold({ pos: K.pos, tri: K.tri }, { faceID, originalID: idG });
  } catch {
    return null;
  }
  const A = cut.A.intersect(Km);
  Km.delete();
  const comps = A.decompose();
  if (comps.length < 2) { comps.forEach((c) => c.delete()); return A.isEmpty() ? (A.delete(), null) : A; }
  const vols = comps.map((c) => Math.abs(csg.manifoldVolume(c)));
  const thr = Math.max(2 * cut.voxel ** 3, Math.max(...vols) * 0.002);
  const keep = [];
  comps.forEach((c, i) => {
    // whole shells of the model the gap did not touch are kept whatever their size
    const touched = Array.from(c.getMesh().runOriginalID).includes(idG);
    if (vols[i] >= thr || !touched) keep.push(c); else c.delete();
  });
  A.delete();
  const out = w.Manifold.compose(keep);
  keep.forEach((c) => c.delete());
  return out;
}
