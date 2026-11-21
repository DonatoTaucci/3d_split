// Engraved numbers: a small stroke font for digits turned into solid outlines with
// manifold-3d CrossSections (each stroke = rectangle + round joints).
import { getW } from './csg.js';

const ell = (cx, cy, rx, ry, a0 = 0, a1 = Math.PI * 2, n = 18) => {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = a0 + ((a1 - a0) * i) / n;
    pts.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
  }
  return pts;
};

// digit outlines in a 0.6 x 1.0 box (baseline y = 0), as polylines
const SIX = [[0.55, 0.92], [0.4, 1.0], [0.22, 0.97], [0.08, 0.84], [0.01, 0.62], [0.0, 0.38], ...ell(0.3, 0.3, 0.3, 0.3, Math.PI, Math.PI * 3, 20).slice(1)];
const GLYPHS = {
  0: [ell(0.3, 0.5, 0.3, 0.5, 0, Math.PI * 2, 24)],
  1: [[[0.12, 0.8], [0.32, 1.0], [0.32, 0.0]], [[0.12, 0.0], [0.52, 0.0]]],
  2: [[...ell(0.3, 0.7, 0.3, 0.3, Math.PI * 0.95, -Math.PI * 0.2, 12), [0.0, 0.0], [0.6, 0.0]]],
  3: [ell(0.3, 0.75, 0.27, 0.25, Math.PI * 0.85, -Math.PI * 0.5, 12), ell(0.3, 0.27, 0.3, 0.27, Math.PI * 0.5, -Math.PI * 0.85, 12)],
  4: [[[0.45, 0.0], [0.45, 1.0], [0.0, 0.32], [0.6, 0.32]]],
  5: [[[0.58, 1.0], [0.06, 1.0], [0.02, 0.56], ...ell(0.3, 0.32, 0.3, 0.32, Math.PI * 0.75, -Math.PI * 0.85, 14)]],
  6: [SIX],
  7: [[[0.0, 1.0], [0.6, 1.0], [0.22, 0.0]]],
  8: [ell(0.3, 0.75, 0.25, 0.25, 0, Math.PI * 2, 18), ell(0.3, 0.27, 0.3, 0.27, 0, Math.PI * 2, 20)],
  9: [SIX.map(([x, y]) => [0.6 - x, 1.0 - y])],
};
const ADVANCE = 0.85;

/**
 * Text (digits only) as a CrossSection, centred on the origin.
 * @param height glyph height in mm; stroke width ~ 15% of it
 */
export function textCrossSection(text, height) {
  const w = getW();
  const CS = w.CrossSection;
  const s = String(text).replace(/[^0-9]/g, '');
  const half = height * 0.075;
  const parts = [];
  const totalW = (s.length - 1) * ADVANCE + 0.6;
  s.split('').forEach((ch, k) => {
    const ox = k * ADVANCE - totalW / 2;
    for (const line of GLYPHS[ch]) {
      const P = line.map(([x, y]) => [(x + ox) * height, (y - 0.5) * height]);
      for (let i = 0; i + 1 < P.length; i++) {
        const [x0, y0] = P[i], [x1, y1] = P[i + 1];
        const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy);
        if (L < 1e-9) continue;
        const nx = (-dy / L) * half, ny = (dx / L) * half;
        parts.push(new CS([[[x0 + nx, y0 + ny], [x0 - nx, y0 - ny], [x1 - nx, y1 - ny], [x1 + nx, y1 + ny]]], 'NonZero'));
      }
      for (const [x, y] of P) parts.push(CS.circle(half, 10).translate([x, y]));
    }
  });
  if (!parts.length) return null;
  const out = CS.union(parts);
  parts.forEach((p) => p.delete());
  return out;
}

/** width / height ratio of a number when engraved */
export function textAspect(text) {
  const n = String(text).replace(/[^0-9]/g, '').length || 1;
  return ((n - 1) * ADVANCE + 0.6 + 0.15) / 1.15;
}
