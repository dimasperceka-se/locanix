import { expect, test } from "@playwright/test";
import {
  EARTH_RADIUS_M,
  FingerprintIndex,
  crossesAntimeridian,
  dropRepeats,
  dropSpikes,
  hasShape,
  isCounterClockwise,
  partRelation,
  ringAreaHa,
  ringFingerprint,
  ringFromPositions,
  ringSelfHits,
  splitSelfIntersecting,
  trunc6,
  withBox,
  type Ring,
} from "../../lib/geojson/geometry";
import { orient2d, orient2dExact, pointInRing, segmentHit } from "../../lib/geojson/predicates";

/** Deterministic pseudo-random numbers (the tests must not flake). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const open = (...pts: [number, number][]): Ring => ringFromPositions(pts);

test.describe("orient2d", () => {
  test("simple turns", () => {
    expect(orient2d(0, 0, 1, 0, 0, 1)).toBe(1);
    expect(orient2d(0, 0, 0, 1, 1, 0)).toBe(-1);
    expect(orient2d(0, 0, 1, 1, 2, 2)).toBe(0);
  });

  test("exact where plain floating point fails (Kettner et al., classroom examples)", () => {
    // Points within a few units in the last place of (0.5, 0.5), against the line through (12, 12) and (24, 24).
    // (expect() is slow; loops collect what is wrong and check once.)
    const u = Math.pow(2, -53);
    let disagreements = 0;
    const wrong: string[] = [];
    for (let i = 0; i < 128; i++)
      for (let j = 0; j < 128; j++) {
        const x = 0.5 + i * u;
        const y = 0.5 + j * u;
        const exact = orient2dExact(x, y, 12, 12, 24, 24);
        // Exactly: counter-clockwise when the point is above the line y = x.
        const truth = y > x ? 1 : y < x ? -1 : 0;
        if (exact !== truth || orient2d(x, y, 12, 12, 24, 24) !== truth) wrong.push(`${i},${j}`);
        const naive = Math.sign((x - 24) * (12 - 24) - (y - 24) * (12 - 24));
        if (naive !== truth) disagreements += 1;
      }
    expect(wrong).toEqual([]);
    expect(disagreements).toBeGreaterThan(0); // the plain formula really does get some wrong
  });

  test("agrees with exact arithmetic on near-collinear plot coordinates", () => {
    const r = rng(7);
    const wrong: number[] = [];
    for (let k = 0; k < 20_000; k++) {
      const ax = 100 + r() * 2;
      const ay = r() - 0.5;
      const bx = 100 + r() * 2;
      const by = r() - 0.5;
      const t = r();
      const nudge = (Math.floor(r() * 7) - 3) * 1e-15;
      const cx = ax + t * (bx - ax);
      const cy = ay + t * (by - ay) + nudge;
      if (orient2d(ax, ay, bx, by, cx, cy) !== orient2dExact(ax, ay, bx, by, cx, cy)) wrong.push(k);
    }
    expect(wrong).toEqual([]);
  });
});

test.describe("segmentHit and pointInRing", () => {
  test("every way two segments can meet", () => {
    expect(segmentHit(0, 0, 2, 2, 0, 2, 2, 0)).toEqual({ kind: "cross", x: 1, y: 1 });
    expect(segmentHit(0, 0, 2, 0, 1, 0, 1, 1)).toEqual({ kind: "touch", x: 1, y: 0 }); // T
    expect(segmentHit(0, 0, 1, 0, 1, 0, 1, 1)).toEqual({ kind: "touch", x: 1, y: 0 }); // shared end
    expect(segmentHit(0, 0, 2, 0, 1, 0, 3, 0)?.kind).toBe("overlap");
    expect(segmentHit(0, 0, 1, 0, 1, 0, 2, 0)).toEqual({ kind: "touch", x: 1, y: 0 }); // collinear, end to end
    expect(segmentHit(0, 0, 1, 0, 2, 0, 3, 0)).toBeNull(); // collinear, apart
    expect(segmentHit(0, 0, 1, 0, 0, 1, 1, 1)).toBeNull(); // parallel
    expect(segmentHit(0, 0, 2, 2, 1, 1, 1, 1)).toEqual({ kind: "touch", x: 1, y: 1 }); // a point on a segment
    expect(segmentHit(0, 0, 2, 2, 1, 1.0000000001, 1, 1.0000000001)).toBeNull();
    expect(segmentHit(0, 0, 0, 2, 0, 1, 0, 3)?.kind).toBe("overlap"); // vertical
  });

  test("point in ring: inside, outside, on a side, on a corner", () => {
    const sq = open([0, 0], [2, 0], [2, 2], [0, 2]);
    expect(pointInRing(1, 1, sq.xs, sq.ys, sq.n)).toBe(1);
    expect(pointInRing(3, 1, sq.xs, sq.ys, sq.n)).toBe(-1);
    expect(pointInRing(1, 0, sq.xs, sq.ys, sq.n)).toBe(0);
    expect(pointInRing(2, 1, sq.xs, sq.ys, sq.n)).toBe(0);
    expect(pointInRing(2, 2, sq.xs, sq.ys, sq.n)).toBe(0);
    expect(pointInRing(1, 2, sq.xs, sq.ys, sq.n)).toBe(0);
    expect(pointInRing(-1, 0, sq.xs, sq.ys, sq.n)).toBe(-1); // level with a side, outside
    expect(pointInRing(-1, 2, sq.xs, sq.ys, sq.n)).toBe(-1);
  });
});

test.describe("trunc6: the coordinate as EUIS stores it", () => {
  test("cuts toward zero, never rounds", () => {
    expect(trunc6(101.1234567)).toBe(101.123456);
    expect(trunc6(101.1234569999)).toBe(101.123456);
    expect(trunc6(-49.0046169)).toBe(-49.004616);
    expect(trunc6(0.123456)).toBe(0.123456);
    expect(trunc6(180)).toBe(180);
    expect(trunc6(-180)).toBe(-180);
    expect(Object.is(trunc6(-0.0000001), 0)).toBe(true);
    // The EUIS example of common error 7: both points become the same.
    expect(trunc6(-5.8227391234)).toBe(trunc6(-5.8227394567));
    expect(trunc6(144.2567071234)).toBe(144.256707);
  });

  test("equals cutting the number's shortest decimal text after 6 decimals", () => {
    const r = rng(11);
    const cutText = (x: number) => {
      const s = String(x);
      const dot = s.indexOf(".");
      return Number(dot < 0 ? s : s.slice(0, dot + 7));
    };
    const wrong: string[] = [];
    for (let k = 0; k < 50_000; k++) {
      // Values with up to 15 significant digits, as GIS software writes them, and computed ones.
      const v = (r() - 0.5) * 360;
      const x = k % 3 === 0 ? Number(v.toFixed(6 + (k % 9))) : k % 3 === 1 ? v : Number(v.toPrecision(14)) + 0.1 * 0.2;
      if (Math.abs(x) < 1e-3 || Math.abs(x) > 180) continue;
      if (trunc6(x) !== cutText(x)) wrong.push(`${x} → ${trunc6(x)}, text cut ${cutText(x)}`);
    }
    expect(wrong).toEqual([]);
  });
});

test.describe("rings", () => {
  test("area on the sphere: OpenLayers' formula with radius 6,371,008.8 m", () => {
    // A 1° × 1° cell at the equator: R² · Δλ · (sin φ2 − sin φ1).
    const expected = (EARTH_RADIUS_M * EARTH_RADIUS_M * (Math.PI / 180) * Math.sin(Math.PI / 180)) / 10_000;
    expect(ringAreaHa([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]])).toBeCloseTo(expected, 4);
    // Direction and the closing point don't matter.
    expect(ringAreaHa([[0, 1], [1, 1], [1, 0], [0, 0]])).toBeCloseTo(expected, 4);
    // Near the pole the same 1° cell is much smaller.
    expect(ringAreaHa([[0, 88], [1, 88], [1, 89], [0, 89]])).toBeLessThan(expected / 30);
  });

  test("orientation, spikes, repeats, the antimeridian, area", () => {
    expect(isCounterClockwise(open([0, 0], [1, 0], [1, 1]))).toBe(true);
    expect(isCounterClockwise(open([0, 0], [1, 1], [1, 0]))).toBe(false);
    expect(isCounterClockwise(open([0, 0], [1, 0], [2, 0]))).toBeNull();
    const rep = open([0, 0], [0, 0], [1, 0], [1, 1], [1, 1], [0, 0]);
    expect(dropRepeats(rep)).toBe(2); // the closing point was dropped already
    expect(rep.n).toBe(3);
    const spiky = open([0, 0], [2, 0], [3, 0], [2, 0], [2, 2], [0, 2]);
    expect(dropSpikes(spiky)).toBe(2);
    expect(Array.from(spiky.xs.slice(0, spiky.n))).toEqual([0, 2, 2, 0]);
    expect(crossesAntimeridian(open([179.9, 0], [-179.9, 0], [-179.9, 1]))).toBe(true);
    expect(crossesAntimeridian(open([179.9, 0], [179.99, 0], [179.99, 1]))).toBe(false);
    // A bow-tie's loops cancel out in the area, but it still has a shape to check.
    const bow = open([0, 0], [0.001, 0.001], [0.001, 0], [0, 0.001]);
    expect(hasShape(bow)).toBe(true);
    expect(hasShape(open([0, 0], [1, 0], [2, 0]))).toBe(false);
  });

  test("self-intersections: crossing, touching, running along, spikes", () => {
    const kinds = (r: Ring) => ringSelfHits(r).map((h) => h.kind);
    expect(kinds(open([0, 0], [2, 2], [2, 0], [0, 2]))).toEqual(["cross"]);
    // Figure 8 touching at one corner (a vertex visited twice).
    expect(kinds(open([0, 0], [1, 0], [1, 1], [2, 1], [2, 2], [1, 2], [1, 1], [0, 1]))).toContain("touch");
    // A corner landing on another side (T).
    expect(kinds(open([0, 0], [4, 0], [4, 2], [2, 0], [0, 2]))).toContain("touch");
    // Running back along a side.
    expect(kinds(open([0, 0], [3, 0], [3, 1], [2, 1], [2, 0], [1, 0], [1, 1], [0, 1]))).toContain("overlap");
    expect(kinds(open([0, 0], [2, 0], [3, 0], [2, 0], [2, 2], [0, 2]))).toContain("spike");
    expect(kinds(open([0, 0], [2, 0], [2, 2], [0, 2]))).toEqual([]);
  });

  test("the sweep finds exactly what checking every pair finds", () => {
    const r = rng(3);
    for (let trial = 0; trial < 400; trial++) {
      // Points on a small grid: many shared corners, collinear sides and overlaps.
      const n = 5 + Math.floor(r() * 70);
      const pts: [number, number][] = [];
      for (let i = 0; i < n; i++) pts.push([Math.floor(r() * 8), Math.floor(r() * 8)]);
      const ring = open(...pts);
      dropRepeats(ring);
      if (ring.n < 4) continue;
      const got = ringSelfHits(ring, 1e9)
        .filter((h) => h.kind !== "spike")
        .map((h) => `${h.edgeA}-${h.edgeB}:${h.kind}`)
        .sort();
      const want: string[] = [];
      for (let i = 0; i < ring.n; i++)
        for (let j = i + 2; j < ring.n; j++) {
          if (i === 0 && j === ring.n - 1) continue; // neighbours through the closing side
          const i2 = (i + 1) % ring.n;
          const j2 = (j + 1) % ring.n;
          const hit = segmentHit(ring.xs[i], ring.ys[i], ring.xs[i2], ring.ys[i2], ring.xs[j], ring.ys[j], ring.xs[j2], ring.ys[j2]);
          if (hit) want.push(`${i}-${j}:${hit.kind}`);
        }
      expect(got, `trial ${trial}`).toEqual(want.sort());
    }
  });

  test("how two polygons relate", () => {
    const sq = (x: number, y: number, s = 1) => withBox(open([x, y], [x + s, y], [x + s, y + s], [x, y + s]));
    expect(partRelation(sq(0, 0), sq(5, 5)).relation).toBe("disjoint");
    expect(partRelation(sq(0, 0), sq(1, 1)).relation).toBe("touch");
    expect(partRelation(sq(0, 0), sq(1, 0)).relation).toBe("share_edge");
    expect(partRelation(sq(0, 0), sq(0.5, 0.5)).relation).toBe("overlap");
    expect(partRelation(sq(0, 0, 3), sq(1, 1)).relation).toBe("overlap"); // inside, borders apart
    expect(partRelation(sq(0, 0, 3), sq(0, 1)).relation).toBe("overlap"); // inside, sharing a side
    expect(partRelation(sq(0, 0), withBox(open([1, 1], [0, 1], [0, 0], [1, 0]))).relation).toBe("identical");
    expect(partRelation(sq(0, 0), withBox(open([0, 0], [0.5, 0], [1, 0], [1, 1], [0, 1]))).relation).toBe("identical");
  });

  test("splitting a boundary that crosses or touches itself", () => {
    const bow = splitSelfIntersecting(open([0, 0], [0.002, 0.002], [0.002, 0], [0, 0.002]), true)!;
    expect(bow).toHaveLength(2);
    for (const p of bow) expect(p.n).toBe(3);
    const eight = splitSelfIntersecting(open([0, 0], [0.001, 0], [0.001, 0.001], [0.002, 0.001], [0.002, 0.002], [0.001, 0.002], [0.001, 0.001], [0, 0.001]), true)!;
    expect(eight.map((p) => p.n)).toEqual([4, 4]);
    // Running back along itself: no clean split.
    expect(splitSelfIntersecting(open([0, 0], [0.003, 0], [0.003, 0.001], [0.002, 0.001], [0.002, 0], [0.001, 0], [0.001, 0.001], [0, 0.001]), true)).toBeNull();
    // A simple boundary is not "split" into one piece.
    expect(splitSelfIntersecting(open([0, 0], [0.001, 0], [0.001, 0.001]), true)).toBeNull();
  });
});

test.describe("fingerprints", () => {
  test("the same boundary is recognised whatever its start or direction", () => {
    const a = open([101.1, 0.5], [101.2, 0.5], [101.2, 0.6], [101.1, 0.6]);
    const rotated = open([101.2, 0.6], [101.1, 0.6], [101.1, 0.5], [101.2, 0.5]);
    const reversed = open([101.1, 0.5], [101.1, 0.6], [101.2, 0.6], [101.2, 0.5]);
    const below11cm = open([101.10000004, 0.5], [101.2, 0.5], [101.2, 0.6], [101.1, 0.6]);
    const other = open([101.1, 0.5], [101.2, 0.5], [101.2, 0.6], [101.1, 0.600001]);
    expect(ringFingerprint(rotated)).toEqual(ringFingerprint(a));
    expect(ringFingerprint(reversed)).toEqual(ringFingerprint(a));
    expect(ringFingerprint(below11cm)).toEqual(ringFingerprint(a));
    expect(ringFingerprint(other)).not.toEqual(ringFingerprint(a));
  });

  test("no collisions among 200,000 different small plots; the index finds the first", () => {
    const index = new FingerprintIndex();
    const r = rng(5);
    const seen = new Set<string>();
    let collisions = 0;
    for (let i = 0; i < 200_000; i++) {
      const x = 95 + Math.floor(r() * 3_000_000) / 1e5;
      const y = -8 + Math.floor(r() * 1_600_000) / 1e5;
      const key = `${x},${y},${i % 7}`;
      if (seen.has(key)) continue; // the same plot drawn twice by the generator
      seen.add(key);
      const ring = open([x, y], [x + 0.001, y], [x + 0.001, y + 0.001 + (i % 7) * 1e-6]);
      if (index.firstOrAdd(ringFingerprint(ring), i) !== -1) collisions += 1;
    }
    expect(collisions).toBe(0);
    const again = open([95, -8], [95.001, -8], [95.001, -7.999]);
    const first = index.firstOrAdd(ringFingerprint(again), 200_000);
    expect(index.firstOrAdd(ringFingerprint(again), 200_001)).toBe(first === -1 ? 200_000 : first);
  });
});
