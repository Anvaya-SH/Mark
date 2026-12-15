// Exact Apple continuous rounded corner Bezier math extracted from Mark (E1JR031N.js)
const COEFF_R = 1.528665;
const PT_A: [number, number] = [1.08849, 0.868407];
const PT_B: [number, number] = [0.96, 0.82];
const PT_C: [number, number] = [0.631494, 0.074911];
const PT_D: [number, number] = [0.372824, 0.16906];

function fnum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return String(n);
  const s = n.toFixed(2).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

function edgeMetrics(span: number, targetR: number): [number, number] {
  const half = span / 2;
  const i = Math.min(half / COEFF_R, targetR);
  const o = (COEFF_R - PT_A[0]) * i;
  const s = (COEFF_R - PT_B[0]) * i;
  const r = PT_B[0] * i - s;
  const d = o + r / Math.SQRT2;
  const c = Math.max(0, half - COEFF_R * i);
  const y = 1 - Math.exp(-c / (4 * (i || 1)));
  return [
    i * (PT_A[0] + (PT_B[0] - PT_A[0]) * y),
    i * (PT_A[1] + (PT_B[1] - PT_A[1]) * y),
  ];
}

export function generateSquirclePath(x: number, y: number, w: number, h: number, radius: number): string {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return '';
  if (w <= 0 || h <= 0) return '';
  if (!Number.isFinite(x + w) || !Number.isFinite(y + h)) return '';
  // Non-number/NaN radii coerce to square (0); Infinity still clamps to
  // half the smaller side via Math.min, negatives clamp to 0 below.
  const safeRadius = typeof radius === 'number' && !Number.isNaN(radius) ? radius : 0;
  const r = Math.max(0, Math.min(safeRadius, Math.min(w, h) / 2));
  if (r <= 0.5) {
    return `M ${fnum(x)} ${fnum(y)} h ${fnum(w)} v ${fnum(h)} h ${fnum(-w)} Z`;
  }
  const m = Math.min(w, h) / 2;
  const n = Math.min(r, m / COEFF_R);
  const b = Math.min(COEFF_R * n, m);
  const c = COEFF_R * n;
  const [ax, ay] = edgeMetrics(w, n);
  const [bx, by] = edgeMetrics(h, n);
  const p0 = n * PT_C[0];
  const p1 = n * PT_C[1];
  const p2 = n * PT_D[0];
  const p3 = n * PT_D[1];

  const x0 = x;
  const y0 = y;
  const xr = x + w;
  const yb = y + h;

  return [
    `M ${fnum(x0 + c)} ${fnum(y0)}`,
    `L ${fnum(xr - b)} ${fnum(y0)}`,
    `C ${fnum(xr - ax)} ${fnum(y0)} ${fnum(xr - p0)} ${fnum(y0 + p1)} ${fnum(xr - p2)} ${fnum(y0 + p3)}`,
    `A ${fnum(n)} ${fnum(n)} 0 0 1 ${fnum(xr - p3)} ${fnum(y0 + p2)}`,
    `C ${fnum(xr - p1)} ${fnum(y0 + p0)} ${fnum(xr)} ${fnum(y0 + by)} ${fnum(xr)} ${fnum(y0 + b)}`,
    `L ${fnum(xr)} ${fnum(yb - c)}`,
    `C ${fnum(xr)} ${fnum(yb - bx)} ${fnum(xr - p1)} ${fnum(yb - p0)} ${fnum(xr - p3)} ${fnum(yb - p2)}`,
    `A ${fnum(n)} ${fnum(n)} 0 0 1 ${fnum(xr - p2)} ${fnum(yb - p3)}`,
    `C ${fnum(xr - p0)} ${fnum(yb - p1)} ${fnum(xr - ax)} ${fnum(yb)} ${fnum(xr - c)} ${fnum(yb)}`,
    `L ${fnum(x0 + b)} ${fnum(yb)}`,
    `C ${fnum(x0 + ax)} ${fnum(yb)} ${fnum(x0 + p0)} ${fnum(yb - p1)} ${fnum(x0 + p2)} ${fnum(yb - p3)}`,
    `A ${fnum(n)} ${fnum(n)} 0 0 1 ${fnum(x0 + p3)} ${fnum(yb - p2)}`,
    `C ${fnum(x0 + p1)} ${fnum(yb - p0)} ${fnum(x0)} ${fnum(yb - by)} ${fnum(x0)} ${fnum(yb - b)}`,
    `L ${fnum(x0)} ${fnum(y0 + c)}`,
    `C ${fnum(x0)} ${fnum(y0 + bx)} ${fnum(x0 + p1)} ${fnum(y0 + p0)} ${fnum(x0 + p3)} ${fnum(y0 + p2)}`,
    `A ${fnum(n)} ${fnum(n)} 0 0 1 ${fnum(x0 + p2)} ${fnum(y0 + p3)}`,
    `C ${fnum(x0 + p0)} ${fnum(y0 + p1)} ${fnum(x0 + ax)} ${fnum(y0)} ${fnum(x0 + c)} ${fnum(y0)}`,
    'Z',
  ].join(' ');
}

export function generateSquircleRingPath(w: number, h: number, radius: number, strokeWidth = 1): string {
  const outer = generateSquirclePath(0, 0, w, h, radius);
  if (!outer) return '';
  // Non-finite/non-number strokes clamp to 0 (outer path only); finite
  // strokes clamp at 0, oversized ones fall back via the empty inner path.
  const sw =
    typeof strokeWidth === 'number' && Number.isFinite(strokeWidth)
      ? Math.max(0, strokeWidth)
      : 0;
  if (sw === 0) return outer;
  const inner = generateSquirclePath(
    sw,
    sw,
    w - 2 * sw,
    h - 2 * sw,
    Math.max(0, (typeof radius === 'number' && !Number.isNaN(radius) ? radius : 0) - sw)
  );
  return inner ? `${outer} ${inner}` : outer;
}
