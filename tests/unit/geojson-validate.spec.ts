import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { CollectionValidator, ISSUE_CATALOG, ISSUE_CODES, checkRing, validate, validateFeature, type Issue, type IssueCode } from "../../lib/geojson";
import { FIXTURES, X, Y, collection, fc, feature, goodSquare, multiPolygon, p6, point, polygon, ring, square, type Pos } from "./geojson-fixtures";

const codes = (issues: Issue[]) => issues.map((i) => i.code);
const readFixture = (name: string) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");

test.describe("validate(): every check", () => {
  for (const f of FIXTURES) {
    test(f.name, () => {
      const report = validate(f.input, f.options);
      const found = codes(report.issues);
      for (const code of f.expect) expect(found, `${f.name}: ${code}`).toContain(code);
      // Every issue follows the catalog and is written for people.
      for (const issue of report.issues) {
        const info = ISSUE_CATALOG[issue.code];
        if (!(issue.code === "wrong_nesting" && issue.severity === "warning")) expect(issue.severity, issue.code).toBe(info.severity);
        // The catalog's promise: "no" is never fixable, "yes" always (with its option, if it names one, on);
        // "sometimes" with its option on as well, except a crossing, which also depends on the shape.
        const optionOn = !info.option || (info.option === "truncateCoordinates" ? (f.options?.truncateCoordinates ?? f.options?.checkTruncation ?? true) : Boolean(f.options?.[info.option]));
        if (info.fix === "no") expect(issue.fixable, issue.code).toBe(false);
        if (info.fix === "yes" && optionOn) expect(issue.fixable, issue.code).toBe(true);
        if (info.fix === "sometimes" && info.option && optionOn && issue.code !== "self_intersection") expect(issue.fixable, issue.code).toBe(true);
        expect(issue.message.length, issue.code).toBeGreaterThan(10);
        expect(issue.message, issue.code).not.toMatch(/undefined|NaN|\[object/);
      }
      expect(report.valid).toBe(report.counts.error === 0);
    });
  }

  test("every issue code has a fixture", () => {
    const covered = new Set(FIXTURES.flatMap((f) => f.expect));
    const missing = ISSUE_CODES.filter((c) => !covered.has(c));
    expect(missing).toEqual([]);
  });

  test("every issue code is produced by its fixtures", () => {
    const produced = new Set<IssueCode>();
    for (const f of FIXTURES) for (const i of validate(f.input, f.options).issues) produced.add(i.code);
    expect(ISSUE_CODES.filter((c) => !produced.has(c))).toEqual([]);
  });
});

test.describe("validate(): clean data", () => {
  test("the EUIS documentation examples have no errors", () => {
    for (const name of ["euis-sample-producer.json", "euis-sample-cocoa.json"]) {
      const text = readFixture(name);
      const report = validate(text, { byteSize: Buffer.byteLength(text) });
      expect(report.counts.error, name).toBe(0);
      expect(report.valid).toBe(true);
    }
    // The Type II example passes as Type II (ProducerCountry on every feature).
    const typeII = validate(readFixture("euis-sample-cocoa.json"), { euisFileType: "II" });
    expect(typeII.counts.error).toBe(0);
  });

  test("areas match the EUIS examples' Area properties within 0.3%", () => {
    for (const name of ["euis-sample-producer.json", "euis-sample-cocoa.json"]) {
      const text = readFixture(name);
      const json = JSON.parse(text) as { features: { properties: { Area: number } }[] };
      const report = validate(text);
      report.features.forEach((f, i) => {
        const declared = json.features[i].properties.Area;
        expect(f.areaHa).not.toBeNull();
        expect(Math.abs(f.areaHa! - declared) / declared, `${name} #${i + 1}`).toBeLessThan(0.003);
      });
    }
  });

  test("an orderly plot has no issue at all", () => {
    const report = validate(fc(polygon(goodSquare())));
    expect(report.issues).toEqual([]);
    expect(report.features[0].areaHa).toBeGreaterThan(1.2);
    expect(report.features[0].areaHa).toBeLessThan(1.25);
  });

  test("concave shapes, combs, stars and straight runs of points are valid", () => {
    const L: Pos[] = ring([X, Y], [p6(X + 0.002), Y], [p6(X + 0.002), p6(Y + 0.001)], [p6(X + 0.001), p6(Y + 0.001)], [p6(X + 0.001), p6(Y + 0.002)], [X, p6(Y + 0.002)]);
    // A comb with 40 teeth (more than 24 sides: the sweep path).
    const comb: Pos[] = [[X, Y]];
    for (let t = 0; t < 40; t++) {
      const x0 = X + t * 0.0002;
      comb.push([p6(x0 + 0.0001), Y], [p6(x0 + 0.0001), p6(Y + 0.001)], [p6(x0 + 0.0002), p6(Y + 0.001)], [p6(x0 + 0.0002), Y]);
    }
    comb.push([p6(X + 0.008), p6(Y - 0.001)], [X, p6(Y - 0.001)]);
    comb.reverse(); // counter-clockwise
    const star: Pos[] = [];
    for (let k = 0; k < 60; k++) {
      const a = (2 * Math.PI * k) / 60;
      const r = k % 2 ? 0.0004 : 0.001;
      star.push([p6(X + r * Math.cos(a)), p6(Y + r * Math.sin(a))]);
    }
    const straightRun: Pos[] = ring([X, Y], [p6(X + 0.0005), Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)]);
    for (const [name, r] of [
      ["L", L],
      ["comb", comb.concat([comb[0]])],
      ["star", ring(...star)],
      ["straight run", straightRun],
    ] as const) {
      const report = validate(fc(polygon(r)));
      expect(codes(report.issues), name).toEqual([]);
    }
  });

  test("plots next to the antimeridian and near the poles are valid", () => {
    const east = square(179.9985, -16.5, 0.001);
    const west = square(-179.9995, -16.5, 0.0009);
    const north = square(20.123456, 89.99, 0.001);
    const south = square(-60.123456, -89.995, 0.001);
    for (const r of [east, west, north, south]) {
      const report = validate(fc(polygon(r)));
      expect(report.counts.error).toBe(0);
    }
    // Latitude exactly 90 is in range; a hair beyond is not.
    expect(codes(validate(fc(point(0.000001, 90))).issues)).not.toContain("coordinate_out_of_range");
    expect(codes(validate(fc(point(0.000001, 90.000001))).issues)).toContain("coordinate_out_of_range");
  });
});

test.describe("validate(): messages and locations", () => {
  test("a crossing is described in plain English with where it is", () => {
    const report = validate(fc(polygon(ring([X, Y], [p6(X + 0.001), p6(Y + 0.001)], [p6(X + 0.001), Y], [X, p6(Y + 0.001)]))));
    const issue = report.issues.find((i) => i.code === "self_intersection")!;
    expect(issue.message).toBe("The boundary crosses itself near 101.123951, 0.512841.");
    expect(issue.featureIndex).toBe(0);
    expect(issue.location?.coordinate?.[0]).toBeCloseTo(101.123951, 6);
    expect(issue.suggestion).toContain("splitSelfIntersections");
  });

  test("messages the Enterprise end-to-end tests look for are kept", () => {
    const holed = validate(fc(polygon(square(X, Y, 0.002), square(X + 0.0005, Y + 0.0005, 0.0005, true))));
    expect(holed.issues.map((i) => i.message).join(" ")).toContain("has holes, which EUIS does not accept.");
    const open = validate(fc(polygon(goodSquare().slice(0, 4))));
    expect(open.issues.map((i) => i.message).join(" ")).toContain("The boundary is not closed");
  });

  test("parts of a MultiPolygon are named, and points count from 1", () => {
    const report = validate(fc(multiPolygon([goodSquare()], [ring([p6(X + 0.01), Y], [p6(X + 0.011), Y], [p6(X + 0.011), Y], [p6(X + 0.011), p6(Y + 0.001)])])));
    const dup = report.issues.find((i) => i.code === "duplicate_position")!;
    expect(dup.message).toBe("Polygon 2: Point 3 of the boundary repeats the point before it (101.134451, 0.512341).");
    expect(dup.location).toMatchObject({ part: 1, ring: 0, position: 2, path: ["geometry", "coordinates", 1, 0, 2] });
  });

  test("duplicate plots point at the earlier feature", () => {
    const report = validate(fc(polygon(goodSquare()), polygon(square(X + 0.01, Y)), polygon([...goodSquare()].reverse())));
    const dup = report.issues.find((i) => i.code === "duplicate_geometry")!;
    expect(dup.featureIndex).toBe(2);
    expect(dup.relatedFeatureIndex).toBe(0);
    expect(dup.message).toBe("This plot has exactly the same geometry as feature 1.");
  });

  test("issues per feature are capped, the file's issues come first", () => {
    const many = collection(
      ...Array.from({ length: 3 }, () => feature({ type: "polygon", coordinates: [[["a", "b"], [X, Y, 3]]] }, { productionplace: " x ", Area: "?" })),
    );
    const report = validate(many, { maxIssuesPerFeature: 3, maxFeatures: 2 });
    expect(report.issues[0].featureIndex).toBeNull();
    for (const f of report.features) expect(f.issues.length).toBeLessThanOrEqual(3);
  });
});

test.describe("validate(): EUIS rules", () => {
  test("a point stands for 4 ha without Area, and at most 4 ha unless cattle", () => {
    const missing = validate(collection(feature(point(X, Y), { ProductionPlace: "P" })));
    expect(missing.features[0].areaHa).toBe(4);
    const big = collection(feature(point(X, Y), { ProductionPlace: "P", Area: 10 }));
    expect(codes(validate(big).issues)).toContain("point_area_too_large");
    expect(codes(validate(big, { commodity: "cattle" }).issues)).not.toContain("point_area_too_large");
    // A MultiPoint's Area is shared by its points.
    const multi = collection(feature({ type: "MultiPoint", coordinates: [[X, Y], [p6(X + 0.01), Y], [p6(X + 0.02), Y]] }, { ProductionPlace: "P", Area: 9 }));
    expect(codes(validate(multi).issues)).not.toContain("point_area_too_large");
  });

  test("Type II needs ProducerCountry on every feature; Type I doesn't", () => {
    const f = collection(feature(polygon(goodSquare()), { ProductionPlace: "P", ProducerName: "Budi" }));
    expect(codes(validate(f).issues)).not.toContain("producer_country_missing");
    expect(codes(validate(f, { euisFileType: "II" }).issues)).toContain("producer_country_missing");
  });

  test("country suggestions are offered, never applied", () => {
    const issue = validate(collection(feature(polygon(goodSquare()), { ProductionPlace: "P", ProducerCountry: "IDN" }))).issues.find((i) => i.code === "producer_country_invalid")!;
    expect(issue.fixable).toBe(false);
    expect(issue.suggestion).toBe('Use "ID".');
  });

  test("the 25 MB limit is 25,000,000 bytes and can be changed", () => {
    expect(codes(validate(fc(polygon(goodSquare())), { byteSize: 25_000_000 }).issues)).not.toContain("file_too_large");
    expect(codes(validate(fc(polygon(goodSquare())), { byteSize: 25_000_001 }).issues)).toContain("file_too_large");
    expect(codes(validate(fc(polygon(goodSquare())), { byteSize: 26_000_000, maxBytes: 25 * 1024 * 1024 }).issues)).not.toContain("file_too_large");
  });

  test("cutting to 6 decimals is checked only when coordinates have more", () => {
    // Fine as written, broken once cut: the 4th point lands on the first side.
    const notched = ring([X, Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [p6(X + 0.0005), Y + 0.00000005], [X, p6(Y + 0.001)]);
    expect(codes(validate(fc(polygon(notched))).issues)).toContain("invalid_after_truncation");
    expect(codes(validate(fc(polygon(notched)), { checkTruncation: false }).issues)).not.toContain("invalid_after_truncation");
  });
});

test.describe("CollectionValidator and checkRing", () => {
  test("streaming one feature at a time gives the same reports as validate()", () => {
    const input = collection(...FIXTURES.filter((f) => typeof f.input === "object" && (f.input as { type?: string }).type === "FeatureCollection").flatMap((f) => (f.input as { features: unknown[] }).features).slice(0, 200));
    const whole = validate(input);
    const v = new CollectionValidator();
    const streamed = (input.features as unknown[]).map((f) => v.feature(f));
    expect(streamed).toEqual(whole.features);
    expect(v.finish()).toEqual(whole.collectionIssues);
  });

  test("validateFeature checks one feature on its own", () => {
    const report = validateFeature(feature(polygon(goodSquare().slice(0, 4))), 7);
    expect(report.index).toBe(7);
    expect(report.valid).toBe(false);
    expect(codes(report.issues)).toContain("ring_not_closed");
  });

  test("checkRing answers lib/geo.ts' three questions for an open ring", () => {
    const open = goodSquare().slice(0, 4);
    expect(checkRing(open)).toMatchObject({ valid: true, duplicateVertices: false, zeroArea: false, selfIntersection: false });
    expect(checkRing(goodSquare())).toMatchObject({ valid: true, duplicateVertices: false }); // a closed ring is accepted too
    expect(checkRing([open[0], open[1], open[1], open[2], open[3]])).toMatchObject({ duplicateVertices: true });
    expect(checkRing([[X, Y], [p6(X + 0.001), Y], [p6(X + 0.002), Y]])).toMatchObject({ zeroArea: true, valid: false });
    expect(checkRing([[X, Y], [p6(X + 0.001), p6(Y + 0.001)], [p6(X + 0.001), Y], [X, p6(Y + 0.001)]])).toMatchObject({ selfIntersection: true, valid: false });
    // 0.001° is 111.195 m on a sphere of radius 6,371,008.8 m; at 0.51° N: 111.195² × cos(0.51°) m².
    expect(checkRing(open).areaHa).toBeCloseTo(1.2364, 4);
  });
});
