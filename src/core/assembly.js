// Assembly analysis: in which direction can a detached piece slide on/off the rest?
//  - every cut loop belongs to a "joint" between one connected piece of A and one of B;
//  - each joint gets a slide axis (A -> B) such that the loops project to simple polygons,
//    so the cut surface can be built as a height field along it (no undercuts at the cut);
//  - a ray-cast collision test finds what still blocks the piece along that axis
//    elsewhere, and small blocking rims next to the border can be moved to the other side.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { loopFrame } from './split.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export function basisFor(n) {
  n = norm(n);
  const ref = Math.abs(n[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
  const u = norm(cross(ref, n));
  const v = cross(n, u);
  return { u, v, n };
}

/** connected components of the faces with mask == value (-1 elsewhere) */
export function maskComponents(mesh, mask, value) {
  const comp = new Int32Array(mesh.nf).fill(-1);
  const stack = new Int32Array(mesh.nf);
  let nc = 0;
  for (let s = 0; s < mesh.nf; s++) {
    if ((mask[s] ? 1 : 0) !== value || comp[s] !== -1) continue;
    let sp = 0;
    stack[sp++] = s;
    comp[s] = nc;
    while (sp) {
      const f = stack[--sp];
      for (let i = mesh.faceLinkStart[f]; i < mesh.faceLinkStart[f + 1]; i++) {
        const g = mesh.other(mesh.faceLinks[i], f);
        if ((mask[g] ? 1 : 0) === value && comp[g] === -1) { comp[g] = nc; stack[sp++] = g; }
      }
    }
    nc++;
  }
  return { comp, count: nc };
}

/** the selected (A) and unselected (B) faces on both sides of the first edge of a loop */
function loopSides(mesh, mask, loop) {
  const a = loop[0], b = loop[1];
  let fa = -1, fb = -1;
  const vf = vertexFacesCached(mesh);
  for (let k = vf.start[a]; k < vf.start[a + 1]; k++) {
    const f = vf.faces[k];
    for (let j = 0; j < 3; j++) {
      const x = mesh.tri[3 * f + j], y = mesh.tri[3 * f + ((j + 1) % 3)];
      if (x === a && y === b && mask[f]) fa = f;
      if (x === b && y === a && !mask[f]) fb = f;
    }
  }
  return { fa, fb };
}

const vfCache = new WeakMap();
function vertexFacesCached(mesh) {
  let v = vfCache.get(mesh);
  if (v) return v;
  const start = new Int32Array(mesh.nv + 1);
  for (let i = 0; i < mesh.nf * 3; i++) start[mesh.tri[i] + 1]++;
  for (let i = 0; i < mesh.nv; i++) start[i + 1] += start[i];
  const faces = new Int32Array(mesh.nf * 3);
  const fill = start.slice(0, mesh.nv);
  for (let f = 0; f < mesh.nf; f++) for (let k = 0; k < 3; k++) faces[fill[mesh.tri[3 * f + k]]++] = f;
  v = { start, faces };
  vfCache.set(mesh, v);
  return v;
}

/**
 * Group boundary loops into joints: loops shared by the same connected piece of A and the
 * same connected piece of B must slide along the same axis.
 * @returns {{groups: {key:string, loops:number[], aComp:number, bComp:number}[], compA, compB}}
 */
export function groupLoops(mesh, mask, loops) {
  const compA = maskComponents(mesh, mask, 1).comp;
  const compB = maskComponents(mesh, mask, 0).comp;
  const map = new Map();
  loops.forEach((loop, i) => {
    const { fa, fb } = loopSides(mesh, mask, loop);
    const key = `${fa >= 0 ? compA[fa] : -1}:${fb >= 0 ? compB[fb] : -1}`;
    if (!map.has(key)) map.set(key, { key, loops: [], aComp: fa >= 0 ? compA[fa] : -1, bComp: fb >= 0 ? compB[fb] : -1 });
    map.get(key).loops.push(i);
  });
  return { groups: [...map.values()], compA, compB };
}

// ---------------------------------------------------------------------------
// Loop projection tests
// ---------------------------------------------------------------------------

function decimateLoop(P, maxPts = 240) {
  const n = P.length / 3;
  const step = Math.max(1, Math.ceil(n / maxPts));
  const out = [];
  for (let i = 0; i < n; i += step) out.push([P[3 * i], P[3 * i + 1], P[3 * i + 2]]);
  return out;
}

function segIntersect(a, b, c, d) {
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** number of crossings between non-adjacent segments of a closed 2D polyline (grid accelerated) */
export function countCrossings(q, limit = 1) {
  const n = q.length;
  if (n < 4) return 0;
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const [x, y] of q) { if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
  const G = Math.max(4, Math.min(256, Math.ceil(Math.sqrt(n))));
  const sx = (maxx - minx) / G || 1, sy = (maxy - miny) / G || 1;
  const cells = new Map();
  const cellOf = (x, y) => [Math.min(G - 1, Math.floor((x - minx) / sx)), Math.min(G - 1, Math.floor((y - miny) / sy))];
  for (let i = 0; i < n; i++) {
    const a = q[i], b = q[(i + 1) % n];
    const [x0, y0] = cellOf(Math.min(a[0], b[0]), Math.min(a[1], b[1]));
    const [x1, y1] = cellOf(Math.max(a[0], b[0]), Math.max(a[1], b[1]));
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const k = cx * 1000 + cy;
      let arr = cells.get(k);
      if (!arr) { arr = []; cells.set(k, arr); }
      arr.push(i);
    }
  }
  let crossings = 0;
  const seen = new Set();
  for (const arr of cells.values()) {
    for (let x = 0; x < arr.length; x++) for (let y = x + 1; y < arr.length; y++) {
      let i = arr[x], j = arr[y];
      if (i > j) { const t = i; i = j; j = t; }
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      const key = i * n + j;
      if (seen.has(key)) continue;
      seen.add(key);
      if (segIntersect(q[i], q[(i + 1) % n], q[j], q[(j + 1) % n]) && ++crossings >= limit) return crossings;
    }
  }
  return crossings;
}

/**
 * Remove small tangles (triangle-scale zig-zags seen edge-on) by smoothing the projected
 * outline. Returns null when it only becomes simple after large changes (a real undercut).
 */
export function untangle(q, maxShift) {
  if (!countCrossings(q)) return q;
  let cur = q.map((p) => p.slice());
  const n = cur.length;
  for (let round = 0; round < 12; round++) {
    for (let it = 0; it < 4; it++) {
      const nxt = cur.map((p, i) => {
        const a = cur[(i + n - 1) % n], b = cur[(i + 1) % n];
        return [0.5 * p[0] + 0.25 * (a[0] + b[0]), 0.5 * p[1] + 0.25 * (a[1] + b[1])];
      });
      cur = nxt;
    }
    let shift = 0;
    for (let i = 0; i < n; i++) shift = Math.max(shift, Math.hypot(cur[i][0] - q[i][0], cur[i][1] - q[i][1]));
    if (shift > maxShift) return null;
    if (!countCrossings(cur)) return cur;
  }
  return null;
}

/**
 * Project a loop on the plane orthogonal to `axis`.
 * @returns {{simple:boolean, area:number}} signed area > 0 when the loop is seen with
 *   piece A's cut face pointing along +axis
 */
export function projectLoop(pts, axis, opts = {}) {
  const { u, v } = basisFor(axis);
  const q = pts.map((p) => [dot(p, u), dot(p, v)]);
  const n = q.length;
  // loops run with piece A on their left, so seen from +axis (A -> B) they turn clockwise:
  // the sign is flipped so that a correct orientation gives a positive area
  let area = 0;
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; area += q[i][0] * q[j][1] - q[j][0] * q[i][1]; }
  area /= -2;
  // tolerate triangle-scale tangles: they disappear with a light smoothing
  let simple = countCrossings(q) === 0;
  if (!simple && opts.tolerance) simple = !!untangle(q, opts.tolerance);
  return { simple, area };
}

/** Fibonacci directions in the cap of half-angle `maxAngle` around `center` */
export function directionsAround(center, maxAngle, count) {
  const { u, v, n } = basisFor(center);
  const out = [n];
  const cosMax = Math.cos(maxAngle);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 1; i < count; i++) {
    const z = 1 - (i / (count - 1)) * (1 - cosMax);
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const t = golden * i;
    const x = r * Math.cos(t), y = r * Math.sin(t);
    out.push(norm([u[0] * x + v[0] * y + n[0] * z, u[1] * x + v[1] * y + n[1] * z, u[2] * x + v[2] * y + n[2] * z]));
  }
  return out;
}

/**
 * Candidate slide axes for a joint, best first: all loops must project to simple polygons
 * with the right orientation; larger projected area (= flatter, more natural pull) is better.
 */
export function candidateAxes(loopsPos, max = 12) {
  const pts = loopsPos.map((P) => decimateLoop(P));
  let n0 = [0, 0, 0];
  for (const P of loopsPos) {
    // the Newell normal of a loop points into piece A: the pull direction A -> B is opposite
    const fr = loopFrame(P);
    n0 = [n0[0] - fr.normal[0] * fr.area, n0[1] - fr.normal[1] * fr.area, n0[2] - fr.normal[2] * fr.area];
  }
  if (Math.hypot(...n0) < 1e-12) n0 = [0, 0, 1];
  n0 = norm(n0);
  const scored = [];
  for (const d of directionsAround(n0, (80 * Math.PI) / 180, 420)) {
    let ok = true, area = 0;
    for (const p of pts) {
      const r = projectLoop(p, d);
      if (!r.simple || r.area <= 0) { ok = false; break; }
      area += r.area;
    }
    if (ok) scored.push({ axis: d, area });
  }
  scored.sort((a, b) => b.area - a.area);
  // keep a few well spread candidates
  const out = [];
  for (const s of scored) {
    if (out.length >= max) break;
    if (out.every((o) => dot(o.axis, s.axis) < 0.995)) out.push(s);
  }
  return { candidates: out, natural: n0 };
}

// ---------------------------------------------------------------------------
// Height-field cut surface along an axis
// ---------------------------------------------------------------------------

/**
 * Triangulate the loop as a height field over the plane orthogonal to `axis` (so the cut
 * surface never has undercuts along it), refine with interior points and smooth heights.
 * Same output format as buildCap: ids < n are loop vertices, >= n new vertices; triangles
 * oriented like piece B's cap.
 */
export function buildHeightCap(P, axis, targetLen, maxShift = Infinity) {
  const n = P.length / 3;
  const { u, v, n: a } = basisFor(axis);
  const raw = [], h = [];
  for (let i = 0; i < n; i++) {
    const p = [P[3 * i], P[3 * i + 1], P[3 * i + 2]];
    raw.push([dot(p, u), dot(p, v)]);
    h.push(dot(p, a));
  }
  const clean = untangle(raw, maxShift);
  if (!clean) return null;
  let sArea = 0;
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; sArea += clean[i][0] * clean[j][1] - clean[j][0] * clean[i][1]; }
  if (sArea >= 0) return null; // must turn clockwise seen from +axis (piece A on the left)
  const xy = clean.map(([x, y]) => new THREE.Vector2(x, y));
  let tris = THREE.ShapeUtils.triangulateShape(xy, []).map((t) => t.slice());
  if (!tris.length) return null;
  // every loop edge must be used exactly once, otherwise the pieces would not close
  const edgeUse = new Map();
  for (const t of tris) for (let k = 0; k < 3; k++) {
    const i = t[k], j = t[(k + 1) % 3];
    const key = i < j ? i * n + j : j * n + i;
    edgeUse.set(key, (edgeUse.get(key) || 0) + 1);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const key = i < j ? i * n + j : j * n + i;
    if (edgeUse.get(key) !== 1) return null;
  }
  // 2D vertices (x, y, height); interior points are added by splitting large triangles
  const X = xy.map((p) => p.x), Y = xy.map((p) => p.y), H = h.slice();
  const boundaryCount = n;
  const area2 = (t) => Math.abs((X[t[1]] - X[t[0]]) * (Y[t[2]] - Y[t[0]]) - (X[t[2]] - X[t[0]]) * (Y[t[1]] - Y[t[0]]));
  const maxArea = targetLen * targetLen * 3;
  for (let pass = 0; pass < 3; pass++) {
    const next = [];
    let split = 0;
    for (const t of tris) {
      if (area2(t) / 2 > maxArea && X.length < n + 40000) {
        const c = X.length;
        X.push((X[t[0]] + X[t[1]] + X[t[2]]) / 3);
        Y.push((Y[t[0]] + Y[t[1]] + Y[t[2]]) / 3);
        H.push((H[t[0]] + H[t[1]] + H[t[2]]) / 3);
        next.push([t[0], t[1], c], [t[1], t[2], c], [t[2], t[0], c]);
        split++;
      } else next.push(t);
    }
    tris = next;
    if (!split) break;
  }
  // smooth interior heights (x, y stay fixed: still a height field)
  const nv = X.length;
  if (nv > boundaryCount) {
    const nb = Array.from({ length: nv }, () => new Set());
    for (const t of tris) for (let k = 0; k < 3; k++) { nb[t[k]].add(t[(k + 1) % 3]); nb[t[k]].add(t[(k + 2) % 3]); }
    for (let it = 0; it < 60; it++) {
      for (let i = boundaryCount; i < nv; i++) {
        let s = 0, c = 0;
        for (const j of nb[i]) { s += H[j]; c++; }
        if (c) H[i] = 0.3 * H[i] + 0.7 * (s / c);
      }
    }
  }
  // orientation: B's cap faces point into A, i.e. along -axis
  const out = [];
  for (const t of tris) {
    const z = (X[t[1]] - X[t[0]]) * (Y[t[2]] - Y[t[0]]) - (X[t[2]] - X[t[0]]) * (Y[t[1]] - Y[t[0]]);
    if (Math.abs(z) < 1e-14) continue;
    if (z > 0) out.push(t[0], t[2], t[1]); else out.push(t[0], t[1], t[2]);
  }
  const verts = [];
  for (let i = boundaryCount; i < nv; i++) {
    for (let k = 0; k < 3; k++) verts.push(u[k] * X[i] + v[k] * Y[i] + a[k] * H[i]);
  }
  return { verts, tris: out, frame: loopFrame(P) };
}

// ---------------------------------------------------------------------------
// Collision test along the slide axis (ray casting)
// ---------------------------------------------------------------------------

const colliderCache = new WeakMap();

export class Collider {
  static for(mesh) {
    let c = colliderCache.get(mesh);
    if (!c) { c = new Collider(mesh); colliderCache.set(mesh, c); }
    return c;
  }

  constructor(mesh) {
    this.mesh = mesh;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.pos, 3));
    g.setIndex(new THREE.BufferAttribute(mesh.tri, 1));
    this.bvh = new MeshBVH(g, { indirect: true });
    this.ray = new THREE.Ray();
  }

  /** faces of `faces` whose ray (from the centroid along dir) hits a face with mask == want */
  hits(faces, dir, mask, want) {
    const { mesh, bvh, ray } = this;
    const C = mesh.faceCenter, N = mesh.faceNormal;
    const eps = mesh.avgEdgeLen * 0.05 + 1e-4;
    const out = [];
    ray.direction.set(dir[0], dir[1], dir[2]);
    for (const f of faces) {
      // rays leaving through the back of the face start inside the solid: skip
      const facing = N[3 * f] * dir[0] + N[3 * f + 1] * dir[1] + N[3 * f + 2] * dir[2];
      if (facing < -0.05) continue;
      ray.origin.set(C[3 * f] + dir[0] * eps, C[3 * f + 1] + dir[1] * eps, C[3 * f + 2] + dir[2] * eps);
      const its = bvh.raycast(ray, THREE.DoubleSide);
      for (const it of its) {
        if (it.distance <= eps) continue;
        if ((mask[it.faceIndex] ? 1 : 0) === want) { out.push(f); break; }
      }
    }
    return out;
  }
}

/** faces within `radius` (geodesic-ish, via face adjacency) of the A/B border */
export function borderNeighbourhood(mesh, mask, radius, maxFaces = 60000) {
  const dist = new Float64Array(mesh.nf).fill(Infinity);
  const queue = [];
  for (let l = 0; l < mesh.nl; l++) {
    const a = mesh.linkF[2 * l], b = mesh.linkF[2 * l + 1];
    if ((mask[a] ? 1 : 0) !== (mask[b] ? 1 : 0)) {
      if (dist[a]) { dist[a] = 0; queue.push(a); }
      if (dist[b]) { dist[b] = 0; queue.push(b); }
    }
  }
  const C = mesh.faceCenter;
  for (let qi = 0; qi < queue.length && queue.length < maxFaces * 4; qi++) {
    const f = queue[qi];
    for (let i = mesh.faceLinkStart[f]; i < mesh.faceLinkStart[f + 1]; i++) {
      const g = mesh.other(mesh.faceLinks[i], f);
      const d = dist[f] + Math.hypot(C[3 * g] - C[3 * f], C[3 * g + 1] - C[3 * f + 1], C[3 * g + 2] - C[3 * f + 2]);
      if (d < dist[g] && d <= radius) { dist[g] = d; queue.push(g); }
    }
  }
  const A = [], B = [];
  for (let f = 0; f < mesh.nf; f++) if (dist[f] <= radius) (mask[f] ? A : B).push(f);
  const sub = (arr) => {
    if (arr.length <= maxFaces) return arr;
    const step = arr.length / maxFaces;
    const out = [];
    for (let i = 0; i < maxFaces; i++) out.push(arr[Math.floor(i * step)]);
    return out;
  };
  return { A: sub(A), B: sub(B) };
}

/**
 * Interference when piece A (faces in `compA` == aComp) slides off along -axis:
 *  blockedA: A faces that run into B; blockingB: B faces inside A's path.
 */
export function interference(mesh, mask, axis, opts = {}) {
  const collider = Collider.for(mesh);
  const radius = opts.radius ?? mesh.bounds.diag * 0.15;
  const near = opts.near || borderNeighbourhood(mesh, mask, radius, opts.maxFaces ?? 25000);
  const away = [-axis[0], -axis[1], -axis[2]];
  const restrictA = opts.aFaces ? near.A.filter((f) => opts.aFaces(f)) : near.A;
  const restrictB = opts.bFaces ? near.B.filter((f) => opts.bFaces(f)) : near.B;
  const blockedA = collider.hits(restrictA, away, mask, 0);
  const blockingB = collider.hits(restrictB, axis, mask, 1);
  let aArea = 0, bArea = 0, tA = 0, tB = 0;
  for (const f of restrictA) tA += mesh.faceArea[f];
  for (const f of restrictB) tB += mesh.faceArea[f];
  for (const f of blockedA) aArea += mesh.faceArea[f];
  for (const f of blockingB) bArea += mesh.faceArea[f];
  return { blockedA, blockingB, fracA: tA ? aArea / tA : 0, fracB: tB ? bArea / tB : 0, near };
}

// ---------------------------------------------------------------------------
// Planning a joint: axis choice, border correction, sliding cut surfaces
// ---------------------------------------------------------------------------
import { boundaryLoops, computeCaps } from './split.js';
import { cleanFaceMask } from './segment.js';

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

function loopPositions(mesh, loop) {
  const P = new Float64Array(loop.length * 3);
  for (let i = 0; i < loop.length; i++) for (let k = 0; k < 3; k++) P[3 * i + k] = mesh.pos[3 * loop[i] + k];
  return P;
}

function sampleEvery(arr, max) {
  if (arr.length <= max) return arr;
  const out = [];
  const step = arr.length / max;
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

function areaOf(mesh, faces) {
  let a = 0;
  for (const f of faces) a += mesh.faceArea[f];
  return a;
}

/** keep only the clusters of `faces` that touch the other piece (rims on the border) */
function borderClusters(mesh, sel, faces, side) {
  const inSet = new Uint8Array(mesh.nf);
  for (const f of faces) inSet[f] = 1;
  const seen = new Uint8Array(mesh.nf);
  const out = [];
  for (const s of faces) {
    if (seen[s]) continue;
    const cluster = [s];
    seen[s] = 1;
    let touches = false;
    for (let qi = 0; qi < cluster.length; qi++) {
      const f = cluster[qi];
      for (let i = mesh.faceLinkStart[f]; i < mesh.faceLinkStart[f + 1]; i++) {
        const g = mesh.other(mesh.faceLinks[i], f);
        if ((sel[g] ? 1 : 0) !== side) touches = true;
        else if (inSet[g] && !seen[g]) { seen[g] = 1; cluster.push(g); }
      }
    }
    if (touches) for (const f of cluster) out.push(f);
  }
  return out;
}

/** spread the result of sampled faces to their unsampled neighbours (nearest sample wins) */
function spreadToNeighbours(mesh, region, sampled, flagged) {
  if (sampled.length === region.length) return flagged;
  const inRegion = new Uint8Array(mesh.nf);
  for (const f of region) inRegion[f] = 1;
  const label = new Int8Array(mesh.nf).fill(-1);
  const isFlag = new Set(flagged);
  const queue = [];
  for (const f of sampled) { label[f] = isFlag.has(f) ? 1 : 0; queue.push(f); }
  for (let qi = 0; qi < queue.length; qi++) {
    const f = queue[qi];
    for (let i = mesh.faceLinkStart[f]; i < mesh.faceLinkStart[f + 1]; i++) {
      const g = mesh.other(mesh.faceLinks[i], f);
      if (!inRegion[g] || label[g] !== -1) continue;
      label[g] = label[f];
      queue.push(g);
    }
  }
  return region.filter((f) => label[f] === 1);
}

/**
 * Collisions of one joint when piece A slides off along -axis.
 * Only faces near the border are tested (that is where draped parts hook onto the body).
 */
export function jointInterference(mesh, sel, axis, joint, compA, compB, near, maxRays) {
  const collider = Collider.for(mesh);
  const A = near.A.filter((f) => compA[f] === joint.aComp);
  const B = near.B.filter((f) => compB[f] === joint.bComp);
  const sA = sampleEvery(A, maxRays), sB = sampleEvery(B, maxRays);
  const away = [-axis[0], -axis[1], -axis[2]];
  const blockedS = collider.firstHits(sA, away, (g) => !sel[g] && compB[g] === joint.bComp);
  const blockingS = collider.firstHits(sB, axis, (g) => sel[g] && compA[g] === joint.aComp);
  const areaA = areaOf(mesh, sA), areaB = areaOf(mesh, sB);
  return {
    A, B, sA, sB, blockedS, blockingS,
    frac: (areaOf(mesh, blockedS) / (areaA || 1)) + (areaOf(mesh, blockingS) / (areaB || 1)),
  };
}

Collider.prototype.firstHits = function firstHits(faces, dir, isTarget) {
  const { mesh, bvh, ray } = this;
  const C = mesh.faceCenter, N = mesh.faceNormal;
  const eps = mesh.avgEdgeLen * 0.05 + 1e-4;
  const out = [];
  ray.direction.set(dir[0], dir[1], dir[2]);
  for (const f of faces) {
    // only faces looking along the ray lead the sweep (others are behind their own solid)
    if (N[3 * f] * dir[0] + N[3 * f + 1] * dir[1] + N[3 * f + 2] * dir[2] < 0.02) continue;
    ray.origin.set(C[3 * f] + dir[0] * eps, C[3 * f + 1] + dir[1] * eps, C[3 * f + 2] + dir[2] * eps);
    const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
    if (hit && hit.faceIndex !== f && isTarget(hit.faceIndex)) out.push(f);
  }
  return out;
};

/** best slide axis for a joint: fewest collisions, loops projecting as simple polygons */
export function chooseAxis(mesh, sel, joint, compA, compB, loopsPos, near) {
  const { candidates, natural } = candidateAxes(loopsPos, 16);
  const pts = loopsPos.map((P) => decimateLoop(P, 160));
  const frames = loopsPos.map((P) => loopFrame(P));
  const loopArea = frames.map((f) => f.area);
  const tol = frames.map((f) => Math.max(mesh.avgEdgeLen * 3, f.perimeter * 0.01));
  const totalLoopArea = loopArea.reduce((a, b) => a + b, 0) || 1;
  const dirs = [natural, ...candidates.map((c) => c.axis), ...directionsAround(natural, (85 * Math.PI) / 180, 28), ...sphereDirections(18)];
  let best = null;
  for (const d of dirs) {
    // share of the loop area that cannot be closed by a sliding surface along d
    let bad = 0;
    pts.forEach((p, i) => { const r = projectLoop(p, d, { tolerance: tol[i] }); if (!r.simple || r.area <= 0) bad += loopArea[i]; });
    const loopPenalty = bad / totalLoopArea;
    if (best && loopPenalty * 0.5 > best.score) continue;
    const it = jointInterference(mesh, sel, d, joint, compA, compB, near, 500);
    const score = it.frac + loopPenalty * 0.5 + (1 - dot(d, natural)) * 0.02;
    if (!best || score < best.score) best = { axis: d, score, frac: it.frac, loopPenalty };
  }
  return best;
}

/**
 * Plan every joint of a cut: slide axis, optional border correction, sliding cut surfaces.
 * @returns {{sel, caps, joints, moved:Uint32Array, blocked:Uint32Array, warnings:string[]}}
 */
export function planAssembly(mesh, selIn, opts = {}) {
  const fix = opts.fix !== false;
  const log = opts.log || (() => {});
  const sel = selIn.slice();
  cleanFaceMask(mesh, sel);
  const start = sel.slice();
  const warnings = [];
  const radius = opts.radius ?? Math.max(mesh.avgEdgeLen * 20, mesh.bounds.diag * 0.12);
  let loops = boundaryLoops(mesh, sel);
  if (!loops.length) return { sel, caps: [], joints: [], moved: new Uint32Array(0), blocked: new Uint32Array(0), warnings };
  let { groups, compA, compB } = groupLoops(mesh, sel, loops);
  let near = borderNeighbourhood(mesh, sel, radius, 200000);
  const axisByKey = new Map();
  let selArea = 0;
  for (let f = 0; f < mesh.nf; f++) if (sel[f]) selArea += mesh.faceArea[f];
  // biggest joints first
  const loopArea = (g) => g.loops.reduce((a, i) => a + loopFrame(loopPositions(mesh, loops[i])).area, 0);
  groups.sort((a, b) => loopArea(b) - loopArea(a));
  for (const g of groups) {
    const P = g.loops.map((i) => loopPositions(mesh, loops[i]));
    const ch = chooseAxis(mesh, sel, g, compA, compB, P, near);
    log(`joint ${g.key}: loops ${g.loops.length}, axis ${ch.axis.map((x) => x.toFixed(2))}, collisions ${(100 * ch.frac).toFixed(1)}%, loop penalty ${ch.loopPenalty.toFixed(2)}`);
    axisByKey.set(g.bComp, ch.axis);
    if (!fix) continue;
    // peel: move rims attached to the border (A faces that hit B, or B faces inside A's
    // path) to the other piece, keeping a step only if it really reduces the collisions
    let movedArea = 0;
    let it = jointInterference(mesh, sel, ch.axis, g, compA, compB, near, 15000);
    for (let iter = 0; iter < 5 && it.frac >= 0.004; iter++) {
      const blockedA = borderClusters(mesh, sel, spreadToNeighbours(mesh, it.A, it.sA, it.blockedS), 1);
      const blockingB = borderClusters(mesh, sel, spreadToNeighbours(mesh, it.B, it.sB, it.blockingS), 0);
      const options = [
        { faces: blockedA, to: 0, area: areaOf(mesh, blockedA) },
        { faces: blockingB, to: 1, area: areaOf(mesh, blockingB) },
      ].filter((o) => o.faces.length).sort((a, b) => a.area - b.area);
      log(`  iter ${iter}: collisions ${(100 * it.frac).toFixed(1)}%, border rims A ${blockedA.length} / B ${blockingB.length}`);
      let improved = false;
      for (const o of options) {
        if (movedArea + o.area > selArea * 0.4) continue;
        const trial = sel.slice();
        for (const f of o.faces) trial[f] = o.to;
        cleanFaceMask(mesh, trial);
        const reg = groupLoops(mesh, trial, boundaryLoops(mesh, trial));
        const same = reg.groups.find((x) => x.bComp === g.bComp) || reg.groups[0];
        if (!same) continue;
        const nearT = borderNeighbourhood(mesh, trial, radius, 200000);
        const itT = jointInterference(mesh, trial, ch.axis, same, reg.compA, reg.compB, nearT, 15000);
        if (itT.frac < it.frac * 0.9) {
          sel.set(trial);
          movedArea += o.area;
          g.aComp = same.aComp; g.bComp = same.bComp;
          compA = reg.compA; compB = reg.compB; near = nearT; it = itT;
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }
    axisByKey.set(g.bComp, ch.axis);
  }
  // final joints and sliding cut surfaces
  loops = boundaryLoops(mesh, sel);
  ({ groups, compA, compB } = groupLoops(mesh, sel, loops));
  near = borderNeighbourhood(mesh, sel, radius, 200000);
  const joints = [];
  const loopJoint = new Map();
  const blocked = [];
  groups.forEach((g, j) => {
    let axis = axisByKey.get(g.bComp);
    if (!axis) axis = chooseAxis(mesh, sel, g, compA, compB, g.loops.map((i) => loopPositions(mesh, loops[i])), near).axis;
    const it = jointInterference(mesh, sel, axis, g, compA, compB, near, 15000);
    log(`final joint ${g.key}: axis ${axis.map((x) => x.toFixed(2))} from ${axisByKey.get(g.bComp) ? 'plan' : 'new choice'}, collisions ${(100 * it.frac).toFixed(1)}%`);
    const bl = spreadToNeighbours(mesh, it.A, it.sA, it.blockedS).concat(spreadToNeighbours(mesh, it.B, it.sB, it.blockingS));
    for (const f of bl) blocked.push(f);
    for (const i of g.loops) loopJoint.set(i, j);
    joints.push({ axis, aComp: g.aComp, bComp: g.bComp, loops: g.loops.length, collisions: it.frac, sliding: true });
  });
  const caps = computeCaps(mesh, sel, {
    loops,
    build: (P, li) => {
      const j = loopJoint.get(li);
      const axis = joints[j]?.axis;
      if (!axis) return null;
      const fr = loopFrame(P);
      const cap = buildHeightCap(P, axis, mesh.avgEdgeLen * 1.5, Math.max(mesh.avgEdgeLen * 3, fr.perimeter * 0.01));
      if (!cap) { joints[j].sliding = false; return null; }
      cap.axis = axis;
      cap.joint = j;
      return cap;
    },
  });
  for (const c of caps) if (c.joint < 0) c.joint = loopJoint.get(c.loopIndex) ?? -1;
  for (const jt of joints) {
    if (jt.collisions > 0.015) warnings.push('Alcune zone (in rosso) urtano ancora durante il montaggio: valuta di correggerle col pennello o di tagliare a piano.');
  }
  const moved = [];
  for (let f = 0; f < mesh.nf; f++) if (start[f] !== sel[f]) moved.push(f);
  return { sel, caps, joints, moved: Uint32Array.from(moved), blocked: Uint32Array.from(new Set(blocked)), warnings: [...new Set(warnings)] };
}
