import { expect, test } from "@playwright/test";
import { ISSUE_CATALOG, fix, validate, type GeoJsonOptions, type Issue } from "../../lib/geojson";

/**
 * Random plots with random mistakes, many at once (a seeded generator, so a
 * failure can be reproduced). For each file and set of options:
 * - validate() and fix() don't throw, and the input is never modified;
 * - fix() leaves no more errors than there were;
 * - `fixable` means exactly: the catalog has a repair for the code and fix()
 *   leaves no issue of that code in the feature;
 * - nothing fixable is left, and a second fix() changes nothing.
 */

type Pos = (number | string)[];
type Obj = Record<string, unknown>;

/** Park–Miller style generator: the same seed gives the same files. */
function generator(seed: number) {
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)];
  return { rnd, pick };
}

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const X = 101.123451;
const Y = 0.512341;

function files(seed: number, n: number): unknown[] {
  const { rnd, pick } = generator(seed);

  const randomRing = (cx: number, cy: number): Pos[] => {
    const k = 3 + Math.floor(rnd() * 9);
    const kind = pick(["convex", "star", "random", "grid"] as const);
    const pts: Pos[] = [];
    for (let i = 0; i < k; i++) {
      const a = (i / k) * Math.PI * 2;
      let r = 0.001 + rnd() * 0.002;
      if (kind === "star" && i % 2) r *= 0.4;
      if (kind === "random") pts.push([r6(cx + (rnd() - 0.5) * 0.004), r6(cy + (rnd() - 0.5) * 0.004)]);
      else if (kind === "grid") pts.push([r6(cx + Math.floor(rnd() * 4) * 0.0005), r6(cy + Math.floor(rnd() * 4) * 0.0005)]);
      else pts.push([r6(cx + Math.cos(a) * r), r6(cy + Math.sin(a) * r)]);
    }
    pts.push(pts[0].slice());
    return pts;
  };

  const square = (cx: number, cy: number, h: number): Pos[] => [
    [r6(cx - h), r6(cy - h)],
    [r6(cx + h), r6(cy - h)],
    [r6(cx + h), r6(cy + h)],
    [r6(cx - h), r6(cy + h)],
    [r6(cx - h), r6(cy - h)],
  ];

  const mutate = (ring: Pos[]): Pos[] => {
    let r = ring.map((p) => p.slice());
    const num = (v: number | string) => Number(v);
    switch (pick(["none", "none", "reverse", "open", "repeat", "spike", "text", "extra", "decimals", "nearlyClosed", "swap", "fewer", "collinear", "decimals9"] as const)) {
      case "reverse":
        r.reverse();
        break;
      case "open":
        r.pop();
        break;
      case "repeat": {
        const i = Math.floor(rnd() * (r.length - 1));
        r.splice(i, 0, r[i].slice());
        break;
      }
      case "spike": {
        const i = 1 + Math.floor(rnd() * (r.length - 2));
        const p = r[i];
        r.splice(i + 1, 0, [r6(num(p[0]) + 0.0007), r6(num(p[1]) + 0.0003)], p.slice());
        break;
      }
      case "text": {
        const i = Math.floor(rnd() * (r.length - 1));
        r[i] = [String(r[i][0]), String(r[i][1])];
        if (i === 0) r[r.length - 1] = r[0].slice();
        break;
      }
      case "extra":
        r = r.map((p) => [...p, 12.5]);
        break;
      case "decimals":
        r = r.map((p) => [num(p[0]) + 3.3e-8, num(p[1]) - 2.7e-8]);
        r[r.length - 1] = r[0].slice();
        break;
      case "decimals9":
        r = r.map((p) => [Math.round((num(p[0]) + (rnd() - 0.5) * 2e-6) * 1e9) / 1e9, Math.round((num(p[1]) + (rnd() - 0.5) * 2e-6) * 1e9) / 1e9]);
        r[r.length - 1] = r[0].slice();
        break;
      case "nearlyClosed":
        r[r.length - 1] = [num(r[0][0]) + 4e-8, num(r[0][1])];
        break;
      case "swap":
        r = r.map((p) => [p[1], p[0], ...p.slice(2)]);
        break;
      case "fewer":
        r = r.slice(0, 3);
        break;
      case "collinear":
        r = [[X, Y], [r6(X + 0.001), Y], [r6(X + 0.002), Y], [X, Y]];
        break;
      case "none":
        break;
    }
    return r;
  };

  const geometry = (depth = 0): Obj => {
    const cx = X + (rnd() - 0.5) * 0.02;
    const cy = Y + (rnd() - 0.5) * 0.02;
    switch (
      pick(["Polygon", "Polygon", "MultiPolygon", "Point", "MultiPoint", "GeometryCollection", "LineString", "Hole", "Feature", "Nesting", "Island", "Swapped", "Copies", "Sliver"] as const)
    ) {
      case "Polygon":
        return { type: pick(["Polygon", "Polygon", "polygon"]), coordinates: [mutate(randomRing(cx, cy))] };
      case "Hole": {
        const hole = pick([square(cx, cy, 0.001).reverse(), [[r6(cx), r6(cy)], [r6(cx + 0.000001), r6(cy)], [r6(cx), r6(cy)]]]);
        return { type: "Polygon", coordinates: [mutate(square(cx, cy, 0.003)), hole] };
      }
      case "Island":
        return { type: "MultiPolygon", coordinates: [[mutate(square(cx, cy, 0.003)), square(cx, cy, 0.002).reverse()], [mutate(square(cx, cy, 0.001))]] };
      case "MultiPolygon": {
        const polys: Pos[][][] = [];
        const k = 1 + Math.floor(rnd() * 3);
        for (let i = 0; i < k; i++) polys.push([mutate(randomRing(cx + i * 0.01 * (rnd() < 0.8 ? 1 : 0), cy))]);
        if (rnd() < 0.3) polys.push(JSON.parse(JSON.stringify(polys[0])));
        if (rnd() < 0.2) polys.push([polys[0][0].slice().reverse()]);
        return { type: "MultiPolygon", coordinates: polys };
      }
      case "Swapped": {
        const ring = mutate(randomRing(cx, cy)).map((p) => [p[1], p[0], ...p.slice(2)]);
        return { type: "Polygon", coordinates: [ring] };
      }
      case "Copies": {
        const a = { type: "Polygon", coordinates: [mutate(randomRing(cx, cy))] };
        const b = { type: "Polygon", coordinates: [a.coordinates[0].slice().reverse()] };
        const c = { type: "MultiPolygon", coordinates: [[mutate(randomRing(cx + 0.0015, cy))], JSON.parse(JSON.stringify(a.coordinates))] };
        return { type: "GeometryCollection", geometries: pick([[a, b], [a, c], [a, b, c], [a, { type: "Point", coordinates: [r6(cx), r6(cy)] }]]) };
      }
      case "Sliver": {
        const h = pick([4e-7, 8e-7, 1.2e-6, 2.5e-6]);
        const ring = [[r6(cx) + 1.23e-7, r6(cy) + 3.1e-8], [r6(cx + 0.001) + 7.7e-7, r6(cy) + h], [r6(cx + 0.0005) + 4.4e-7, r6(cy) + h / 2 + 9e-8], [r6(cx) + 1.23e-7, r6(cy) + 3.1e-8]];
        return { type: "Polygon", coordinates: [rnd() < 0.5 ? ring : ring.slice().reverse()] };
      }
      case "Point":
        return { type: "Point", coordinates: rnd() < 0.2 ? [[r6(cx), r6(cy)]] : rnd() < 0.2 ? [r6(cy), r6(cx + 100)] : [r6(cx), r6(cy)] };
      case "MultiPoint": {
        const pts: Pos[] = [];
        for (let i = 0, k = 1 + Math.floor(rnd() * 4); i < k; i++) pts.push(rnd() < 0.3 && pts.length ? pts[0].slice() : [r6(cx + i * 0.001), r6(cy)]);
        return { type: "MultiPoint", coordinates: pts };
      }
      case "GeometryCollection": {
        if (depth > 1) return { type: "Point", coordinates: [r6(cx), r6(cy)] };
        const members: Obj[] = [];
        for (let i = 0, k = 1 + Math.floor(rnd() * 3); i < k; i++) members.push(geometry(depth + 1));
        return { type: "GeometryCollection", geometries: members };
      }
      case "LineString": {
        const r = randomRing(cx, cy);
        if (rnd() < 0.5) r.pop();
        return { type: "LineString", coordinates: r };
      }
      case "Feature":
        return { type: "Feature", properties: rnd() < 0.5 ? {} : { a: 1 }, geometry: geometry(depth + 1) };
      case "Nesting":
        return pick([
          { type: "Polygon", coordinates: randomRing(cx, cy) },
          { type: "MultiPolygon", coordinates: [randomRing(cx, cy)] },
          { type: "MultiPoint", coordinates: [r6(cx), r6(cy)] },
        ]);
    }
  };

  const properties = (): Obj => {
    const p: Obj = {};
    if (rnd() < 0.8) p[pick(["ProductionPlace", "productionplace", "Production Place"])] = pick(["Farm", " Farm  ", 12, "", "Farm\u0007"]);
    if (rnd() < 0.5) p.ProducerCountry = pick(["ID", "id", "IDN", "XX", " br", "BR"]);
    if (rnd() < 0.5) p.ProducerName = pick(["Ani", 3, " Ani "]);
    if (rnd() < 0.6) p[pick(["Area", "area", "AREA"])] = pick([1, 2.5, "3", "3,5", "x", 0, -1, 10, 0.00001, 50000, "2,500"]);
    return p;
  };

  const out: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const features: Obj[] = [];
    for (let k = 0, m = 1 + Math.floor(rnd() * 3); k < m; k++) {
      const f: Obj = { type: rnd() < 0.05 ? "feature" : "Feature", properties: properties(), geometry: geometry() };
      if (rnd() < 0.05) f.bbox = [0, 0, 1, 1];
      features.push(f);
    }
    if (rnd() < 0.2 && features.length > 1) features[1].geometry = JSON.parse(JSON.stringify(features[0].geometry));
    out.push({ type: "FeatureCollection", features });
  }
  return out;
}

const OPTION_SETS: GeoJsonOptions[] = [
  {},
  { truncateCoordinates: false },
  { euisFileType: "II", checkTruncation: false },
  { splitSelfIntersections: true },
  { fillHoles: true },
  { swapCoordinates: true },
  { swapCoordinates: true, closedLinesToPolygons: true, splitSelfIntersections: true, fillHoles: true },
];

for (const seed of [1, 2, 3]) {
  test(`random files with many mistakes keep validate() and fix() consistent (seed ${seed})`, () => {
    const failures: string[] = [];
    const inputs = files(seed, 1500);
    inputs.forEach((input, n) => {
      const options = OPTION_SETS[n % OPTION_SETS.length];
      const where = `seed ${seed}, file ${n}, options ${JSON.stringify(options)}`;
      try {
        const snapshot = JSON.stringify(input);
        const before = validate(input, options);
        const result = fix(input, options);
        if (JSON.stringify(input) !== snapshot) failures.push(`${where}: the input was modified`);
        if (result.report.counts.error > before.counts.error) failures.push(`${where}: ${before.counts.error} errors became ${result.report.counts.error}`);
        const key = (i: Issue) => `${i.featureIndex}:${i.code}`;
        const left = new Set(result.remaining.map(key));
        for (const i of before.issues) {
          const expected = ISSUE_CATALOG[i.code].fix !== "no" && !left.has(key(i)) && result.fixes.length > 0;
          if (i.fixable !== expected) failures.push(`${where}: "${i.code}" in feature ${i.featureIndex} fixable ${i.fixable}, expected ${expected}`);
        }
        for (const i of result.remaining) if (i.fixable) failures.push(`${where}: "${i.code}" is still fixable after fix()`);
        const again = fix(result.output, options);
        if (again.fixes.length) failures.push(`${where}: a second fix() still changed ${again.fixes.map((f) => f.code).join(", ")}`);
      } catch (e) {
        failures.push(`${where}: threw ${(e as Error).stack}`);
      }
    });
    expect(failures.slice(0, 10)).toEqual([]);
  });
}
