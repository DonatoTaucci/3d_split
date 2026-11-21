// Geometry worker: heavy CSG work (manifold-3d) off the UI thread.
import manifoldWasmUrl from 'manifold-3d/manifold.wasm?url';
import { initManifold } from '../core/csg.js';
import { MeshData } from '../core/meshdata.js';
import { planConnectors, disposePlan, performCut, disposePartManifold } from '../core/cutter.js';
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
        if (p) disposePartManifold(p);
        parts.delete(data.id);
        result = true;
        break;
      }
      case 'plan': {
        const p = getPart(data.partId);
        const useAsm = data.method === 'membrane' && data.assembly !== false;
        const asm = useAsm ? cachedAssembly(p, data.sel, data.fixBorder !== false) : null;
        const plan = planConnectors({ part: p, sel: data.sel, method: data.method, plane: data.plane, spec: data.spec, onlySelected: data.onlySelected, preview: true, assembly: useAsm, asm });
        result = { outline: plan.outline, placements: slimPlacements(plan.placements), warning: plan.warning, note: plan.note || null, spec: plan.spec || null, maxDepth: plan.maxDepth ?? null, assembly: assemblySummary(plan, asm) };
        disposePlan(plan);
        break;
      }
      case 'cut': {
        const p = getPart(data.partId);
        const useAsm = data.method === 'membrane' && data.assembly !== false;
        const asm = useAsm ? cachedAssembly(p, data.sel, data.fixBorder !== false) : null;
        const res = performCut({ part: p, sel: data.sel, method: data.method, plane: data.plane, spec: data.spec, onlySelected: data.onlySelected, assembly: useAsm, asm, label: data.label, up: data.up });
        result = { A: res.A, B: res.B, warnings: res.warnings, spec: res.spec || null, note: res.note || null, engraved: res.engraved || 0, moved: res.moved || 0, joints: res.joints || 0 };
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
