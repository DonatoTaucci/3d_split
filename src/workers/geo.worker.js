// Geometry worker: heavy CSG work (manifold-3d) off the UI thread.
import manifoldWasmUrl from 'manifold-3d/manifold.wasm?url';
import { initManifold } from '../core/csg.js';
import { MeshData } from '../core/meshdata.js';
import { planConnectors, disposePlan, performCut, disposePartManifold, cleanCutFor, disposeCleanCut } from '../core/cutter.js';
import { planAssembly } from '../core/assembly.js';
import { buildDemoBust } from '../core/demo.js';

const parts = new Map(); // id -> {pos, tri, mesh?, _manifold?}

function getPart(id) {
  const p = parts.get(id);
  if (!p) throw new Error('Parte non trovata nel worker');
  if (!p.mesh) p.mesh = new MeshData(p.pos, p.tri);
  return p;
}

function slimPlacements(pls) {
  return pls.map((p) => ({ point: p.point, axis: p.axis, slide: p.slide, hmin: p.hmin, hmax: p.hmax, spec: p.spec, joint: p.joint }));
}

function hashMask(m) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < m.length; i++) if (m[i]) h = Math.imul(h ^ i, 16777619) >>> 0;
  return `${m.length}:${h}`;
}

/** assembly plans are expensive (ray casting): cache the last one per part and selection */
function cachedAssembly(p, sel, fix) {
  const key = `${hashMask(sel)}:${fix ? 1 : 0}`;
  if (p._asm && p._asm.key === key) return p._asm.plan;
  const plan = planAssembly(p.mesh, sel, { fix });
  p._asm = { key, plan };
  return plan;
}

/**
 * Clean cuts are the expensive part (volume field + booleans): keep the last one per part, so
 * the final cut reuses the preview's. Returns null when the mesh is not a closed solid.
 */
function cachedClean(p, data) {
  const assembly = data.assembly !== false, fix = data.fixBorder !== false;
  const key = `${hashMask(data.sel)}:${assembly ? 1 : 0}:${fix ? 1 : 0}`;
  if (p._clean && p._clean.key === key) return p._clean.cut;
  dropClean(p);
  let cut = null;
  try {
    cut = cleanCutFor(p, data.sel, { assembly, fixBorder: fix });
  } catch (e) {
    p._clean = { key, cut: null, error: e.message };
    return null;
  }
  p._clean = { key, cut };
  return cut;
}

function dropClean(p) {
  if (p._clean?.cut) disposeCleanCut(p._clean.cut);
  p._clean = null;
}

function cleanSummary(cut) {
  return {
    joints: cut.joints.map((j) => ({ axis: j.axis, sliding: j.sliding, collisions: j.collisions, center: j.center, loops: j.loops })),
    // a glue-only cut follows the selection: what differs is only voxel-size rounding
    moved: cut.glueOnly ? [] : cut.moved, blocked: [], warnings: cut.warnings, clean: true, glueOnly: !!cut.glueOnly,
  };
}

function assemblySummary(plan, asm) {
  if (!asm) return null;
  const joints = asm.joints.map((jt, j) => {
    const cap = plan.caps.filter((c) => c.joint === j).sort((a, b) => b.area - a.area)[0];
    return { axis: jt.axis, sliding: jt.sliding, collisions: jt.collisions, center: cap ? cap.centroid : null, loops: jt.loops };
  });
  return { joints, moved: asm.moved, blocked: asm.blocked, warnings: asm.warnings };
}

self.onmessage = async (e) => {
  const { id, type, data } = e.data;
  try {
    await initManifold(manifoldWasmUrl);
    let result = null;
    const transfer = [];
    switch (type) {
      case 'init':
        result = true;
        break;
      case 'setPart':
        parts.set(data.id, { pos: data.pos, tri: data.tri });
        result = true;
        break;
      case 'dropPart': {
        const p = parts.get(data.id);
        if (p) { dropClean(p); disposePartManifold(p); }
        parts.delete(data.id);
        result = true;
        break;
      }
      case 'plan': {
        const p = getPart(data.partId);
        const cut = data.method === 'membrane' ? cachedClean(p, data) : null;
        if (cut) {
          const plan = planConnectors({ part: p, sel: data.sel, method: 'membrane', spec: data.spec, preview: true, cut });
          result = { outline: plan.outline, placements: slimPlacements(plan.placements), warning: plan.warning, note: plan.note || null, spec: plan.spec || null, maxDepth: plan.maxDepth ?? null, assembly: cleanSummary(cut), clean: true };
          break;
        }
        const useAsm = data.method === 'membrane' && data.assembly !== false;
        const asm = useAsm ? cachedAssembly(p, data.sel, data.fixBorder !== false) : null;
        const plan = planConnectors({ part: p, sel: data.sel, method: data.method, plane: data.plane, spec: data.spec, onlySelected: data.onlySelected, preview: true, assembly: useAsm, asm });
        let warning = plan.warning;
        if (data.method === 'membrane' && p._clean?.error) warning = `Taglio pulito non possibile (${p._clean.error}): verrà usato il taglio semplice.${warning ? ' ' + warning : ''}`;
        result = { outline: plan.outline, placements: slimPlacements(plan.placements), warning, note: plan.note || null, spec: plan.spec || null, maxDepth: plan.maxDepth ?? null, assembly: assemblySummary(plan, asm) };
        disposePlan(plan);
        break;
      }
      case 'cut': {
        const p = getPart(data.partId);
        const cut = data.method === 'membrane' ? cachedClean(p, data) : null;
        if (cut) {
          const res = performCut({ part: p, sel: data.sel, method: 'membrane', spec: data.spec, cut, label: data.label, up: data.up, gap: data.gap });
          result = { A: res.A, B: res.B, warnings: [...cut.warnings, ...res.warnings], spec: res.spec || null, note: res.note || null, engraved: res.engraved || 0, moved: cut.glueOnly ? 0 : cut.moved.length, joints: res.joints || 0, glued: res.glued || 0, clean: true, glueOnly: !!cut.glueOnly };
          transfer.push(res.A.pos.buffer, res.A.tri.buffer, res.B.pos.buffer, res.B.tri.buffer);
          break;
        }
        const fallback = data.method === 'membrane' && p._clean?.error;
        const useAsm = data.method === 'membrane' && data.assembly !== false;
        const asm = useAsm ? cachedAssembly(p, data.sel, data.fixBorder !== false) : null;
        const res = performCut({ part: p, sel: data.sel, method: data.method, plane: data.plane, spec: data.spec, onlySelected: data.onlySelected, assembly: useAsm, asm, label: data.label, up: data.up });
        const warnings = fallback ? [`Taglio pulito non possibile (${fallback}): pezzi separati col metodo semplice. Prova «Ripara mesh» e ripeti.`, ...res.warnings] : res.warnings;
        result = { A: res.A, B: res.B, warnings, spec: res.spec || null, note: res.note || null, engraved: res.engraved || 0, moved: res.moved || 0, joints: res.joints || 0 };
        transfer.push(res.A.pos.buffer, res.A.tri.buffer, res.B.pos.buffer, res.B.tri.buffer);
        break;
      }
      case 'demo': {
        const d = buildDemoBust();
        result = d;
        transfer.push(d.pos.buffer, d.tri.buffer);
        break;
      }
      default:
        throw new Error(`Operazione sconosciuta: ${type}`);
    }
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
