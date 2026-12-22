import v8 from "node:v8";
import vm from "node:vm";
import { expect, test } from "@playwright/test";
import { CollectionValidator, fix, validate } from "../../lib/geojson";

/**
 * Speed on generated data. The limits are generous (a slow or busy machine
 * must not fail them); the times measured are printed with each test.
 */

/**
 * Memory in use after a full garbage collection: what is kept, not what is
 * waiting to be freed. Typed arrays live outside the JavaScript heap, in
 * "external" memory, so both count.
 */
function heapAfterGc(): number {
  v8.setFlagsFromString("--expose-gc");
  (vm.runInNewContext("gc") as () => void)();
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A typical plot: a simple star-shaped polygon of 5–100 points, about 1–20 ha, 6 decimals. */
function plot(r: () => number, i: number) {
  const n = 5 + Math.floor(r() * 96);
  const cx = 95 + r() * 30;
  const cy = -8 + r() * 16;
  const r0 = 0.0005 + r() * 0.002;
  const ring: number[][] = [];
  for (let k = 0; k < n; k++) {
    const a = (2 * Math.PI * k) / n;
    const d = r0 * (0.7 + 0.3 * r());
    ring.push([Math.round((cx + d * Math.cos(a)) * 1e6) / 1e6, Math.round((cy + d * Math.sin(a)) * 1e6) / 1e6]);
  }
  ring.push(ring[0]);
  return {
    type: "Feature",
    properties: { ProducerName: `Producer ${i % 500}`, ProducerCountry: "ID", ProductionPlace: `Plot ${i}` },
    geometry: { type: "Polygon", coordinates: [ring] },
  };
}

const time = <T>(f: () => T): [T, number] => {
  const t = performance.now();
  const v = f();
  return [v, performance.now() - t];
};

test("100,000 typical plots: validate and fix in seconds", () => {
  const r = rng(42);
  const features = Array.from({ length: 100_000 }, (_, i) => plot(r, i));
  const input = { type: "FeatureCollection", features };
  const positions = features.reduce((s, f) => s + f.geometry.coordinates[0].length, 0);

  const [report, validateMs] = time(() => validate(input));
  expect(report.featureCount).toBe(100_000);
  expect(report.counts.error).toBe(0);

  // Clockwise copies: every plot gets repaired, then the result is validated again.
  const clockwise = { type: "FeatureCollection", features: features.map((f) => ({ ...f, geometry: { type: "Polygon", coordinates: [[...f.geometry.coordinates[0]].reverse()] } })) };
  const [fixed, fixMs] = time(() => fix(clockwise));
  expect(fixed.fixes).toHaveLength(100_000);
  expect(fixed.report.counts.info).toBe(0);

  console.log(`100,000 plots, ${positions.toLocaleString("en-US")} positions: validate ${Math.round(validateMs)} ms, fix (with re-validation) ${Math.round(fixMs)} ms`);
  expect(validateMs).toBeLessThan(15_000);
  expect(fixMs).toBeLessThan(30_000);
});

test("rings of 5,000 points, including the worst case for the sweep", () => {
  // 200 wavy rings of 5,000 points.
  const wavy = (dx: number) => {
    const ring: number[][] = [];
    for (let k = 0; k < 5000; k++) {
      const a = (2 * Math.PI * k) / 5000;
      const d = 0.05 * (0.8 + 0.2 * Math.sin(17 * a));
      ring.push([Math.round((101 + dx + d * Math.cos(a)) * 1e6) / 1e6, Math.round((1 + d * Math.sin(a)) * 1e6) / 1e6]);
    }
    return [...ring, ring[0]];
  };
  const many = { type: "FeatureCollection", features: Array.from({ length: 200 }, (_, i) => ({ type: "Feature", properties: { ProductionPlace: "P" }, geometry: { type: "Polygon", coordinates: [wavy(i * 0.2)] } })) };
  const [report, wavyMs] = time(() => validate(many));
  expect(report.counts.error).toBe(0);

  // A sawtooth of 5,000 points whose long sides all overlap along x, so sorting by x prunes nothing:
  // every pair of sides is compared, and rejected by its y extent.
  const saw: number[][] = [];
  for (let t = 0; t < 4996; t++) saw.push([t % 2 ? 0.5 : 0, Math.round(t * 10) / 1e6]);
  saw.push([0.6, 0.04996], [0.6, -0.001], [0, -0.001], [0, -0.0005]);
  const [sawReport, sawMs] = time(() => validate({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[...saw, saw[0]]] } }));
  expect(saw.length).toBe(5000);
  expect(sawReport.features[0].issues.filter((i) => i.severity === "error")).toEqual([]);

  // A ring crossing itself thousands of times stops counting at 64 crossings.
  const knot: number[][] = [];
  for (let k = 0; k < 5000; k++) knot.push([Math.round((101 + 0.01 * Math.cos(k * 2.399)) * 1e6) / 1e6, Math.round((1 + 0.01 * Math.sin(k * 2.399)) * 1e6) / 1e6]);
  const [knotReport, knotMs] = time(() => validate({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[...knot, knot[0]]] } }));
  expect(knotReport.features[0].issues.map((i) => i.code)).toContain("self_intersection");

  console.log(`200 rings of 5,000 points: ${Math.round(wavyMs)} ms; 5,000-point sawtooth with all sides overlapping in x: ${Math.round(sawMs)} ms; 5,000-point knot: ${Math.round(knotMs)} ms`);
  expect(wavyMs).toBeLessThan(10_000);
  expect(sawMs).toBeLessThan(5_000);
  expect(knotMs).toBeLessThan(5_000);
});

test("1,000,000 features streamed one at a time", () => {
  const r = rng(7);
  const start = heapAfterGc();
  const v = new CollectionValidator({ euisFileType: "II" });
  let invalid = 0;
  const [, ms] = time(() => {
    for (let i = 0; i < 1_000_000; i++) if (!v.feature(plot(r, i), i).valid) invalid += 1;
  });
  // What the validator keeps between features (the fingerprints that find duplicate plots), measured while it is still in use.
  const keptMb = Math.round((heapAfterGc() - start) / 1e6);
  const fileIssues = v.finish();
  expect(invalid).toBe(0);
  expect(fileIssues).toEqual([]);
  console.log(`1,000,000 features (generated on the fly) through CollectionValidator: ${Math.round(ms)} ms, memory kept ${keptMb} MB`);
  expect(ms).toBeLessThan(90_000);
  expect(keptMb).toBeLessThan(200);
});
