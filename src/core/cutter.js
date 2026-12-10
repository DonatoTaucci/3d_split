// High-level cut pipeline used by the UI: plane fitting, previews and final split.
import { boundaryLoops, loopFrame, computeCaps, splitByMask } from './split.js';
import * as csg from './csg.js';
import { autoConnectorSpec, availableDepths, describeSpec, footprintDepths, pegRoom } from './autoconnect.js';
import { planAssembly } from './assembly.js';
import { cleanCut, gapPiece } from './cleancut.js';
import { textCrossSection, textAspect } from './digits.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function selectionCentroid(mesh, sel) {
  let x = 0, y = 0, z = 0, a = 0;
  for (let f = 0; f < mesh.nf; f++) {
    if (!sel[f]) continue;
    const w = mesh.faceArea[f];
    x += mesh.faceCenter[3 * f] * w; y += mesh.faceCenter[3 * f + 1] * w; z += mesh.faceCenter[3 * f + 2] * w;
    a += w;
  }
  return a > 0 ? [x / a, y / a, z / a] : null;
}

/** Best-fit plane through the (largest) boundary loop of the selection, normal towards the selection. */
export function fitPlaneToSelection(mesh, sel) {
  const c = selectionCentroid(mesh, sel);
  const loops = boundaryLoops(mesh, sel);
  if (!c) return null;
  if (!loops.length) return { normal: [0, 1, 0], origin: c, loops: 0 };
  let best = null;
  for (const loop of loops) {
    const P = new Float64Array(loop.length * 3);
    for (let i = 0; i < loop.length; i++) for (let k = 0; k < 3; k++) P[3 * i + k] = mesh.pos[3 * loop[i] + k];
    const fr = loopFrame(P);
    // the main attachment encloses the largest area (a strand touching the body is long but thin)
    if (!best || fr.area > best.area) best = fr;
  }
  let n = best.normal;
  const d = [c[0] - best.centroid[0], c[1] - best.centroid[1], c[2] - best.centroid[2]];
  if (dot(n, d) < 0) n = [-n[0], -n[1], -n[2]];
  return { normal: n, origin: best.centroid, loops: loops.length };
}

/** Cached Manifold of the original part with face provenance. */
export function originalManifold(part) {
  if (part._manifold) return part._manifold;
  const w = csg.getW();
  const id = w.Manifold.reserveIDs(1);
  const faceID = new Uint32Array(part.mesh.nf);
  for (let i = 0; i < faceID.length; i++) faceID[i] = i;
  const man = csg.toManifold(part.mesh, { faceID, originalID: id });
  part._manifold = { man, id };
  return part._manifold;
}

export function disposePartManifold(part) {
  if (part._manifold) { part._manifold.man.delete(); part._manifold = null; }
}

/**
 * Clean natural-border cut of a part (see cleancut.js): exact pieces A / B with identical mating
 * faces, plus the joints read back from the cut surface. Throws when the mesh is not a closed solid.
 */
export function cleanCutFor(part, sel, opts = {}) {
  const { man, id } = originalManifold(part);
  return cleanCut(part.mesh, man, id, sel, opts);
}

export function disposeCleanCut(cut) {
  if (!cut) return;
  cut.A?.delete(); cut.B?.delete();
  cut.A = cut.B = null;
  cut.field = null;
}

function footprintFromSection(sec, depth) {
  const w = csg.getW();
  const { u, v, n } = sec.basis;
  const o = sec.origin;
  // inset slightly so the tongue never shares surface with the outside of the model
  const inner = sec.cs.offset(-0.3, 'Round');
  const ext = w.Manifold.extrude(inner.isEmpty() ? sec.cs : inner, depth * 2, 0, 0, [1, 1], true);
  inner.delete();
  const T = [u[0], u[1], u[2], 0, v[0], v[1], v[2], 0, n[0], n[1], n[2], 0, o[0], o[1], o[2], 1];
  const fw = ext.transform(T);
  ext.delete();
  return fw;
}

function sectionSpan(polys) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const p of polys) for (const q of p) {
    minx = Math.min(minx, q[0]); maxx = Math.max(maxx, q[0]);
    miny = Math.min(miny, q[1]); maxy = Math.max(maxy, q[1]);
  }
  return Math.hypot(maxx - minx, maxy - miny) || 1;
}

function tooSmall(spec, maxDepth) {
  const m = csg.maxConnectorSize(spec, maxDepth);
  const what = spec.type === 'dovetail' ? 'larghezza' : spec.type === 'peg-square' ? 'lato' : 'diametro';
  return m >= 1
    ? `Sezione troppo stretta per questo connettore: ${what} massimo ≈ ${m.toFixed(1)} mm (spessore utile ${(maxDepth * 2).toFixed(1)} mm).`
    : `Sezione troppo stretta per un connettore (spessore utile ${(maxDepth * 2).toFixed(1)} mm): incolla i pezzi o scegli un altro taglio.`;
}

function outlineFromSection(sec, res) {
  const polys = sec.cs.toPolygons().map((p) => p.map((q) => [q[0] ?? q.x, q[1] ?? q.y]));
  const { u, v } = sec.basis;
  const o = sec.origin;
  for (const p of polys) {
    res.outline.push(p.map((q) => [o[0] + u[0] * q[0] + v[0] * q[1], o[1] + u[1] * q[0] + v[1] * q[1], o[2] + u[2] * q[0] + v[2] * q[1]]));
  }
}

/**
 * Decide the connector spec for a section: automatic sizing (spec.auto) or the user's
 * values, with a warning when a manual hole would go through the other piece.
 * @param toWorld (x,y) -> 3D point on the cut surface; axis: unit vector from A into B
 * @returns spec to use, or null (res.warning explains why)
 */
function decideSpec(ctx, cs, toWorld, axis) {
  const r = { placements: [], outline: [], warning: null };
  const spec = resolveSpec(ctx, r, cs, toWorld, axis);
  return { spec, note: r.note, warning: r.warning, maxDepth: r.maxDepth, depths: r.depths, auto: r.spec };
}

function resolveSpec(ctx, res, cs, toWorld, axis) {
  const spec = ctx.spec;
  const mesh = ctx.part.mesh;
  const stats = csg.sectionStats(cs);
  res.maxDepth = stats.maxDepth;
  if (stats.maxDepth <= 0) { res.warning = 'Sezione di taglio vuota.'; return null; }
  const p3 = toWorld(stats.deepest[0], stats.deepest[1]);
  const radius = Math.max(stats.maxDepth * 0.35, mesh.avgEdgeLen * 2, spec.auto ? 0 : spec.diameter / 2 + spec.tolerance);
  const depths = availableDepths(mesh, p3, axis, radius);
  res.depths = depths;
  if (!spec.auto) {
    const tol = spec.tolerance;
    if (spec.type === 'magnet') {
      const both = Math.min(depths.A, depths.B);
      if (spec.length + tol + 0.4 > both) res.note = `Attenzione: la sede del magnete (${(spec.length + tol).toFixed(1)} mm) è più profonda dello spessore disponibile (${both.toFixed(1)} mm).`;
    } else if (spec.type === 'dovetail') {
      const female = spec.maleOn === 'B' ? depths.A : depths.B;
      if (spec.length + tol + 0.4 > female) res.note = `Attenzione: la sede (${(spec.length + tol).toFixed(1)} mm) rischia di bucare il pezzo, spesso solo ${female.toFixed(1)} mm in quel punto.`;
    }
    // pegs: fitDepths() shortens or moves them under their real footprint
    return spec;
  }
  const r = autoConnectorSpec(spec, stats, depths, cs);
  if (r.unfit) { res.warning = r.unfit; return null; }
  res.spec = r.spec;
  res.note = [describeSpec(r.spec), r.note].filter(Boolean).join(' · ');
  return r.spec;
}

function placeOnSection(sec, spec, res) {
  const pc = csg.placeConnectors(sec.cs, spec.type === 'dovetail' ? 1 : spec.count, csg.connectorClearance(spec));
  const slide = spec.type === 'dovetail' ? csg.sectionPrincipalAxis(pc.polys) : null;
  res.placements = csg.planarPlacements(pc.points, sec.basis, sec.origin, slide);
  res.span = sectionSpan(pc.polys);
  res.maxDepth = pc.maxDepth;
  if (!res.placements.length) res.warning = tooSmall(spec, pc.maxDepth);
}

/**
 * Cheap plane preview: slice the whole solid (no boolean) and keep the section regions
 * that belong to the selected part.
 */
function planePreview(ctx, res) {
  const { part, sel, plane, spec } = ctx;
  const mesh = part.mesh;
  const { man } = originalManifold(part);
  const sec = csg.sliceAtPlane(man, plane, mesh.bounds.diag * 1e-5);
  res.section = sec;
  if (sec.cs.isEmpty()) { res.warning = 'Il piano non taglia il modello.'; return res; }
  if (ctx.onlySelected && sel) {
    const nl = Math.hypot(...plane.normal) || 1;
    const n = plane.normal.map((x) => x / nl);
    const o = plane.origin;
    const band = Math.max(mesh.avgEdgeLen * 4, mesh.bounds.diag * 0.02);
    const { u, v } = sec.basis;
    const pts = [];
    for (let f = 0; f < mesh.nf; f++) {
      if (!sel[f]) continue;
      const dx = mesh.faceCenter[3 * f] - o[0], dy = mesh.faceCenter[3 * f + 1] - o[1], dz = mesh.faceCenter[3 * f + 2] - o[2];
      const h = dx * n[0] + dy * n[1] + dz * n[2];
      if (h <= 0 || h > band) continue;
      pts.push([dx * u[0] + dy * u[1] + dz * u[2], dx * v[0] + dy * v[1] + dz * v[2]]);
    }
    const regions = sec.cs.decompose();
    const kept = [];
    const step = Math.max(1, Math.floor(pts.length / 3000));
    for (const r of regions) {
      const polys = r.toPolygons().map((p) => p.map((q) => [q[0] ?? q.x, q[1] ?? q.y]));
      let hit = false;
      for (let i = 0; i < pts.length && !hit; i += step) hit = csg.pointInPolys(polys, pts[i][0], pts[i][1]);
      if (hit) kept.push(r); else r.delete();
    }
    if (kept.length) {
      const w = csg.getW();
      const merged = kept.length === 1 ? kept[0] : w.CrossSection.union(kept);
      if (kept.length > 1) kept.forEach((r) => r.delete());
      sec.cs.delete();
      sec.cs = merged;
    }
  }
  outlineFromSection(sec, res);
  if (spec && spec.type !== 'none') {
    const use = resolveSpec(ctx, res, sec.cs, planeToWorld(sec), planeAxis(sec));
    if (use) placeOnSection(sec, use, res);
  }
  return res;
}

const planeToWorld = (sec) => (x, y) => {
  const { u, v } = sec.basis, o = sec.origin;
  return [o[0] + u[0] * x + v[0] * y, o[1] + u[1] * x + v[1] * y, o[2] + u[2] * x + v[2] * y];
};
const planeAxis = (sec) => [-sec.basis.n[0], -sec.basis.n[1], -sec.basis.n[2]]; // A (+n side) -> B

/**
 * Compute connector placements (for preview and for the final cut).
 * ctx: {part, sel, method, plane, spec, onlySelected, preview}
 * @returns {{placements, outline: number[][][] (3D polylines), warning?, planeSplit?}}
 */
export function planConnectors(ctx) {
  const res = planConnectorsRaw(ctx);
  fitDepths(ctx, res);
  return res;
}

/**
 * A hole must never come out on the other side of the piece that receives it. The depth was
 * chosen at one point of the section; here every connector is checked under its whole
 * footprint (corners of square pegs included). Too deep: the peg gets shorter; too short
 * that way: peg and hole swap pieces; no room on either side: the connector is left out.
 */
function fitDepths(ctx, res) {
  const base = res.spec || ctx.spec;
  if (!res.placements?.length || !base || (base.type !== 'peg-round' && base.type !== 'peg-square')) return;
  const mesh = ctx.part.mesh;
  const kept = [];
  let shortened = 0, swapped = 0, dropped = 0, minL = Infinity;
  for (const pl of res.placements) {
    const spec = pl.spec || base;
    const tol = spec.tolerance, d = spec.diameter;
    const Lmin = Math.max(1.5, 0.6 * d);
    const dep = footprintDepths(mesh, pl.point, pl.axis, d / 2 + tol + 0.3, spec.type === 'peg-square');
    const maleA = spec.maleOn !== 'B';
    // depths and the hole bottom (L + tol + 0.3) are both measured from the connector point
    // along the axis, so a curved cut surface needs no correction here
    const female = maleA ? dep.B : dep.A;
    const male = maleA ? dep.A : dep.B;
    const fit = Math.min(spec.length, pegRoom(female, tol));
    if (fit >= Lmin) {
      if (fit < spec.length) { pl.spec = { ...spec, length: fit }; shortened++; minL = Math.min(minL, fit); }
      kept.push(pl);
      continue;
    }
    const other = Math.min(spec.length, pegRoom(male, tol));
    if (other >= Lmin) {
      pl.spec = { ...spec, length: other, maleOn: maleA ? 'B' : 'A' };
      swapped++;
      kept.push(pl);
      continue;
    }
    dropped++;
  }
  res.placements = kept;
  const notes = [];
  // one length for every connector: show it in the summary instead of the planned one
  const lens = new Set(kept.map((p) => (p.spec || base).length));
  if (shortened && res.spec && lens.size === 1 && kept.every((p) => (p.spec || base).maleOn === res.spec.maleOn)) {
    const before = describeSpec(res.spec);
    res.spec = { ...res.spec, length: [...lens][0] };
    if (res.note?.startsWith(before)) res.note = describeSpec(res.spec) + res.note.slice(before.length);
    notes.push('perno più corto per non bucare il pezzo sottile');
  } else if (shortened) {
    notes.push(`${shortened > 1 ? `${shortened} perni accorciati` : 'perno accorciato'} a ${minL} mm per non bucare il pezzo sottile`);
  }
  if (swapped) notes.push(`${swapped > 1 ? `${swapped} perni spostati` : 'perno spostato'} sull'altro pezzo: quello scelto per il foro è troppo sottile`);
  if (dropped) notes.push(`${dropped > 1 ? `${dropped} connettori tolti` : 'un connettore tolto'}: lì tutti e due i pezzi sono troppo sottili per un foro`);
  if (notes.length) res.note = [res.note, ...notes].filter(Boolean).join(' · ');
  if (!kept.length && !res.warning) res.warning = 'Nessun perno: i pezzi sono troppo sottili per un foro senza bucarli. Incolla i pezzi o usa un taglio più spesso.';
}

function planConnectorsRaw(ctx) {
  const { part, sel, method, plane, spec } = ctx;
  const mesh = part.mesh;
  const res = { placements: [], outline: [], warning: null };
  if (method === 'membrane' && ctx.cut) return planOnCleanCut(ctx, res);
  if (method === 'membrane') {
    let caps;
    if (ctx.assembly !== false) {
      // slide axis per joint, border corrected for assembly, sliding cut surfaces
      res.asm = ctx.asm || planAssembly(mesh, sel, { fix: ctx.fixBorder !== false });
      if (!ctx.asm) ctx.asm = res.asm;
      res.sel = res.asm.sel;
      caps = res.asm.caps;
    } else {
      caps = ctx.caps || computeCaps(mesh, sel);
      res.sel = sel;
    }
    res.caps = caps;
    if (!caps.length) { res.warning = 'La selezione non ha un bordo da tagliare (è un corpo intero?).'; return res; }
    for (const c of caps) {
      const P = c.loopPositions, line = [];
      for (let i = 0; i < P.length; i += 3) line.push([P[i], P[i + 1], P[i + 2]]);
      res.outline.push(line);
    }
    if (!spec || spec.type === 'none') return res;
    if (spec.type === 'dovetail') { res.warning = 'La coda di rondine richiede il taglio a piano.'; return res; }
    if (res.asm) return placeOnJoints(ctx, res);
    // several cut loops (e.g. hair touching the body): use the one with the most room
    let bestCap = null, bestDepth = -1;
    for (const cap of caps.slice(0, 8)) {
      if (cap.loopPositions.length < 9) continue;
      const sec = csg.capSection(cap);
      const st = csg.sectionStats(sec.cs);
      sec.cs.delete();
      if (st.maxDepth > bestDepth) { bestDepth = st.maxDepth; bestCap = cap; }
    }
    if (!bestCap) { res.warning = 'Sezione di taglio troppo piccola.'; return res; }
    const sec = csg.capSection(bestCap);
    const use = resolveSpec(ctx, res, sec.cs, sec.lift, sec.basis.n);
    sec.cs.delete();
    if (!use) return res;
    const mp = csg.membranePlacements(bestCap, use);
    res.placements = mp.placements;
    res.maxDepth = mp.maxDepth;
    if (!res.placements.length) res.warning = tooSmall(use, res.maxDepth);
    return res;
  }
  if (ctx.preview) return planePreview(ctx, res);
  // plane (exact)
  const { man, id } = originalManifold(part);
  const ps = csg.planeSplit(man, plane, ctx.onlySelected ? sel : null, id, mesh.faceArea, { diag: mesh.bounds.diag });
  res.planeSplit = ps;
  if (ps.error || !ps.A || !ps.B) { res.warning = ps.error || 'Il piano non taglia il modello.'; return res; }
  // the split may have nudged the plane slightly to avoid coplanar faces
  const nl = Math.hypot(...plane.normal) || 1;
  const nn = plane.normal.map((x) => x / nl);
  const eff = { normal: nn, origin: plane.origin.map((x, i) => x + nn[i] * (ps.offset || 0)) };
  const sec = csg.sectionOnPlane(ps.A, eff);
  res.section = sec;
  outlineFromSection(sec, res);
  if (!spec || spec.type === 'none') return res;
  const use = resolveSpec(ctx, res, sec.cs, planeToWorld(sec), planeAxis(sec));
  if (use) placeOnSection(sec, use, res);
  return res;
}

/** connectors on the clean cut (ctx.cut, from cleanCutFor) */
function planOnCleanCut(ctx, res) {
  const { cut, spec } = ctx;
  res.caps = cut.caps;
  res.joints = cut.joints;
  res.sel = ctx.sel;
  res.clean = true;
  for (const c of cut.caps) {
    for (const P of [c.loopPositions, ...(c.holes || [])]) {
      const line = [];
      for (let i = 0; i < P.length; i += 3) line.push([P[i], P[i + 1], P[i + 2]]);
      res.outline.push(line);
    }
  }
  if (!cut.caps.length) { res.warning = 'La selezione non ha un bordo da tagliare (è un corpo intero?).'; return res; }
  if (!spec || spec.type === 'none') return res;
  if (spec.type === 'dovetail') { res.warning = 'La coda di rondine richiede il taglio a piano.'; return res; }
  return placeOnJoints(ctx, res);
}

/**
 * Connectors on every sliding cut surface of every joint, all parallel to the joint's
 * slide axis (so the piece can actually be pushed on), each sized for its own section.
 */
function placeOnJoints(ctx, res) {
  const { caps } = res;
  const joints = res.joints || res.asm.joints;
  const notes = [];
  let mainSpec = null, mainArea = -1, tooSmallDepth = 0;
  joints.forEach((jt, j) => {
    const jc = caps.filter((c) => c.joint === j && c.sliding).sort((a, b) => b.area - a.area).slice(0, 8);
    let placed = 0;
    for (const cap of jc) {
      const sec = csg.capSection(cap);
      const d = decideSpec(ctx, sec.cs, sec.lift, sec.basis.n);
      sec.cs.delete();
      if (!d.spec) { tooSmallDepth = Math.max(tooSmallDepth, d.maxDepth || 0); continue; }
      const mp = csg.membranePlacements(cap, d.spec);
      if (!mp.placements.length) { tooSmallDepth = Math.max(tooSmallDepth, mp.maxDepth || 0); continue; }
      for (const pl of mp.placements) { pl.spec = d.spec; pl.joint = j; res.placements.push(pl); }
      placed += mp.placements.length;
      if (cap.area > mainArea) { mainArea = cap.area; mainSpec = d.spec; res.note = d.note; res.maxDepth = d.maxDepth; }
    }
    const name = joints.length > 1 ? `giunto ${j + 1}: ` : '';
    if (!placed && jc.length) notes.push(`${name}sezione troppo stretta per un connettore`);
    if (!jc.length) notes.push(`${name}il pezzo non si infila in linea retta, quindi niente perno: va incollato`);
  });
  if (mainSpec && ctx.spec.auto) res.spec = mainSpec;
  if (res.placements.length) {
    const n = res.placements.length;
    const extra = n > (mainSpec?.count || 1) ? ` (in totale ${n} connettori su ${new Set(res.placements.map((p) => p.joint)).size} giunti)` : '';
    res.note = (res.note || describeSpec(mainSpec)) + extra;
  } else if (!res.warning) {
    res.warning = tooSmallDepth > 0 ? tooSmall(ctx.spec, tooSmallDepth)
      : notes.length ? `Nessun connettore: ${notes.join('; ')}.` : 'Nessuna superficie di taglio adatta ai connettori.';
  }
  if (notes.length && res.placements.length) res.note += ` · ${notes.join('; ')}`;
  return res;
}

// ---------------------------------------------------------------------------
// Engraved joint numbers
// ---------------------------------------------------------------------------

const ENGRAVE_DEPTH = 0.6;

/**
 * Find a spot for the label on a section (2D) away from its border and from the connectors.
 * @returns {{point2D:number[], height:number}|null}
 */
function labelSpot(cs, connectors2D, connectorR, text) {
  const asp = textAspect(text);
  const pc = csg.placeConnectors(cs, 1, 0);
  const H0 = Math.min(8, Math.max(2.5, pc.maxDepth * 0.5));
  for (let H = H0; H >= 2.5; H *= 0.8) {
    const half = (Math.hypot(H * asp, H) / 2) * 1.05;
    const free = (x, y) => connectors2D.every(([cx, cy]) => Math.hypot(cx - x, cy - y) >= connectorR + half + 0.8);
    // candidate centres: admissible grid samples of the section
    const grid = csg.placeConnectors(cs, 6, half + 0.8);
    const cands = [...grid.points, ...(pc.points.length ? [pc.points[0]] : [])];
    let best = null, bd = -1;
    for (const [x, y] of cands) {
      if (!free(x, y)) continue;
      const dm = connectors2D.length ? Math.min(...connectors2D.map(([cx, cy]) => Math.hypot(cx - x, cy - y))) : 1e9;
      if (dm > bd) { bd = dm; best = [x, y]; }
    }
    if (best) return { point2D: best, height: H };
  }
  return null;
}

/** engraving tools (one per piece) for a label on a section, or null */
function engraveTools(text, sec, connectors3D, connectorR, up, heightAt, mesh) {
  const { u, v, n } = sec.basis; // n: A -> B
  const o = sec.origin;
  const c2 = connectors3D.map((p) => { const d = [p[0] - o[0], p[1] - o[1], p[2] - o[2]]; return [d[0] * u[0] + d[1] * u[1] + d[2] * u[2], d[0] * v[0] + d[1] * v[1] + d[2] * v[2]]; });
  const spot = labelSpot(sec.cs, c2, connectorR, text);
  if (!spot) return null;
  const [x, y] = spot.point2D;
  const H = spot.height;
  const half = (Math.hypot(H * textAspect(text), H) / 2) * 1.05;
  let h0 = heightAt ? heightAt(x, y) : 0, hmin = 0, hmax = 0;
  if (heightAt) {
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const hh = heightAt(x + half * Math.cos(a), y + half * Math.sin(a)) - h0;
      hmin = Math.min(hmin, hh); hmax = Math.max(hmax, hh);
    }
  }
  const P = [o[0] + u[0] * x + v[0] * y + n[0] * h0, o[1] + u[1] * x + v[1] * y + n[1] * h0, o[2] + u[2] * x + v[2] * y + n[2] * h0];
  // both pieces need some material behind the number
  const depths = availableDepths(mesh, P, n, half);
  if (Math.min(depths.A, depths.B) < ENGRAVE_DEPTH + 0.8 + Math.max(-hmin, hmax)) return null;
  const w = csg.getW();
  const cs = textCrossSection(text, H);
  if (!cs) return null;
  const make = (normal, lo, hi) => {
    // readable from outside the face: right = up x normal
    let upv = [up[0], up[1], up[2]];
    const dn = upv[0] * normal[0] + upv[1] * normal[1] + upv[2] * normal[2];
    upv = [upv[0] - normal[0] * dn, upv[1] - normal[1] * dn, upv[2] - normal[2] * dn];
    if (Math.hypot(...upv) < 0.2) upv = [v[0], v[1], v[2]];
    const l = Math.hypot(...upv);
    upv = upv.map((t) => t / l);
    const right = [upv[1] * normal[2] - upv[2] * normal[1], upv[2] * normal[0] - upv[0] * normal[2], upv[0] * normal[1] - upv[1] * normal[0]];
    const ext = w.Manifold.extrude(cs, hi - lo).translate([0, 0, lo]);
    const T = [right[0], right[1], right[2], 0, upv[0], upv[1], upv[2], 0, normal[0], normal[1], normal[2], 0, P[0], P[1], P[2], 1];
    const t = ext.transform(T);
    ext.delete();
    return t;
  };
  // A's cut face looks along +n, B's along -n; heights are measured along +n
  const toolA = make(n, hmin - ENGRAVE_DEPTH, hmax + 0.4);
  const toolB = make([-n[0], -n[1], -n[2]], -hmax - ENGRAVE_DEPTH, -hmin + 0.4);
  cs.delete();
  return { toolA, toolB, height: H };
}

/** engrave `text` on each joint's main cut surface (both pieces) */
function engraveJoints(ctx, A, B, plan) {
  const text = String(ctx.label);
  const up = ctx.up || [0, 0, 1];
  const mesh = ctx.part.mesh;
  let a = A, b = B, done = 0;
  const sections = [];
  const joints = plan.joints || plan.asm?.joints;
  if (joints) {
    joints.forEach((jt, j) => {
      // the number does not need a sliding surface: prefer one, else the largest cut surface
      const cap = plan.caps.filter((c) => c.joint === j).sort((x, y) => (y.sliding - x.sliding) || (y.area - x.area))[0];
      if (cap) sections.push({ sec: csg.capSection(cap), joint: j, own: true });
    });
  } else if (plan.caps?.length) {
    sections.push({ sec: csg.capSection(plan.caps[0]), joint: -1, own: true });
  } else if (plan.section) {
    sections.push({ sec: plan.section, joint: -1, own: false });
  }
  for (const s of sections) {
    const pls = plan.placements.filter((p) => s.joint < 0 || p.joint === s.joint);
    const r = Math.max(0, ...pls.map((p) => (p.spec || ctx.spec).diameter / 2 + (p.spec || ctx.spec).tolerance));
    const tools = engraveTools(text, s.sec, pls.map((p) => p.point), r, up, s.sec.heightAt, mesh);
    if (s.own) s.sec.cs.delete();
    if (!tools) continue;
    const a2 = a.subtract(tools.toolA), b2 = b.subtract(tools.toolB);
    a.delete(); b.delete();
    a = a2; b = b2;
    tools.toolA.delete(); tools.toolB.delete();
    done++;
  }
  return { A: a, B: b, engraved: done };
}

export function disposePlan(plan) {
  if (!plan) return;
  if (plan.planeSplit) { plan.planeSplit.A?.delete(); plan.planeSplit.B?.delete(); plan.planeSplit = null; }
  if (plan.section) { plan.section.cs.delete(); plan.section = null; }
}

/** final pieces of a clean cut: connectors and numbers on the exact pieces */
function cutOnCleanCut(ctx, warnings, useConn, engrave) {
  const { spec, cut } = ctx;
  const plan = planConnectors({ ...ctx, spec: useConn && spec.type !== 'dovetail' ? spec : { ...spec, type: 'none' } });
  if (spec?.type === 'dovetail') warnings.push('Coda di rondine non disponibile sul bordo naturale: usa il taglio a piano.');
  // (no joint slides at all: the 'glued' summary says it once)
  if (plan.warning && useConn && cut.joints.some((j) => j.sliding)) warnings.push(plan.warning);
  if (cut.asm) warnings.push(...cut.asm.warnings);
  // the cached pieces stay with the caller: work on new handles. With a gap, the selected
  // piece's cut faces move back so the pieces go together without forcing.
  const gap = Math.max(0, ctx.gap || 0);
  let A = (gap > 0 && gapPiece(cut, gap)) || cut.A.translate([0, 0, 0]);
  let B = cut.B.translate([0, 0, 0]);
  const used = plan.spec || spec;
  if (plan.placements.length) {
    // pegs start deeper so they still grow out of the face that moved back
    const pls = gap > 0 ? plan.placements.map((p) => ({ ...p, embed: (p.embed ?? 0) + gap + 0.1 })) : plan.placements;
    const solids = csg.buildConnectorSolids(used, pls);
    const out = csg.applyConnectors(A, B, solids);
    A = out.A; B = out.B;
  }
  let engraved = 0;
  if (engrave) {
    const e = engraveJoints(ctx, A, B, plan);
    A = e.A; B = e.B; engraved = e.engraved;
    if (!engraved) warnings.push('Numero non inciso: la superficie di taglio è troppo piccola o sottile.');
  }
  const glued = cut.joints.filter((j) => !j.sliding).length;
  const r = {
    A: csg.fromManifold(A), B: csg.fromManifold(B), warnings, sel: ctx.sel,
    moved: cut.asm?.moved.length || 0, joints: cut.joints.length, glued,
    placements: plan.placements, spec: plan.placements.length ? used : null, note: plan.note, engraved, clean: true,
  };
  A.delete(); B.delete();
  return r;
}

/**
 * Perform the cut. Returns plain meshes {pos, tri} for A (selected side) and B.
 */
export function performCut(ctx) {
  const { part, method, spec } = ctx;
  const useConn = spec && spec.type !== 'none';
  const warnings = [];
  const engrave = ctx.label !== undefined && ctx.label !== null && ctx.label !== '';
  if (method === 'membrane' && ctx.cut) return cutOnCleanCut(ctx, warnings, useConn, engrave);
  if (method === 'membrane') {
    const plan = planConnectors({ ...ctx, spec: useConn && spec.type !== 'dovetail' ? spec : { ...spec, type: 'none' } });
    if (spec?.type === 'dovetail') warnings.push('Coda di rondine non disponibile sul bordo naturale: usa il taglio a piano.');
    if (!plan.caps.length) throw new Error('La selezione non ha un bordo da tagliare.');
    if (plan.asm) warnings.push(...plan.asm.warnings);
    if (plan.warning && useConn) warnings.push(plan.warning);
    const pieces = splitByMask(part.mesh, plan.sel, plan.caps);
    const result = { warnings, sel: plan.sel, moved: plan.asm?.moved.length || 0, joints: plan.asm?.joints.length || 0 };
    if (!plan.placements.length && !engrave) return { A: pieces.A, B: pieces.B, ...result };
    let A, B;
    try {
      A = csg.toManifold(pieces.A);
      B = csg.toManifold(pieces.B);
    } catch (e) {
      A?.delete();
      warnings.push(e.message + ' Pezzi separati senza connettori.');
      return { A: pieces.A, B: pieces.B, ...result };
    }
    const used = plan.spec || spec;
    if (plan.placements.length) {
      const solids = csg.buildConnectorSolids(used, plan.placements);
      const out = csg.applyConnectors(A, B, solids);
      A = out.A; B = out.B;
    }
    let engraved = 0;
    if (engrave) {
      const e = engraveJoints(ctx, A, B, plan);
      A = e.A; B = e.B; engraved = e.engraved;
      if (!engraved) warnings.push('Numero non inciso: la superficie di taglio è troppo piccola.');
    }
    const r = { A: csg.fromManifold(A), B: csg.fromManifold(B), ...result, placements: plan.placements, spec: plan.placements.length ? used : null, note: plan.note, engraved };
    A.delete(); B.delete();
    return r;
  }
  // plane
  const plan = planConnectors(ctx);
  try {
    if (plan.warning && (!plan.planeSplit || !plan.planeSplit.A || !plan.planeSplit.B)) throw new Error(plan.warning);
    if (plan.warning) warnings.push(plan.warning);
    let { A, B } = plan.planeSplit;
    plan.planeSplit = null;
    const used = plan.spec || spec;
    if (useConn && plan.placements.length) {
      const extra = { span: plan.span };
      const solids = csg.buildConnectorSolids(used, plan.placements, extra);
      if (solids.dovetails.length) {
        const fp = footprintFromSection(plan.section, used.length + 2);
        for (const dv of solids.dovetails) { const t = dv.tongue.intersect(fp); dv.tongue.delete(); dv.tongue = t; }
        fp.delete();
      }
      const out = csg.applyConnectors(A, B, solids, { whole: originalManifold(part).man });
      A = out.A; B = out.B;
    }
    let engraved = 0;
    if (engrave && plan.section) {
      const e = engraveJoints(ctx, A, B, plan);
      A = e.A; B = e.B; engraved = e.engraved;
      if (!engraved) warnings.push('Numero non inciso: la superficie di taglio è troppo piccola.');
    }
    const r = { A: csg.fromManifold(A), B: csg.fromManifold(B), warnings, placements: plan.placements, spec: useConn && plan.placements.length ? used : null, note: plan.note, engraved };
    A.delete(); B.delete();
    return r;
  } finally {
    disposePlan(plan);
  }
}
