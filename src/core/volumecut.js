// Clean "natural border" cut computed in the volume:
//  1. sample a grid around the selected piece (optionally aligned with an insertion axis) and
//     mark which samples are inside the model;
//  2. every sample gets the distances dA / dB to the selected / unselected surface (exact near
//     the surface, propagated through the solid elsewhere) and the value phi = (dB-dA)/(dB+dA):
//     positive on the selected side, zero half way, i.e. right on the border at the surface;
//     samples outside the model and away from it get -1;
//  3. the inside samples away from the surface are smoothed (harmonic), so the cut is a calm
//     surface and not a staircase of voxels;
//  4. with an insertion axis, every column of samples along it must read "A, then B": the
//     cheapest change that makes it so is applied (inside the solid first, the border only if
//     needed), so the piece can be pushed on in a straight line;
//  5. the zero level of the field (marching tetrahedra) is a closed cutter K, and the pieces are
//     A = M ∩ K and B = M − K (exact booleans: both mating faces are the same surface).
import * as THREE from 'three';
import { Collider, basisFor } from './assembly.js';

const IDENTITY = { u: [1, 0, 0], v: [0, 1, 0], w: [0, 0, 1], identity: true };

/** frame whose third axis is `axis` */
export function frameFor(axis) {
  const { u, v, n } = basisFor(axis);
  return { u, v, w: n };
}

function toFrame(pos, F) {
  if (F.identity) return pos;
  const out = new Float32Array(pos.length);
  const { u, v, w } = F;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    out[i] = x * u[0] + y * u[1] + z * u[2];
    out[i + 1] = x * v[0] + y * v[1] + z * v[2];
    out[i + 2] = x * w[0] + y * w[1] + z * w[2];
  }
  return out;
}

const toWorld = (F, x, y, z) => [
  F.u[0] * x + F.v[0] * y + F.w[0] * z,
  F.u[1] * x + F.v[1] * y + F.w[1] * z,
  F.u[2] * x + F.v[2] * y + F.w[2] * z,
];

// ---------------------------------------------------------------------------
// Grid
// ---------------------------------------------------------------------------

function makeGrid(FP, tri, sel, opts) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let f = 0; f < sel.length; f++) {
    if (!sel[f]) continue;
    for (let k = 0; k < 3; k++) {
      const v = tri[3 * f + k];
      for (let c = 0; c < 3; c++) {
        const x = FP[3 * v + c];
        if (x < min[c]) min[c] = x;
        if (x > max[c]) max[c] = x;
      }
    }
  }
  const ext = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  // a flat selection still needs room below it: the cut dives into the solid
  const depth = ext * (opts.minDepth ?? 0.5);
  for (let c = 0; c < 3; c++) {
    const pad = (depth - (max[c] - min[c])) / 2;
    if (pad > 0) { min[c] -= pad; max[c] += pad; }
  }
  const res = opts.resolution ?? 150;
  let h = Math.max(ext / res, opts.minVoxel ?? 0);
  // keep the grid within a memory budget
  const maxSamples = opts.maxSamples ?? 9e6;
  const count = () => [0, 1, 2].map((c) => Math.ceil((max[c] - min[c] + 6 * h) / h) + 1);
  for (;;) {
    const n = count();
    if (n[0] * n[1] * n[2] <= maxSamples) break;
    h *= 1.1;
  }
  const o = [min[0] - 3 * h, min[1] - 3 * h, min[2] - 3 * h];
  const n = count();
  return { o, h, nx: n[0], ny: n[1], nz: n[2], size: n[0] * n[1] * n[2] };
}

/**
 * inside/outside of every sample: one ray per grid row along each of the three grid axes
 * (winding number of the crossings) and a majority vote. A single ray that slips between two
 * triangles or hits a shared edge twice would otherwise flip the rest of its row.
 */
function insideMask(mesh, g, F) {
  const { o, h, nx, ny, nz } = g;
  const n = [nx, ny, nz];
  const votes = new Uint8Array(g.size);
  const bvh = Collider.for(mesh).bvh;
  const N = mesh.faceNormal;
  const ray = new THREE.Ray();
  const axes = [F.u, F.v, F.w];
  const stride = [1, nx, nx * ny];
  // tiny offsets keep rays away from mesh edges and vertices
  const off = [0.0137, 0.0091, 0.0117];
  // the grid only covers the selection: rays start outside the whole model, or a row that
  // begins inside the rest of the model would read inside/outside the wrong way round
  const lead = mesh.bounds.diag + 4 * h;
  for (let a = 0; a < 3; a++) {
    const b = (a + 1) % 3, c = (a + 2) % 3;
    const dir = axes[a];
    ray.direction.set(dir[0], dir[1], dir[2]);
    for (let q = 0; q < n[c]; q++) {
      for (let p = 0; p < n[b]; p++) {
        const local = [0, 0, 0];
        local[a] = o[a] - h - lead;
        local[b] = o[b] + (p + off[b]) * h;
        local[c] = o[c] + (q + off[c]) * h;
        const w = toWorld(F, local[0], local[1], local[2]);
        ray.origin.set(w[0], w[1], w[2]);
        const its = bvh.raycast(ray, THREE.DoubleSide);
        if (!its.length) continue;
        // winding number, not parity: shells of the model that overlap each other (a robe
        // pushed into the body, as scans and generated models often have) stay solid
        const hits = its.map((x) => {
          const f = 3 * x.faceIndex;
          const d = N[f] * dir[0] + N[f + 1] * dir[1] + N[f + 2] * dir[2];
          return { t: x.distance, s: d < 0 ? 1 : -1 };
        }).sort((x, y) => x.t - y.t);
        let wind = 0, hi = 0;
        const base = p * stride[b] + q * stride[c];
        for (let i = 0; i < n[a]; i++) {
          const t = lead + h * (i + 1); // distance from the ray origin
          while (hi < hits.length && hits[hi].t < t) { wind += hits[hi].s; hi++; }
          if (wind !== 0) votes[base + i * stride[a]]++;
        }
      }
    }
  }
  const inside = new Uint8Array(g.size);
  for (let s = 0; s < g.size; s++) if (votes[s] >= 2) inside[s] = 1;
  return inside;
}

// squared distance from point p to triangle abc (Ericson, Real-Time Collision Detection)
function distTri2(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let qx, qy, qz;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz; }
      else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz; }
          else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
              qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz);
            } else {
              const den = 1 / (va + vb + vc);
              const v = vb * den, w = vc * den;
              qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
            }
          }
        }
      }
    }
  }
  const ex = px - qx, ey = py - qy, ez = pz - qz;
  return ex * ex + ey * ey + ez * ez;
}


// ---------------------------------------------------------------------------
// Field
// ---------------------------------------------------------------------------

const FREE = 0, BAND = 1, FAR = 2, BORDER = 3;

/** exact distances to the selected (dA) / unselected (dB) triangles, for samples within r */
function nearDistances(FP, T, sel, g, r) {
  const { o, h, nx, ny, nz } = g;
  const r2 = r * r;
  const dA = new Float32Array(g.size).fill(Infinity);
  const dB = new Float32Array(g.size).fill(Infinity);
  const P = FP;
  const gx1 = o[0] + (nx - 1) * h, gy1 = o[1] + (ny - 1) * h, gz1 = o[2] + (nz - 1) * h;
  const nf = T.length / 3;
  for (let f = 0; f < nf; f++) {
    const a = 3 * T[3 * f], b = 3 * T[3 * f + 1], c = 3 * T[3 * f + 2];
    const minx = Math.min(P[a], P[b], P[c]) - r, maxx = Math.max(P[a], P[b], P[c]) + r;
    if (maxx < o[0] || minx > gx1) continue;
    const miny = Math.min(P[a + 1], P[b + 1], P[c + 1]) - r, maxy = Math.max(P[a + 1], P[b + 1], P[c + 1]) + r;
    if (maxy < o[1] || miny > gy1) continue;
    const minz = Math.min(P[a + 2], P[b + 2], P[c + 2]) - r, maxz = Math.max(P[a + 2], P[b + 2], P[c + 2]) + r;
    if (maxz < o[2] || minz > gz1) continue;
    const i0 = Math.max(0, Math.ceil((minx - o[0]) / h)), i1 = Math.min(nx - 1, Math.floor((maxx - o[0]) / h));
    const j0 = Math.max(0, Math.ceil((miny - o[1]) / h)), j1 = Math.min(ny - 1, Math.floor((maxy - o[1]) / h));
    const k0 = Math.max(0, Math.ceil((minz - o[2]) / h)), k1 = Math.min(nz - 1, Math.floor((maxz - o[2]) / h));
    const arr = sel[f] ? dA : dB;
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const s = i + nx * (j + ny * k);
      const d = distTri2(o[0] + i * h, o[1] + j * h, o[2] + k * h, P[a], P[a + 1], P[a + 2], P[b], P[b + 1], P[b + 2], P[c], P[c + 1], P[c + 2]);
      if (d < r2 && d < arr[s]) arr[s] = d;
    }
  }
  for (let s = 0; s < g.size; s++) {
    if (dA[s] < Infinity) dA[s] = Math.sqrt(dA[s]);
    if (dB[s] < Infinity) dB[s] = Math.sqrt(dB[s]);
  }
  return { dA, dB };
}

/** chamfer distance propagated through the inside samples (two raster sweeps) */
function chamfer(g, D, inside) {
  const { nx, ny, nz, h } = g;
  const back = [], fwd = [];
  for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
    if (!di && !dj && !dk) continue;
    const off = di + nx * (dj + ny * dk), w = h * Math.hypot(di, dj, dk);
    if (dk < 0 || (dk === 0 && (dj < 0 || (dj === 0 && di < 0)))) back.push([off, w]); else fwd.push([off, w]);
  }
  const sweep = (list, k0, k1, step) => {
    const offs = Int32Array.from(list.map((x) => x[0])), ws = Float32Array.from(list.map((x) => x[1]));
    const m = offs.length;
    for (let k = k0; k !== k1; k += step) for (let j = step > 0 ? 1 : ny - 2; step > 0 ? j < ny - 1 : j > 0; j += step) {
      let s = nx * (j + ny * k) + (step > 0 ? 1 : nx - 2);
      for (let i = 1; i < nx - 1; i++, s += step) {
        if (!inside[s]) continue;
        let d = D[s];
        for (let q = 0; q < m; q++) { const c = D[s + offs[q]] + ws[q]; if (c < d) d = c; }
        D[s] = d;
      }
    }
  };
  for (let pass = 0; pass < 2; pass++) {
    sweep(back, 1, nz - 1, 1);
    sweep(fwd, nz - 2, 0, -1);
  }
}

/**
 * The field of a grid in frame F: phi, the kind of every sample (free / band / far / border)
 * and the inside mask.
 */
function buildField(mesh, sel, F, opts) {
  const FP = toFrame(mesh.pos, F);
  const g = makeGrid(FP, mesh.tri, sel, opts);
  g.frame = F;
  const inside = insideMask(mesh, g, F);
  const r = g.h * 1.8; // > sqrt(3) h: no cell holding a FAR sample reaches the model
  const { dA, dB } = nearDistances(FP, mesh.tri, sel, g, r);
  const { nx, ny, nz } = g;
  const kind = new Uint8Array(g.size);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const s = i + nx * (j + ny * k);
    if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) kind[s] = BORDER;
    else if (dA[s] < Infinity || dB[s] < Infinity) kind[s] = BAND;
    else if (!inside[s]) kind[s] = FAR;
  }
  chamfer(g, dA, inside);
  chamfer(g, dB, inside);
  const phi = new Float32Array(g.size);
  for (let s = 0; s < g.size; s++) {
    const kd = kind[s];
    if (kd === FAR || kd === BORDER) { phi[s] = -1; continue; }
    let a = dA[s], b = dB[s];
    if (kd === BAND) { if (a === Infinity) a = r; if (b === Infinity) b = r; }
    if (a === Infinity && b === Infinity) { phi[s] = -1; continue; }
    if (a === Infinity) { phi[s] = -1; continue; }
    if (b === Infinity) { phi[s] = 1; continue; }
    const v = (b - a) / (a + b + 1e-9);
    // never exactly zero: the sign decides the side
    phi[s] = v !== 0 ? v : a <= b ? 1e-6 : -1e-6;
  }
  return { g, phi, kind, inside };
}

/** harmonic smoothing of the free samples (SOR); `req` optionally forces the sign of samples */
function smooth(f, iters, req = null) {
  const { g, phi, kind } = f;
  const { nx, ny, size } = g;
  const sx = 1, sy = nx, sz = nx * ny;
  let n = 0;
  for (let s = 0; s < size; s++) if (kind[s] === FREE) n++;
  if (!n) return;
  const free = new Int32Array(n);
  for (let s = 0, q = 0; s < size; s++) if (kind[s] === FREE) free[q++] = s;
  const w = 1.7;
  for (let it = 0; it < iters; it++) {
    let delta = 0;
    for (let q = 0; q < n; q++) {
      const s = free[q];
      const sum = phi[s + sx] + phi[s - sx] + phi[s + sy] + phi[s - sy] + phi[s + sz] + phi[s - sz];
      let nv = phi[s] + w * (sum / 6 - phi[s]);
      if (nv === 0) nv = 1e-6;
      if (req && req[s] && nv * req[s] < 0) nv = req[s] * 1e-3;
      const d = nv - phi[s];
      if (d > delta) delta = d; else if (-d > delta) delta = -d;
      phi[s] = nv;
    }
    if (delta < 1e-3) break;
  }
}

/**
 * A few relaxation steps of the samples near the surface, among themselves and the solid (not
 * the empty space): the seam follows the selection border without its triangle zig-zag.
 */
function smoothBand(f, iters) {
  const { g, phi, kind } = f;
  const { nx, ny, size } = g;
  const offs = [1, -1, nx, -nx, nx * ny, -nx * ny];
  const band = [];
  for (let s = 0; s < size; s++) if (kind[s] === BAND) band.push(s);
  const next = new Float32Array(band.length);
  for (let it = 0; it < iters; it++) {
    for (let q = 0; q < band.length; q++) {
      const s = band[q];
      let sum = 0, c = 0;
      for (const o of offs) {
        const k = kind[s + o];
        if (k === FREE || k === BAND) { sum += phi[s + o]; c++; }
      }
      let v = c ? phi[s] + 0.6 * (sum / c - phi[s]) : phi[s];
      if (v === 0) v = phi[s] > 0 ? 1e-6 : -1e-6;
      next[q] = v;
    }
    for (let q = 0; q < band.length; q++) phi[band[q]] = next[q];
  }
}

/**
 * Two ways to make a column (entries in order along the axis) read A, then B:
 *  "min": after the first B sample everything is B (bits of A behind B go to B);
 *  "max": before the last A sample everything is A (bits of B in front of A go to A).
 * @returns weighted number of samples that change side, for each way
 */
function columnCosts(sgn, wt, m) {
  let cMin = 0, cMax = 0, seen = false;
  for (let q = 0; q < m; q++) {
    if (sgn[q] <= 0) seen = true;
    else if (seen) cMin += wt[q];
  }
  seen = false;
  for (let q = m - 1; q >= 0; q--) {
    if (sgn[q] > 0) seen = true;
    else if (seen) cMax += wt[q];
  }
  return [cMin, cMax];
}

/**
 * Make the field non-increasing along the frame's third axis (A first, then B) with a running
 * minimum (or maximum, whichever changes less): where the field already is, it stays as it is,
 * so the cut keeps its smooth shape; elsewhere it becomes a wall parallel to the axis.
 * Only the solid and the surface band take part (not the empty space between parts, nor the
 * grid border). keepBorder: columns that would move the border on the surface are left alone.
 */
function enforceMonotone(f, keepBorder, bandWeight = 10, mode = null) {
  const { g, phi, kind } = f;
  const { nx, ny, nz } = g;
  const ks = new Int32Array(nz), sg = new Int8Array(nz), wt = new Float64Array(nz);
  const column = (i, j) => {
    let m = 0;
    for (let k = 1; k < nz - 1; k++) {
      const s = i + nx * (j + ny * k);
      const kd = kind[s];
      if (kd !== FREE && kd !== BAND) continue;
      ks[m] = s; sg[m] = phi[s] > 0 ? 1 : -1; wt[m] = kd === BAND ? bandWeight : 1;
      m++;
    }
    return m;
  };
  let totMin = 0, totMax = 0;
  if (!mode) {
    for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const m = column(i, j);
      if (!m) continue;
      const [a, b] = columnCosts(sg, wt, m);
      totMin += a; totMax += b;
    }
  }
  const useMin = mode ? mode === 'min' : totMin <= totMax;
  let bandA = 0, bandB = 0, movedA = 0, movedB = 0, flipped = 0, skipped = 0;
  for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const m = column(i, j);
    for (let q = 0; q < m; q++) if (kind[ks[q]] === BAND) { if (sg[q] > 0) bandA++; else bandB++; }
    if (!m) continue;
    const [a, b] = columnCosts(sg, wt, m);
    if (!(useMin ? a : b)) continue;
    const vals = new Float32Array(m);
    if (useMin) {
      let r = Infinity;
      for (let q = 0; q < m; q++) { const v = phi[ks[q]]; if (v < r) r = v; vals[q] = r; }
    } else {
      let r = -Infinity;
      for (let q = m - 1; q >= 0; q--) { const v = phi[ks[q]]; if (v > r) r = v; vals[q] = r; }
    }
    let bandMoves = 0;
    for (let q = 0; q < m; q++) if (kind[ks[q]] === BAND && (vals[q] > 0) !== (sg[q] > 0)) bandMoves++;
    if (keepBorder && bandMoves) { skipped++; continue; }
    for (let q = 0; q < m; q++) {
      const s = ks[q];
      if ((vals[q] > 0) !== (sg[q] > 0)) {
        flipped++;
        if (kind[s] === BAND) { if (sg[q] > 0) movedA++; else movedB++; }
      }
      phi[s] = vals[q];
    }
  }
  return { flipped, skipped, mode: useMin ? 'min' : 'max', movedA: bandA ? movedA / bandA : 0, movedB: bandB ? movedB / bandB : 0 };
}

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
 * Insertion axis (A -> B) for the selection: the direction along which the fewest samples
 * (surface samples weigh more) must change side so that every line reads A, then B.
 * Evaluated on a coarse grid.
 */
export function chooseInsertionAxis(mesh, sel, opts = {}) {
  const f = buildField(mesh, sel, IDENTITY, { resolution: opts.coarse ?? 48, maxSamples: 1.5e6 });
  smooth(f, 80);
  const { g, phi, kind, inside } = f;
  const { o, h, nx, ny, nz } = g;
  const bandW = opts.bandWeight ?? 10;
  // material samples: position, sign, weight; mean A -> B direction from the field gradient
  const X = [], Y = [], Z = [], S = [], Wt = [];
  let mean = [0, 0, 0];
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const s = i + nx * (j + ny * k);
    const kd = kind[s];
    if (kd === FAR) continue;
    X.push(o[0] + i * h); Y.push(o[1] + j * h); Z.push(o[2] + k * h);
    S.push(phi[s] > 0 ? 1 : 0);
    Wt.push(kd === BAND ? bandW : 1);
    if (inside[s] && Math.abs(phi[s]) < 0.5) {
      mean[0] -= phi[s + 1] - phi[s - 1];
      mean[1] -= phi[s + nx] - phi[s - nx];
      mean[2] -= phi[s + nx * ny] - phi[s - nx * ny];
    }
  }
  const N = X.length;
  const ml = Math.hypot(...mean);
  mean = ml > 0 ? mean.map((x) => x / ml) : [0, 0, -1];
  let total = 0;
  for (let q = 0; q < N; q++) total += Wt[q];
  const code = new Float64Array(N);
  const sgn = new Int8Array(N), wts = new Float64Array(N);
  const costOf = (d) => {
    const { u, v } = basisFor(d);
    let amin = Infinity, bmin = Infinity, tmin = Infinity, amax = -Infinity, bmax = -Infinity, tmax = -Infinity;
    const A = new Int32Array(N), B = new Int32Array(N), Tq = new Int32Array(N);
    for (let q = 0; q < N; q++) {
      const x = X[q], y = Y[q], z = Z[q];
      A[q] = Math.floor((x * u[0] + y * u[1] + z * u[2]) / h);
      B[q] = Math.floor((x * v[0] + y * v[1] + z * v[2]) / h);
      Tq[q] = Math.round((x * d[0] + y * d[1] + z * d[2]) / h);
      if (A[q] < amin) amin = A[q]; if (A[q] > amax) amax = A[q];
      if (B[q] < bmin) bmin = B[q]; if (B[q] > bmax) bmax = B[q];
      if (Tq[q] < tmin) tmin = Tq[q]; if (Tq[q] > tmax) tmax = Tq[q];
    }
    const nb = bmax - bmin + 1, nt = tmax - tmin + 1;
    for (let q = 0; q < N; q++) {
      const key = (A[q] - amin) * nb + (B[q] - bmin);
      code[q] = ((key * nt + (Tq[q] - tmin)) * 2 + S[q]) * N + q;
    }
    code.sort();
    let cMin = 0, cMax = 0, m = 0, cur = -1;
    const flush = () => { if (m) { const [a, b] = columnCosts(sgn, wts, m); cMin += a; cMax += b; } m = 0; };
    for (let r = 0; r < N; r++) {
      const c = code[r];
      const q = c % N;
      const key = Math.floor(Math.floor(c / N) / 2 / nt);
      if (key !== cur) { flush(); cur = key; }
      sgn[m] = S[q] ? 1 : -1;
      wts[m] = Wt[q];
      m++;
    }
    flush();
    return Math.min(cMin, cMax);
  };
  const cands = [mean, ...sphereDirections(opts.count ?? 150)];
  let best = null;
  for (const d of cands) {
    const c = costOf(d);
    // ties: prefer the natural pull direction
    const score = c + total * 1e-4 * (1 - (d[0] * mean[0] + d[1] * mean[1] + d[2] * mean[2]));
    if (!best || score < best.score) best = { axis: d, cost: c, score };
  }
  return { axis: best.axis, cost: best.cost / (total || 1), mean };
}

// ---------------------------------------------------------------------------
// Marching tetrahedra (Kuhn split of each cube: watertight and manifold)
// ---------------------------------------------------------------------------

const CORNERS = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
const TETS = [[0, 5, 1, 6], [0, 1, 2, 6], [0, 2, 3, 6], [0, 3, 7, 6], [0, 7, 4, 6], [0, 4, 5, 6]];

export function marchingTets(g, phi) {
  const { o, h, nx, ny, nz } = g;
  const F = g.frame || IDENTITY;
  const idx = (i, j, k) => i + nx * (j + ny * k);
  const vmap = new Map();
  const pos = [];
  const tri = [];
  // (values are never exactly zero; the sign of 0 would be "outside")
  const val = (s) => { const v = phi[s]; return v === 0 ? -1e-6 : v; };
  const vert = (a, b) => {
    const key = a < b ? a * g.size + b : b * g.size + a;
    let id = vmap.get(key);
    if (id !== undefined) return id;
    const va = val(a), vb = val(b);
    // a crossing never sits right on a sample: no micro-triangles
    let t = va / (va - vb);
    if (t < 1e-3) t = 1e-3; else if (t > 1 - 1e-3) t = 1 - 1e-3;
    const ai = a % nx, aj = Math.floor(a / nx) % ny, ak = Math.floor(a / (nx * ny));
    const bi = b % nx, bj = Math.floor(b / nx) % ny, bk = Math.floor(b / (nx * ny));
    id = pos.length / 3;
    const p = toWorld(F, o[0] + (ai + (bi - ai) * t) * h, o[1] + (aj + (bj - aj) * t) * h, o[2] + (ak + (bk - ak) * t) * h);
    pos.push(p[0], p[1], p[2]);
    vmap.set(key, id);
    return id;
  };
  const coord = (s) => [s % nx, Math.floor(s / nx) % ny, Math.floor(s / (nx * ny))];
  const emit = (p, q, r, posSamples, negSamples) => {
    // orient so the normal points from inside (phi > 0) to outside; the test is done in grid
    // coordinates mapped to the world (a rotation: orientation is preserved)
    const P = (id) => [pos[3 * id], pos[3 * id + 1], pos[3 * id + 2]];
    const A = P(p), B = P(q), C = P(r);
    const n = [(B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1]), (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]), (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])];
    let ip = [0, 0, 0], ng = [0, 0, 0];
    for (const s of posSamples) { const c = coord(s); ip = [ip[0] + c[0], ip[1] + c[1], ip[2] + c[2]]; }
    for (const s of negSamples) { const c = coord(s); ng = [ng[0] + c[0], ng[1] + c[1], ng[2] + c[2]]; }
    const dg = [ng[0] / negSamples.length - ip[0] / posSamples.length, ng[1] / negSamples.length - ip[1] / posSamples.length, ng[2] / negSamples.length - ip[2] / posSamples.length];
    const d = toWorld(F, dg[0], dg[1], dg[2]);
    if (n[0] * d[0] + n[1] * d[1] + n[2] * d[2] >= 0) tri.push(p, q, r); else tri.push(p, r, q);
  };
  const cs = new Int32Array(8);
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    let any = 0, all = 1;
    for (let c = 0; c < 8; c++) {
      const s = idx(i + CORNERS[c][0], j + CORNERS[c][1], k + CORNERS[c][2]);
      cs[c] = s;
      if (val(s) > 0) any = 1; else all = 0;
    }
    if (!any || all) continue;
    for (const t of TETS) {
      const s = t.map((c) => cs[c]);
      const P = s.filter((x) => val(x) > 0), N = s.filter((x) => val(x) <= 0);
      if (P.length === 0 || P.length === 4) continue;
      if (P.length === 1 || P.length === 3) {
        const [lone, others] = P.length === 1 ? [P[0], N] : [N[0], P];
        const v = others.map((x) => vert(lone, x));
        emit(v[0], v[1], v[2], P, N);
      } else {
        const [p0, p1] = P, [n0, n1] = N;
        const a = vert(p0, n0), b = vert(p0, n1), c = vert(p1, n1), d = vert(p1, n0);
        emit(a, b, c, P, N);
        emit(a, c, d, P, N);
      }
    }
  }
  return { pos: Float32Array.from(pos), tri: Uint32Array.from(tri) };
}

/**
 * Build the cutter K (closed surface) for the selected faces.
 * opts.axis: insertion direction A -> B (the cut is made slidable along it);
 * opts.keepBorder: never move the border on the surface, only the inside of the cut.
 * @returns {{pos, tri, voxel, grid, moved?}}
 */
export function buildCutter(mesh, sel, opts = {}) {
  const F = opts.axis ? frameFor(opts.axis) : IDENTITY;
  const f = buildField(mesh, sel, F, opts);
  smooth(f, opts.iterations ?? 40);
  smoothBand(f, opts.bandIterations ?? 4);
  smooth(f, 10);
  let moved = null;
  if (opts.axis) {
    const m = enforceMonotone(f, !!opts.keepBorder, opts.bandWeight ?? 10);
    // smooth the walls and steps the constraint leaves, then constrain again
    for (let r = 0; r < (opts.rounds ?? 3); r++) {
      smooth(f, 8);
      enforceMonotone(f, !!opts.keepBorder, opts.bandWeight ?? 10, m.mode);
    }
    moved = { samples: m.flipped, fromA: m.movedA, fromB: m.movedB, mode: m.mode, skipped: m.skipped };
  }
  const k = marchingTets(f.g, f.phi);
  return { ...k, voxel: f.g.h, grid: f.g, moved, phi: opts.keepField ? f.phi : undefined, field: opts.debug ? f : undefined };
}

/**
 * The cutter moved inward by about `gap` (mm): the zero level of phi - gap * |grad phi|.
 * Sample by sample the new field is never above the old one, so the new cutter lies inside
 * the old one everywhere (a piece cut with it never touches the other piece, and still slides
 * out the way the old one did).
 */
export function offsetCutter(grid, phi, gap) {
  const { nx, ny, nz, h, size } = grid;
  const sy = nx, sz = nx * ny;
  const psi = new Float32Array(size).fill(-1);
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) {
    let s = 1 + nx * (j + ny * k);
    for (let i = 1; i < nx - 1; i++, s++) {
      const v = phi[s];
      const gx = phi[s + 1] - phi[s - 1], gy = phi[s + sy] - phi[s - sy], gz = phi[s + sz] - phi[s - sz];
      const w = v - (gap * Math.sqrt(gx * gx + gy * gy + gz * gz)) / (2 * h);
      psi[s] = w !== 0 ? w : -1e-6;
    }
  }
  return marchingTets(grid, psi);
}
