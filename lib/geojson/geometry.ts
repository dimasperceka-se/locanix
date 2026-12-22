import { orient2d, pointInRing, segmentHit, type HitKind } from "./predicates";

/**
 * Geometry on open rings: parallel coordinate arrays without the closing
 * repeat of the first position. Pure functions, no allocation per vertex in
 * the hot paths, so 100,000 typical plots take a second or two.
 */

export type Ring = { xs: Float64Array; ys: Float64Array; n: number };
export type RingBox = Ring & { minX: number; minY: number; maxX: number; maxY: number };

/* ---------------------------------- Area ---------------------------------- */

/** Mean Earth radius in metres; the radius OpenLayers' getArea uses, so areas match the rest of Locanix. */
export const EARTH_RADIUS_M = 6371008.8;
/** EUIS: a point's Area must be at least 0.0001 ha (1 m²); a polygon below it encloses practically nothing. */
export const MIN_AREA_HA = 0.0001;

const toRad = (deg: number) => (deg * Math.PI) / 180;

/**
 * Area on the sphere in m², signed: negative for a counter-clockwise ring.
 * The formula of OpenLayers' getArea (Chamberlain & Duquette, "Some algorithms
 * for polygons on a sphere", JPL 2007), so it agrees with lib/geo.ts' ringAreaHa.
 */
export function ringSignedAreaM2(xs: ArrayLike<number>, ys: ArrayLike<number>, n: number): number {
  if (n < 3) return 0;
  let sum = 0;
  let x1 = xs[n - 1];
  let s1 = Math.sin(toRad(ys[n - 1]));
  for (let i = 0; i < n; i++) {
    const x2 = xs[i];
    const s2 = Math.sin(toRad(ys[i]));
    sum += toRad(x2 - x1) * (2 + s1 + s2);
    x1 = x2;
    s1 = s2;
  }
  return (sum * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2;
}

export const ringAreaM2 = (xs: ArrayLike<number>, ys: ArrayLike<number>, n: number) => Math.abs(ringSignedAreaM2(xs, ys, n));

/** Hectares of an open or closed ring of [lon, lat] positions. */
export function ringAreaHa(ring: ArrayLike<ArrayLike<number>>): number {
  const r = ringFromPositions(ring);
  return ringAreaM2(r.xs, r.ys, r.n) / 10_000;
}

/* -------------------------------- Precision ------------------------------- */

/**
 * The coordinate as EUIS stores it: cut (not rounded) to 6 decimals, towards
 * zero ("Validation Rules": the system truncates to 6 decimals; "GeoJSON File
 * Description", common error 7). Exact with respect to the decimal value the
 * number stands for: a double just below a 6-decimal value (0.12345599999999)
 * is cut to the value below, as cutting its decimal text would.
 */
export function trunc6(x: number): number {
  const s = x * 1e6;
  const r = Math.round(s);
  if (Math.abs(s - r) <= 1e-6) {
    // On a 6-decimal value, or within floating-point noise of one.
    const g = r / 1e6;
    if (x === g || r === 0) return g === 0 ? 0 : g;
    return Math.abs(x) < Math.abs(g) ? (r - Math.sign(r)) / 1e6 : g;
  }
  const t = Math.trunc(s) / 1e6;
  return t === 0 ? 0 : t;
}

/** True when x has at most `decimals` decimal places (floating-point noise ignored). */
export function hasAtMostDecimals(x: number, decimals: 5 | 6): boolean {
  const s = x * (decimals === 6 ? 1e6 : 1e5);
  return Math.abs(s - Math.round(s)) <= 1e-6;
}

/* ---------------------------------- Rings --------------------------------- */

/** Open ring from [lon, lat] positions; a closing repeat of the first position is dropped. */
export function ringFromPositions(ring: ArrayLike<ArrayLike<number>>): Ring {
  let n = ring.length;
  if (n > 1 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1]) n -= 1;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = ring[i][0];
    ys[i] = ring[i][1];
  }
  return { xs, ys, n };
}

export function withBox(r: Ring): RingBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < r.n; i++) {
    const x = r.xs[i];
    const y = r.ys[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { ...r, minX, minY, maxX, maxY };
}

/**
 * Removes repeated consecutive positions (also last = first) in place and
 * returns how many were removed. The ring's n is updated.
 */
export function dropRepeats(r: Ring): number {
  const { xs, ys } = r;
  let w = 0;
  for (let i = 0; i < r.n; i++) {
    if (w > 0 && xs[i] === xs[w - 1] && ys[i] === ys[w - 1]) continue;
    xs[w] = xs[i];
    ys[w] = ys[i];
    w += 1;
  }
  while (w > 1 && xs[w - 1] === xs[0] && ys[w - 1] === ys[0]) w -= 1;
  const removed = r.n - w;
  r.n = w;
  return removed;
}

/** A vertex where the boundary goes out and comes straight back: both neighbours lie on the same ray from it. */
function isSpike(xs: ArrayLike<number>, ys: ArrayLike<number>, p: number, i: number, q: number): boolean {
  if (orient2d(xs[p], ys[p], xs[i], ys[i], xs[q], ys[q]) !== 0) return false;
  return (xs[p] - xs[i]) * (xs[q] - xs[i]) + (ys[p] - ys[i]) * (ys[q] - ys[i]) > 0;
}

/**
 * Removes spikes (zero-width "out and straight back" detours) in place, with
 * the repeats they leave behind, until none is left. A spike encloses no land,
 * so the area and the plot stay the same. Returns the number of points removed.
 */
export function dropSpikes(r: Ring): number {
  const before = r.n;
  dropRepeats(r);
  let changed = true;
  while (changed && r.n >= 3) {
    changed = false;
    for (let i = 0; i < r.n && r.n >= 3; i++) {
      const p = i === 0 ? r.n - 1 : i - 1;
      const q = i === r.n - 1 ? 0 : i + 1;
      if (isSpike(r.xs, r.ys, p, i, q)) {
        r.xs.copyWithin(i, i + 1, r.n);
        r.ys.copyWithin(i, i + 1, r.n);
        r.n -= 1;
        dropRepeats(r);
        changed = true;
        i = Math.max(-1, i - 2);
      }
    }
  }
  return before - r.n;
}

/** All points exactly on one line (or fewer than 3 distinct). */
export function isCollinear(r: Ring): boolean {
  const { xs, ys, n } = r;
  let j = 1;
  while (j < n && xs[j] === xs[0] && ys[j] === ys[0]) j += 1;
  if (j >= n) return true;
  for (let i = j + 1; i < n; i++) if (orient2d(xs[0], ys[0], xs[j], ys[j], xs[i], ys[i]) !== 0) return false;
  return true;
}

/**
 * Orientation of a simple ring, decided exactly at its lowest-leftmost vertex
 * (always convex): true counter-clockwise, false clockwise, null degenerate.
 */
export function isCounterClockwise(r: Ring): boolean | null {
  const { xs, ys, n } = r;
  if (n < 3) return null;
  let k = 0;
  for (let i = 1; i < n; i++) if (ys[i] < ys[k] || (ys[i] === ys[k] && xs[i] < xs[k])) k = i;
  const p = k === 0 ? n - 1 : k - 1;
  const q = k === n - 1 ? 0 : k + 1;
  const o = orient2d(xs[p], ys[p], xs[k], ys[k], xs[q], ys[q]);
  return o === 0 ? null : o > 0;
}

/** An edge spanning more than 180° of longitude: the ring crosses the antimeridian (RFC 7946 §3.1.9). */
export function crossesAntimeridian(r: Ring): boolean {
  const { xs, n } = r;
  for (let i = 0; i < n; i++) {
    const j = i === n - 1 ? 0 : i + 1;
    if (Math.abs(xs[j] - xs[i]) > 180) return true;
  }
  return false;
}

/* --------------------------- Self-intersections --------------------------- */

export type RingHit = { kind: HitKind | "spike"; x: number; y: number; edgeA: number; edgeB: number };

/** Rings up to this size are checked pair by pair; larger ones with a sweep. */
const BRUTE_FORCE_MAX = 24;

/**
 * Where a ring (without repeated consecutive points) crosses, touches or runs
 * along itself, and its spikes. Edge i runs from vertex i to vertex i + 1.
 * Pairs of edges are pruned by bounding box with a sort-and-sweep along x, so
 * typical rings cost O(n log n); every remaining pair is decided exactly.
 * Stops after `limit` hits.
 */
export function ringSelfHits(r: Ring, limit = 64): RingHit[] {
  const { xs, ys, n } = r;
  const hits: RingHit[] = [];
  for (let i = 0; i < n && n >= 3; i++) {
    const p = i === 0 ? n - 1 : i - 1;
    const q = i === n - 1 ? 0 : i + 1;
    if (isSpike(xs, ys, p, i, q)) {
      hits.push({ kind: "spike", x: xs[i], y: ys[i], edgeA: p, edgeB: i });
      if (hits.length >= limit) return hits;
    }
  }
  if (n < 4) return hits;

  const minX = new Float64Array(n);
  const maxX = new Float64Array(n);
  const minY = new Float64Array(n);
  const maxY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = i === n - 1 ? 0 : i + 1;
    minX[i] = Math.min(xs[i], xs[j]);
    maxX[i] = Math.max(xs[i], xs[j]);
    minY[i] = Math.min(ys[i], ys[j]);
    maxY[i] = Math.max(ys[i], ys[j]);
  }
  const test = (i: number, j: number): boolean => {
    const d = j > i ? j - i : i - j;
    if (d === 1 || d === n - 1) return false; // neighbours share a vertex; spikes were handled above
    if (maxY[i] < minY[j] || maxY[j] < minY[i]) return false;
    const i2 = i === n - 1 ? 0 : i + 1;
    const j2 = j === n - 1 ? 0 : j + 1;
    const hit = segmentHit(xs[i], ys[i], xs[i2], ys[i2], xs[j], ys[j], xs[j2], ys[j2]);
    if (!hit) return false;
    hits.push({ kind: hit.kind, x: hit.x, y: hit.y, edgeA: Math.min(i, j), edgeB: Math.max(i, j) });
    return hits.length >= limit;
  };

  if (n <= BRUTE_FORCE_MAX) {
    for (let i = 0; i < n; i++)
      for (let j = i + 2; j < n; j++) {
        if (maxX[i] < minX[j] || maxX[j] < minX[i]) continue;
        if (test(i, j)) return hits;
      }
    return hits;
  }
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => minX[a] - minX[b]);
  for (let a = 0; a < n; a++) {
    const i = order[a];
    const right = maxX[i];
    for (let b = a + 1; b < n; b++) {
      const j = order[b];
      if (minX[j] > right) break;
      if (test(i, j)) return hits;
    }
  }
  return hits;
}

/* ------------------------------ Two polygons ------------------------------ */

/**
 * How two simple rings relate: "disjoint", "touch" (at points only),
 * "share_edge" (part of their borders coincide, interiors apart), "overlap"
 * (interiors overlap, one inside the other included) or "identical".
 */
export type PartRelation = "disjoint" | "touch" | "share_edge" | "overlap" | "identical";

export function partRelation(a: RingBox, b: RingBox): { relation: PartRelation; x?: number; y?: number } {
  if (a.maxX < b.minX || b.maxX < a.minX || a.maxY < b.minY || b.maxY < a.minY) return { relation: "disjoint" };

  // Edges of both rings in one sweep along x; only pairs from different rings are tested.
  const na = a.n;
  const total = na + b.n;
  const minX = new Float64Array(total);
  const maxX = new Float64Array(total);
  for (let e = 0; e < total; e++) {
    const r = e < na ? a : b;
    const i = e < na ? e : e - na;
    const j = i === r.n - 1 ? 0 : i + 1;
    minX[e] = Math.min(r.xs[i], r.xs[j]);
    maxX[e] = Math.max(r.xs[i], r.xs[j]);
  }
  const order = new Int32Array(total);
  for (let e = 0; e < total; e++) order[e] = e;
  order.sort((p, q) => minX[p] - minX[q]);
  let touch: { x: number; y: number } | null = null;
  let shared: { x: number; y: number } | null = null;
  for (let s = 0; s < total; s++) {
    const e = order[s];
    for (let t = s + 1; t < total; t++) {
      const f = order[t];
      if (minX[f] > maxX[e]) break;
      if (e < na === f < na) continue;
      const ea = e < na ? e : f;
      const eb = (e < na ? f : e) - na;
      const a2 = ea === na - 1 ? 0 : ea + 1;
      const b2 = eb === b.n - 1 ? 0 : eb + 1;
      const hit = segmentHit(a.xs[ea], a.ys[ea], a.xs[a2], a.ys[a2], b.xs[eb], b.ys[eb], b.xs[b2], b.ys[b2]);
      if (!hit) continue;
      if (hit.kind === "cross") return { relation: "overlap", x: hit.x, y: hit.y };
      if (hit.kind === "overlap") shared ??= { x: hit.x, y: hit.y };
      else touch ??= { x: hit.x, y: hit.y };
    }
  }

  if (!touch && !shared) {
    // The borders never meet: one ring is inside the other, or they are apart.
    if (pointInRing(a.xs[0], a.ys[0], b.xs, b.ys, b.n) > 0) return { relation: "overlap", x: a.xs[0], y: a.ys[0] };
    if (pointInRing(b.xs[0], b.ys[0], a.xs, a.ys, a.n) > 0) return { relation: "overlap", x: b.xs[0], y: b.ys[0] };
    return { relation: "disjoint" };
  }
  // The borders meet: a border can pass from outside to inside through a shared
  // vertex, so test every vertex and edge midpoint of each ring against the other.
  const inA = insideAt(b, a);
  if (inA.inside) return { relation: "overlap", x: inA.x, y: inA.y };
  const inB = insideAt(a, b);
  if (inB.inside) return { relation: "overlap", x: inB.x, y: inB.y };
  if (inA.allOnBorder && inB.allOnBorder) return { relation: "identical", x: a.xs[0], y: a.ys[0] };
  const at = shared ?? touch!;
  return { relation: shared ? "share_edge" : "touch", x: at.x, y: at.y };
}

/** Is any vertex or edge midpoint of `r` strictly inside `container`? */
function insideAt(r: RingBox, container: RingBox): { inside: boolean; allOnBorder: boolean; x?: number; y?: number } {
  let allOnBorder = true;
  const probe = (x: number, y: number) => {
    if (x < container.minX || x > container.maxX || y < container.minY || y > container.maxY) {
      allOnBorder = false;
      return false;
    }
    const s = pointInRing(x, y, container.xs, container.ys, container.n);
    if (s !== 0) allOnBorder = false;
    return s > 0;
  };
  for (let i = 0; i < r.n; i++) {
    if (probe(r.xs[i], r.ys[i])) return { inside: true, allOnBorder: false, x: r.xs[i], y: r.ys[i] };
    const j = i === r.n - 1 ? 0 : i + 1;
    const mx = (r.xs[i] + r.xs[j]) / 2;
    const my = (r.ys[i] + r.ys[j]) / 2;
    if (probe(mx, my)) return { inside: true, allOnBorder: false, x: mx, y: my };
  }
  return { inside: false, allOnBorder };
}

/** Relations between many rings, pruned by bounding box; only pairs that aren't disjoint or touching are returned. */
export function partRelations(parts: RingBox[]): { a: number; b: number; relation: PartRelation; x?: number; y?: number }[] {
  const out: { a: number; b: number; relation: PartRelation; x?: number; y?: number }[] = [];
  const order = parts.map((_, i) => i).sort((p, q) => parts[p].minX - parts[q].minX);
  for (let s = 0; s < order.length; s++) {
    const p = parts[order[s]];
    for (let t = s + 1; t < order.length; t++) {
      const q = parts[order[t]];
      if (q.minX > p.maxX) break;
      if (q.maxY < p.minY || p.maxY < q.minY) continue;
      const rel = partRelation(p, q);
      if (rel.relation === "disjoint" || rel.relation === "touch") continue;
      out.push({ a: Math.min(order[s], order[t]), b: Math.max(order[s], order[t]), ...rel });
    }
  }
  return out.sort((x, y) => x.a - y.a || x.b - y.b);
}

/**
 * Does the ring have a shape to check? It encloses at least 1 m², or it crosses
 * or touches itself (the loops of a figure 8 run in opposite directions, so
 * their areas cancel out). A ring on one straight line has none. `hits`: the
 * ring's self-hits when already known.
 */
export function hasShape(r: Ring, hits?: RingHit[]): boolean {
  if (r.n < 3) return false;
  if (ringAreaM2(r.xs, r.ys, r.n) >= MIN_AREA_HA * 10_000) return true;
  if (isCollinear(r)) return false;
  return (hits ?? ringSelfHits(r, 64)).some((h) => h.kind !== "spike");
}

/**
 * fix()'s spike repair, shared with validate() so the two agree: the spikes
 * are removed when the boundary left still has a shape (hasShape), otherwise
 * the ring is kept as it is. Returns the ring to use and the points removed.
 */
export function withoutSpikes(r: Ring): { ring: Ring; removed: number } {
  const d: Ring = { xs: r.xs.slice(0, r.n), ys: r.ys.slice(0, r.n), n: r.n };
  const removed = dropSpikes(d);
  return removed > 0 && hasShape(d) ? { ring: d, removed } : { ring: r, removed: 0 };
}

/* -------------------------------- Splitting ------------------------------- */

/**
 * Splits a ring that crosses or touches itself into simple rings at the
 * points where it does (the shape as drawn on a map, "even-odd"). The result
 * is returned only when it is certain: every ring simple, with an area of at
 * least 0.0001 ha, and no ring overlapping another (they may touch at
 * points). Otherwise null. A crossing point is cut to 6 decimals when `grid`
 * is set, so the result already has EUIS precision.
 */
export function splitSelfIntersecting(r: Ring, grid: boolean, maxRings = 32): Ring[] | null {
  const work: Ring[] = [copyRing(r)];
  const done: Ring[] = [];
  let guard = 0;
  while (work.length) {
    if (++guard > maxRings * 4) return null;
    const ring = work.pop()!;
    dropRepeats(ring);
    if (ring.n < 3) return null;
    const hits = ringSelfHits(ring, 1);
    if (!hits.length) {
      done.push(ring);
      if (done.length > maxRings) return null;
      continue;
    }
    const hit = hits[0];
    if (hit.kind !== "cross" && hit.kind !== "touch") return null; // spikes and shared stretches: no clean split
    const px = grid ? trunc6(hit.x) : hit.x;
    const py = grid ? trunc6(hit.y) : hit.y;
    const pieces = cutAt(ring, hit.edgeA, hit.edgeB, px, py);
    if (!pieces) return null;
    work.push(...pieces);
  }
  if (done.length < 2) return null;
  for (const ring of done) {
    if (ringAreaM2(ring.xs, ring.ys, ring.n) < MIN_AREA_HA * 10_000) return null;
  }
  if (partRelations(done.map(withBox)).length) return null;
  return done;
}

function copyRing(r: Ring): Ring {
  return { xs: r.xs.slice(0, r.n), ys: r.ys.slice(0, r.n), n: r.n };
}

/** Puts (px, py) into edges a and b (a < b) unless it is already their end, then splits the ring between the two copies. */
function cutAt(r: Ring, a: number, b: number, px: number, py: number): Ring[] | null {
  const pts: [number, number][] = [];
  const marks: number[] = [];
  const isP = (i: number) => r.xs[i] === px && r.ys[i] === py;
  for (let i = 0; i < r.n; i++) {
    if (isP(i)) marks.push(pts.length);
    pts.push([r.xs[i], r.ys[i]]);
    if (i === a || i === b) {
      const next = i === r.n - 1 ? 0 : i + 1;
      if (!isP(i) && !isP(next)) {
        marks.push(pts.length);
        pts.push([px, py]);
      }
    }
  }
  if (marks.length < 2) return null;
  const [m1, m2] = marks;
  const first = pts.slice(m1, m2);
  const second = [...pts.slice(m2), ...pts.slice(0, m1)];
  if (first.length < 3 || second.length < 3) return null;
  return [ringFromPositions(first), ringFromPositions(second)];
}

/* --------------------------------- Hashing -------------------------------- */

/** Two 32-bit murmur-style lanes: a 64-bit fingerprint, collisions about 1 in 10^19 per pair. */
function mix(h: number, v: number): number {
  v = Math.imul(v, 0xcc9e2d51);
  v = (v << 15) | (v >>> 17);
  v = Math.imul(v, 0x1b873593);
  h ^= v;
  h = (h << 13) | (h >>> 19);
  return (Math.imul(h, 5) + 0xe6546b64) | 0;
}
function finish(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h | 0;
}
export type Fingerprint = [number, number];

const SEED_A = 0x9747b28c | 0;
const SEED_B = 0x5bd1e995 | 0;

/**
 * Fingerprint of a ring at EUIS precision (6 decimals) that ignores where it
 * starts and which way it runs, so a copied plot is found even when its points
 * were rotated or reversed.
 */
export function ringFingerprint(r: Ring): Fingerprint {
  const X: number[] = [];
  const Y: number[] = [];
  for (let i = 0; i < r.n; i++) {
    const x = Math.round(trunc6(r.xs[i]) * 1e6);
    const y = Math.round(trunc6(r.ys[i]) * 1e6);
    const k = X.length;
    if (k && X[k - 1] === x && Y[k - 1] === y) continue;
    X.push(x);
    Y.push(y);
  }
  while (X.length > 1 && X[X.length - 1] === X[0] && Y[Y.length - 1] === Y[0]) {
    X.pop();
    Y.pop();
  }
  const n = X.length;
  let k = 0;
  for (let i = 1; i < n; i++) if (X[i] < X[k] || (X[i] === X[k] && Y[i] < Y[k])) k = i;
  const nx = (k + 1) % n;
  const px = (k - 1 + n) % n;
  const dir = X[nx] < X[px] || (X[nx] === X[px] && Y[nx] <= Y[px]) ? 1 : -1;
  let h1 = SEED_A ^ n;
  let h2 = SEED_B ^ Math.imul(n, 31);
  for (let m = 0; m < n; m++) {
    const i = (((k + dir * m) % n) + n) % n;
    h1 = mix(mix(h1, X[i]), Y[i]);
    h2 = mix(mix(h2, Y[i] ^ 0x2545f491), X[i]);
  }
  return [finish(h1), finish(h2)];
}

export function pointFingerprint(x: number, y: number): Fingerprint {
  const X = Math.round(trunc6(x) * 1e6);
  const Y = Math.round(trunc6(y) * 1e6);
  return [finish(mix(mix(SEED_A ^ 1, X), Y)), finish(mix(mix(SEED_B ^ 1, Y ^ 0x2545f491), X))];
}

/** Order-independent combination (sorted), tagged with a kind so a ring and a hole-less polygon of it can differ when needed. */
export function combineFingerprints(tag: number, parts: Fingerprint[]): Fingerprint {
  const sorted = [...parts].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  let h1 = SEED_A ^ tag;
  let h2 = SEED_B ^ Math.imul(tag, 0x27d4eb2d);
  for (const [a, b] of sorted) {
    h1 = mix(mix(h1, a), b);
    h2 = mix(mix(h2, b), a);
  }
  return [finish(h1 ^ sorted.length), finish(h2 ^ Math.imul(sorted.length, 17))];
}

/**
 * Fingerprint → first index, in flat typed arrays (about 24 bytes per entry),
 * so a million plots fit in a few tens of megabytes.
 */
export class FingerprintIndex {
  private cap = 1024;
  private size = 0;
  private k1 = new Int32Array(this.cap);
  private k2 = new Int32Array(this.cap);
  private val = new Int32Array(this.cap);

  /** The index stored for this fingerprint, or -1 after storing `index` for it. */
  firstOrAdd(fp: Fingerprint, index: number): number {
    if ((this.size + 1) * 2 > this.cap) this.grow();
    const found = this.place(fp[0], fp[1], index + 1);
    return found ? found - 1 : -1;
  }

  private place(h1: number, h2: number, v: number): number {
    const mask = this.cap - 1;
    let s = (h1 ^ (h2 >>> 7)) & mask;
    for (;;) {
      const cur = this.val[s];
      if (cur === 0) {
        this.k1[s] = h1;
        this.k2[s] = h2;
        this.val[s] = v;
        this.size += 1;
        return 0;
      }
      if (this.k1[s] === h1 && this.k2[s] === h2) return cur;
      s = (s + 1) & mask;
    }
  }

  private grow() {
    const { k1, k2, val } = this;
    this.cap *= 2;
    this.k1 = new Int32Array(this.cap);
    this.k2 = new Int32Array(this.cap);
    this.val = new Int32Array(this.cap);
    this.size = 0;
    for (let s = 0; s < val.length; s++) if (val[s]) this.place(k1[s], k2[s], val[s]);
  }
}
