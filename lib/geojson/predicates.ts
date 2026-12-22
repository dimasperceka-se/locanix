/**
 * Exact orientation and segment tests on coordinates given as JavaScript
 * numbers (IEEE 754 doubles).
 *
 * Numerical choices:
 * - orient2d returns the exact sign of the orientation determinant. The fast
 *   floating-point value is used when Shewchuk's error bound ("Adaptive
 *   Precision Floating-Point Arithmetic and Fast Robust Geometric Predicates",
 *   1997) proves its sign; otherwise the determinant is recomputed exactly with
 *   BigInt. Three points are collinear only when they are exactly collinear as
 *   given, so there is no epsilon to tune and no case where two tests
 *   contradict each other. GEOS and JTS, which most GIS validity checks use,
 *   also decide orientation exactly.
 * - Tolerance is modelled where it really exists: EUIS keeps 6 decimals, so the
 *   validator checks the geometry a second time after cutting the coordinates
 *   to 6 decimals (see trunc6 in geometry.ts) instead of fuzzing these tests.
 * - Coordinates are compared as planar longitude/latitude, as GeoJSON
 *   (RFC 7946 §3.1.1) and the usual validity checks do. Edges spanning more than
 *   180° of longitude are reported separately (antimeridian).
 */

const EPSILON = 1.1102230246251565e-16; // 2^-53
const CCW_ERRBOUND_A = (3 + 16 * EPSILON) * EPSILON;
const ZERO = BigInt(0);

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

/**
 * Sign of the turn a → b → c: 1 counter-clockwise (c left of a→b), -1
 * clockwise, 0 collinear. Exact for every finite input.
 */
export function orient2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const detleft = (ax - cx) * (by - cy);
  const detright = (ay - cy) * (bx - cx);
  const det = detleft - detright;
  let detsum: number;
  if (detleft > 0) {
    if (detright <= 0) return sign(det);
    detsum = detleft + detright;
  } else if (detleft < 0) {
    if (detright >= 0) return sign(det);
    detsum = -detleft - detright;
  } else {
    // One factor is exactly 0 (a difference of doubles is 0 only for equal values).
    return sign(det);
  }
  const errbound = CCW_ERRBOUND_A * detsum;
  if (det >= errbound || -det >= errbound) return sign(det);
  return orient2dExact(ax, ay, bx, by, cx, cy);
}

/** x = m / 2^k exactly, m an integer. Doubling a double is exact. */
function fraction(x: number): [bigint, number] {
  let k = 0;
  let v = x;
  while (!Number.isInteger(v)) {
    v *= 2;
    k += 1;
  }
  return [BigInt(v), k];
}

/** The same determinant in exact integer arithmetic (rarely needed: near-collinear points). */
export function orient2dExact(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const f = [fraction(ax), fraction(ay), fraction(bx), fraction(by), fraction(cx), fraction(cy)];
  let k = 0;
  for (const [, e] of f) if (e > k) k = e;
  const v = f.map(([m, e]) => (e === k ? m : m << BigInt(k - e)));
  const det = (v[0] - v[4]) * (v[3] - v[5]) - (v[1] - v[5]) * (v[2] - v[4]);
  return det > ZERO ? 1 : det < ZERO ? -1 : 0;
}

/** How two segments meet: "cross" at one interior point, "touch" at one point that is an endpoint of either, "overlap" along a stretch. */
export type HitKind = "cross" | "touch" | "overlap";
export type SegmentHit = { kind: HitKind; x: number; y: number };

const between = (v: number, a: number, b: number) => (a <= b ? a <= v && v <= b : b <= v && v <= a);

/** Where segment a–b meets segment c–d, or null. For "overlap", x/y is one end of the shared stretch. */
export function segmentHit(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): SegmentHit | null {
  if (
    Math.max(ax, bx) < Math.min(cx, dx) ||
    Math.max(cx, dx) < Math.min(ax, bx) ||
    Math.max(ay, by) < Math.min(cy, dy) ||
    Math.max(cy, dy) < Math.min(ay, by)
  )
    return null;
  if (ax === bx && ay === by) return pointOnSegment(ax, ay, cx, cy, dx, dy);
  if (cx === dx && cy === dy) return pointOnSegment(cx, cy, ax, ay, bx, by);
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  if (o1 !== 0 && o1 === o2) return null;
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  if (o3 !== 0 && o3 === o4) return null;
  if (o1 === 0 && o2 === 0) return collinearHit(ax, ay, bx, by, cx, cy, dx, dy);
  if (o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0) {
    const ux = bx - ax;
    const uy = by - ay;
    const vx = dx - cx;
    const vy = dy - cy;
    const den = ux * vy - uy * vx;
    let t = den === 0 ? 0.5 : ((cx - ax) * vy - (cy - ay) * vx) / den;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return { kind: "cross", x: ax + t * ux, y: ay + t * uy };
  }
  // The lines meet at one point, and it is an endpoint lying on the other segment.
  if (o1 === 0) return { kind: "touch", x: cx, y: cy };
  if (o2 === 0) return { kind: "touch", x: dx, y: dy };
  if (o3 === 0) return { kind: "touch", x: ax, y: ay };
  return { kind: "touch", x: bx, y: by };
}

function pointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): SegmentHit | null {
  if (orient2d(ax, ay, bx, by, px, py) !== 0) return null;
  return between(px, ax, bx) && between(py, ay, by) ? { kind: "touch", x: px, y: py } : null;
}

/** Both segments lie on one line: compare their extents along the line's main axis. */
function collinearHit(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): SegmentHit | null {
  const useX = Math.abs(bx - ax) >= Math.abs(by - ay);
  const a0 = useX ? ax : ay;
  const a1 = useX ? bx : by;
  const c0 = useX ? cx : cy;
  const c1 = useX ? dx : dy;
  const lo = Math.max(Math.min(a0, a1), Math.min(c0, c1));
  const hi = Math.min(Math.max(a0, a1), Math.max(c0, c1));
  if (lo > hi) return null;
  const xs = [ax, bx, cx, dx];
  const ys = [ay, by, cy, dy];
  const k = [a0, a1, c0, c1].indexOf(lo);
  return { kind: lo === hi ? "touch" : "overlap", x: xs[k], y: ys[k] };
}

/**
 * Where a point is relative to a ring given as open coordinate arrays (no
 * closing repeat): 1 inside, -1 outside, 0 on the boundary. Exact.
 */
export function pointInRing(px: number, py: number, xs: ArrayLike<number>, ys: ArrayLike<number>, n: number): number {
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = xs[i];
    const yi = ys[i];
    const xj = xs[j];
    const yj = ys[j];
    if (xi === px && yi === py) return 0;
    if (yi > py !== yj > py) {
      const o = orient2d(xj, yj, xi, yi, px, py);
      if (o === 0) return 0;
      if (o > 0 === yi > yj) inside = !inside;
    } else if (yi === py && yj === py && between(px, xi, xj)) {
      return 0;
    }
  }
  return inside ? 1 : -1;
}
