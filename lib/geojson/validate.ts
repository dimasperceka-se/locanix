/**
 * The checks behind validate(): the file, each feature, its geometry and its
 * EUIS properties, one feature at a time so a million features stream through
 * in seconds. The `fixable` flags set here are first estimates; the public
 * validate() in api.ts settles them by running fix()'s repair.
 */
import { ISSUE_CATALOG } from "./codes";
import { COUNTRY_CODES, suggestCountry } from "./countries";
import {
  FingerprintIndex,
  MIN_AREA_HA,
  hasShape,
  combineFingerprints,
  crossesAntimeridian,
  dropRepeats,
  dropSpikes,
  hasAtMostDecimals,
  isCollinear,
  isCounterClockwise,
  partRelations,
  pointFingerprint,
  ringAreaM2,
  ringFingerprint,
  ringSelfHits,
  splitSelfIntersecting,
  trunc6,
  withBox,
  withoutSpikes,
  type Fingerprint,
  type Ring,
  type RingBox,
} from "./geometry";
import { at, capital, count, fmt, ha, plural } from "./text";
import type { FeatureReport, GeoJsonOptions, Issue, IssueCode, IssueLocation, Severity, ValidationResult } from "./types";

export { at };

/* --------------------------------- Options -------------------------------- */

export type ResolvedOptions = {
  euisFileType: "I" | "II";
  cattle: boolean;
  byteSize: number | null;
  maxBytes: number;
  maxFeatures: number;
  maxRingPositions: number;
  maxParts: number;
  largeAreaHa: number;
  smallAreaHa: number;
  checkTruncation: boolean;
  checkDuplicates: boolean;
  maxIssuesPerFeature: number;
  truncateCoordinates: boolean;
  swapCoordinates: boolean;
  closedLinesToPolygons: boolean;
  splitSelfIntersections: boolean;
  fillHoles: boolean;
};

/** EUIS "Validation Rules", Geolocation data size: 25 MB per DDS (counted as 25,000,000 bytes, the stricter reading). */
export const EUIS_MAX_BYTES = 25_000_000;
/** EUIS "Validation Rules", Geolocation Producers information: producers per commodity. */
export const EUIS_MAX_PRODUCERS = 1000;
/** EUIS: a point stands for a plot of at most 4 ha (cattle excepted), and for 4 ha when Area is missing. */
export const POINT_MAX_HA = 4;
export const POINT_DEFAULT_HA = 4;

export function resolveOptions(o: GeoJsonOptions = {}): ResolvedOptions {
  const num = (v: number | undefined, fallback: number) => (typeof v === "number" && !Number.isNaN(v) ? v : fallback);
  return {
    euisFileType: o.euisFileType === "II" ? "II" : "I",
    cattle: typeof o.commodity === "string" && o.commodity.trim().toLowerCase() === "cattle",
    byteSize: typeof o.byteSize === "number" ? o.byteSize : null,
    maxBytes: num(o.maxBytes, EUIS_MAX_BYTES),
    maxFeatures: num(o.maxFeatures, Infinity),
    maxRingPositions: num(o.maxRingPositions, 5000),
    maxParts: num(o.maxParts, 500),
    largeAreaHa: num(o.largeAreaHa, 10_000),
    smallAreaHa: num(o.smallAreaHa, 0.01),
    checkTruncation: o.checkTruncation !== false,
    checkDuplicates: o.checkDuplicates !== false,
    maxIssuesPerFeature: Math.max(1, num(o.maxIssuesPerFeature, 50)),
    // Cutting without checking what the cut does could break a plot unnoticed: by default the two go together.
    truncateCoordinates: typeof o.truncateCoordinates === "boolean" ? o.truncateCoordinates : o.checkTruncation !== false,
    swapCoordinates: o.swapCoordinates === true,
    closedLinesToPolygons: o.closedLinesToPolygons === true,
    splitSelfIntersections: o.splitSelfIntersections === true,
    fillHoles: o.fillHoles === true,
  };
}

/* --------------------------------- Helpers -------------------------------- */

export const GEOMETRY_TYPES = ["Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon", "GeometryCollection"] as const;
export type GeometryType = (typeof GEOMETRY_TYPES)[number];
const GEOMETRY_SET: ReadonlySet<string> = new Set(GEOMETRY_TYPES);

/** The GeoJSON geometry type a string names, ignoring case; null when it names none. */
export function geometryTypeOf(t: unknown): GeometryType | null {
  if (typeof t !== "string") return null;
  if (GEOMETRY_SET.has(t)) return t as GeometryType;
  const lower = t.trim().toLowerCase();
  return GEOMETRY_TYPES.find((g) => g.toLowerCase() === lower) ?? null;
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
/** [number, number, …]: a position, as opposed to a list of positions. */
export const isPosition = (v: unknown): v is number[] => Array.isArray(v) && v.length >= 2 && typeof v[0] === "number" && typeof v[1] === "number";

/** A number written as text ("101.25", " -6.5 "); null when the text is anything else. */
export function numericText(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * An Area written as text: "3", "2.5", "2,5". A comma followed by exactly three
 * digits ("2,500") could be a thousands separator, so it is not read.
 */
export function areaText(v: string): number | null {
  const t = v.trim();
  if (/^[+-]?\d+,\d+$/.test(t)) return /,\d{3}$/.test(t) ? null : numericText(t.replace(",", "."));
  return numericText(t);
}

// Control characters, which some systems (PostgreSQL text, XML) can't store.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Text as EUIS should get it: no control characters, no spaces around it. */
export const cleanText = (s: string) => s.replace(new RegExp(CONTROL.source, "g"), " ").trim();
/** Text with spaces around it or control characters in it, that cleanText() would change into something non-empty. */
export const untidyText = (s: string) => (s !== s.trim() || CONTROL.test(s)) && cleanText(s) !== "";


const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/* ------------------------------ Feature checks ----------------------------- */

type Where = { path: (string | number)[]; part?: number; ring?: number; label: string };

type PolyPart = {
  /** The outer boundary, when it is simple and fix() leaves no holes in the polygon. */
  box: RingBox | null;
  /** Fingerprint of the outer boundary, when fix() leaves no holes in the polygon. */
  fp: Fingerprint | null;
  areaM2: number;
  /** The area means something: the outer boundary doesn't cross itself (spikes enclose nothing, so they don't matter). */
  measured: boolean;
  usable: boolean;
  where: Where;
  /** "polygon 2", "shape 3", "polygon 1 of shape 2". */
  name: string;
  /** Member of a GeometryCollection it belongs to. */
  group: number;
};
type PointInfo = { x: number; y: number; fp: Fingerprint };
type GeomInfo = {
  kind: "polygonal" | "punctual" | "linear" | "mixed" | "none";
  /** Structure readable and every coordinate usable. */
  usable: boolean;
  polys: PolyPart[];
  points: PointInfo[];
  /** Holds a Feature with properties (or a FeatureCollection), which fix() can't turn into a plain geometry. */
  blocked?: boolean;
};

const EMPTY_INFO = (): GeomInfo => ({ kind: "none", usable: false, polys: [], points: [] });

class FeatureContext {
  readonly issues: Issue[] = [];
  /** Usable positions read. */
  positions = 0;
  /** Coordinate values with more than 6 decimals. */
  offGrid = 0;
  /** Every value read has at most 5 decimals. */
  onGrid5 = true;
  /** Positions with more than two values. */
  extra = 0;
  outOfRange = 0;
  projected = 0;
  /** Every position would be in range with longitude and latitude swapped. */
  swappable = true;
  rangeIssues: Issue[] = [];
  /** "bbox" members, compared with the coordinates of their geometry once the whole feature was read. */
  bboxes: { bbox: number[]; where: Where; base: (string | number)[]; geometry: unknown }[] = [];

  constructor(
    readonly index: number,
    readonly o: ResolvedOptions,
  ) {}

  add(code: IssueCode, message: string, extra: Partial<Omit<Issue, "code" | "message" | "featureIndex">> = {}): Issue {
    const info = ISSUE_CATALOG[code];
    const defaultFixable = info.fix === "yes" ? (info.option ? Boolean(this.o[info.option as keyof ResolvedOptions]) : true) : false;
    const issue: Issue = {
      code,
      severity: extra.severity ?? info.severity,
      message,
      featureIndex: this.index,
      fixable: extra.fixable ?? defaultFixable,
    };
    if (extra.location) issue.location = extra.location;
    if (extra.count !== undefined && extra.count > 1) issue.count = extra.count;
    if (extra.relatedFeatureIndex !== undefined) issue.relatedFeatureIndex = extra.relatedFeatureIndex;
    if (extra.suggestion) issue.suggestion = extra.suggestion;
    this.issues.push(issue);
    return issue;
  }
}

const loc = (where: Where, extra: IssueLocation = {}): IssueLocation => {
  const l: IssueLocation = {};
  if (where.part !== undefined) l.part = where.part;
  if (where.ring !== undefined) l.ring = where.ring;
  Object.assign(l, extra);
  l.path = extra.path ?? where.path;
  return l;
};

/* ------------------------------- Positions -------------------------------- */

type Positions = { xs: Float64Array; ys: Float64Array; ok: boolean; offGrid: boolean };

/** Reads a list of positions, reporting problems once per list (with a count) rather than per point. */
function readPositions(list: unknown[], ctx: FeatureContext, where: Where, what: string): Positions {
  const n = list.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let ok = true;
  let offGrid = false;
  let bad = 0;
  let badAt = -1;
  let text = 0;
  let textAt = -1;
  let nonFinite = 0;
  let nonFiniteAt = -1;
  let range = 0;
  let rangeAt = -1;
  for (let i = 0; i < n; i++) {
    const p = list[i];
    if (!Array.isArray(p) || p.length < 2) {
      bad += 1;
      if (badAt < 0) badAt = i;
      ok = false;
      continue;
    }
    let x = p[0];
    let y = p[1];
    if (typeof x !== "number" || typeof y !== "number") {
      const nx = typeof x === "number" ? x : numericText(x);
      const ny = typeof y === "number" ? y : numericText(y);
      if (nx === null || ny === null) {
        bad += 1;
        if (badAt < 0) badAt = i;
        ok = false;
        continue;
      }
      text += 1;
      if (textAt < 0) textAt = i;
      x = nx;
      y = ny;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      nonFinite += 1;
      if (nonFiniteAt < 0) nonFiniteAt = i;
      ok = false;
      continue;
    }
    xs[i] = x;
    ys[i] = y;
    ctx.positions += 1;
    if (p.length > 2) ctx.extra += 1;
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    if (ax > 90 || ay > 180) ctx.swappable = false;
    if (ax > 180 || ay > 90) {
      range += 1;
      if (rangeAt < 0) rangeAt = i;
      ok = false;
      ctx.outOfRange += 1;
      if (ax > 1000 || ay > 1000) ctx.projected += 1;
      continue;
    }
    if (trunc6(x) !== x || trunc6(y) !== y) {
      offGrid = true;
      ctx.offGrid += 1;
    }
    if (ctx.onGrid5 && (!hasAtMostDecimals(x, 5) || !hasAtMostDecimals(y, 5))) ctx.onGrid5 = false;
  }
  // A Point geometry is one position: no index in the message or the path.
  const single = what === "point";
  const point = (i: number) => (single ? "The point" : `Point ${count(i + 1)} of the ${what}`);
  const pos = (i: number, coordinate?: [number, number]) =>
    single
      ? loc(where, coordinate ? { coordinate } : {})
      : loc(where, { position: i, ...(coordinate ? { coordinate } : {}), path: [...where.path, i] });
  if (bad)
    ctx.add(
      "position_invalid",
      bad === 1
        ? `${where.label}${point(badAt)} is not a pair of numbers [longitude, latitude].`
        : `${where.label}${count(bad)} points of the ${what} are not pairs of numbers [longitude, latitude], the first is point ${count(badAt + 1)}.`,
      { location: pos(badAt), count: bad },
    );
  if (text) {
    const raw = list[textAt] as unknown[];
    ctx.add(
      "coordinate_not_number",
      `${where.label}${text === 1 ? `${point(textAt)} has` : `${count(text)} points of the ${what} have`} coordinates written as text (${JSON.stringify(raw[0])}, ${JSON.stringify(raw[1])}) instead of numbers.`,
      { location: pos(textAt), count: text, fixable: true },
    );
  }
  if (nonFinite)
    ctx.add("coordinate_not_finite", `${where.label}${point(nonFiniteAt)} has a coordinate that is not a finite number.`, {
      location: pos(nonFiniteAt),
      count: nonFinite,
    });
  if (range) {
    const c: [number, number] = [xs[rangeAt], ys[rangeAt]];
    ctx.rangeIssues.push(
      ctx.add(
        "coordinate_out_of_range",
        `${where.label}${range === 1 ? `${point(rangeAt)} (${at(c[0], c[1])}) is` : `${count(range)} points of the ${what} are`} outside the valid range: longitude must be between -180 and 180 and latitude between -90 and 90${range === 1 ? "" : ` (the first is ${at(c[0], c[1])})`}.`,
        { location: pos(rangeAt, c), count: range },
      ),
    );
  }
  return { xs, ys, ok, offGrid };
}

/* ---------------------------------- Rings --------------------------------- */

type RingRead = {
  /** The open ring without repeated points, when it has at least 3 distinct corners. */
  ring: Ring | null;
  offGrid: boolean;
  /** Every point is a usable [longitude, latitude]. */
  readable: boolean;
};

/**
 * Structure of one boundary: closed, enough points, no repeats. Returns the open
 * ring when its points are usable. fix() closes and de-duplicates every
 * readable ring with at least 3 distinct corners; fewer can't be repaired, so
 * only that is reported for them.
 */
function readRing(raw: unknown, ctx: FeatureContext, where: Where, hole: boolean): RingRead {
  const what = hole ? "hole" : "boundary";
  if (!Array.isArray(raw)) {
    ctx.add("wrong_nesting", `${where.label}The ${what} is not a list of [longitude, latitude] points.`, { location: loc(where) });
    return { ring: null, offGrid: false, readable: false };
  }
  const total = raw.length;
  const pos = readPositions(raw, ctx, where, what);
  if (total > ctx.o.maxRingPositions + 1)
    ctx.add(
      "ring_too_many_positions",
      `${where.label}The ${what} has ${count(total - 1)} points; Locanix accepts up to ${count(ctx.o.maxRingPositions)} per boundary. Simplify it.`,
      { location: loc(where) },
    );
  if (!pos.ok || total === 0) {
    if (total < 4) ctx.add("ring_too_few_positions", `${where.label}The ${what} has only ${plural(total, "point")}; a polygon needs at least 4 (3 corners and the closing point).`, { location: loc(where), fixable: false });
    return { ring: null, offGrid: pos.offGrid, readable: false };
  }
  const { xs, ys } = pos;
  const last = total - 1;
  const closed = total > 1 && xs[0] === xs[last] && ys[0] === ys[last];
  const nearlyClosed = !closed && total > 1 && trunc6(xs[0]) === trunc6(xs[last]) && trunc6(ys[0]) === trunc6(ys[last]);
  let firstRepeat = -1;
  for (let i = 1; i < total && firstRepeat < 0; i++) if (xs[i] === xs[i - 1] && ys[i] === ys[i - 1]) firstRepeat = i;
  const lastAt: [number, number] = [xs[last], ys[last]];
  const repeatIndex = firstRepeat >= 0 ? firstRepeat : last;
  const repeatAt: [number, number] = [xs[repeatIndex], ys[repeatIndex]];
  const ring: Ring = { xs, ys, n: closed || nearlyClosed ? total - 1 : total };
  // Counted on the open ring, so a point equal to the closing point counts too. (Compacts xs/ys in place.)
  const removed = dropRepeats(ring);

  if (ring.n < 3) {
    ctx.add("ring_too_few_positions", `${where.label}The ${what} has only ${plural(ring.n, "distinct point")}; a polygon needs at least 3 corners.`, {
      location: loc(where),
      fixable: false,
    });
    return { ring: null, offGrid: pos.offGrid, readable: true };
  }
  if (!closed) {
    ctx.add(
      "ring_not_closed",
      nearlyClosed
        ? `${where.label}The ${what} is not exactly closed: the first and last points differ by less than 11 cm. GeoJSON needs them identical.`
        : `${where.label}The ${what} is not closed: the first and last points differ.`,
      { location: loc(where, { position: last, coordinate: lastAt, path: [...where.path, last] }) },
    );
  }
  if (removed > 0) {
    const i = repeatIndex;
    ctx.add(
      "duplicate_position",
      removed === 1
        ? `${where.label}Point ${count(i + 1)} of the ${what} repeats the point before it (${at(repeatAt[0], repeatAt[1])}).`
        : `${where.label}${count(removed)} points of the ${what} repeat the point before them, the first is point ${count(i + 1)} (${at(repeatAt[0], repeatAt[1])}).`,
      { location: loc(where, { position: i, coordinate: repeatAt, path: [...where.path, i] }), count: removed },
    );
  }
  if (total < 4)
    ctx.add("ring_too_few_positions", `${where.label}The ${what} has only ${plural(total, "point")}; a polygon needs at least 4 (3 corners and the closing point).`, {
      location: loc(where),
      fixable: true,
    });
  return { ring, offGrid: pos.offGrid, readable: true };
}

/**
 * The outer boundary as fix() leaves it before splitting: cut to 6 decimals
 * (if enabled) with the repeats that creates removed, then without spikes when
 * the rest still has a shape. `spikes`: the points fix() removes as spikes.
 */
function preparedAsFix(r: Ring, o: ResolvedOptions): { ring: Ring; spikes: number } {
  const t: Ring = { xs: r.xs.slice(0, r.n), ys: r.ys.slice(0, r.n), n: r.n };
  if (o.truncateCoordinates) {
    for (let i = 0; i < t.n; i++) {
      t.xs[i] = trunc6(t.xs[i]);
      t.ys[i] = trunc6(t.ys[i]);
    }
    dropRepeats(t);
  }
  const w = withoutSpikes(t);
  return { ring: w.ring, spikes: w.removed };
}

const enclosesArea = (r: Ring) => r.n >= 3 && ringAreaM2(r.xs, r.ys, r.n) >= MIN_AREA_HA * 10_000;

/**
 * Shape of an outer boundary: antimeridian, area, spikes, self-intersections,
 * orientation; then again at EUIS precision. `canSplit`: fix() would be free
 * to split it (the polygon has no holes once fixed).
 */
function checkOuterShape(r: Ring, offGrid: boolean, ctx: FeatureContext, where: Where, canSplit: boolean): PolyPart {
  const part: PolyPart = { box: null, fp: null, areaM2: 0, measured: false, usable: false, where, name: "", group: 0 };
  if (crossesAntimeridian(r)) {
    ctx.add(
      "crosses_antimeridian",
      `${where.label}The boundary crosses the 180° meridian (it has a side spanning more than half the globe). Cut it into two polygons, one on each side of the meridian.`,
      { location: loc(where) },
    );
    return part;
  }
  part.areaM2 = ringAreaM2(r.xs, r.ys, r.n);
  const hits = ringSelfHits(r, 64);
  if (!hasShape(r, hits)) {
    ctx.add(
      "zero_area",
      isCollinear(r)
        ? `${where.label}The points of the boundary lie on one straight line, so it encloses no area.`
        : `${where.label}The boundary encloses almost no area (${fmt(part.areaM2)} m², less than the 0.0001 ha EUIS accepts for a plot).`,
      { location: loc(where) },
    );
    return part;
  }
  part.fp = ringFingerprint(r);
  const spikes = hits.filter((h) => h.kind === "spike");
  let crossings = hits.filter((h) => h.kind !== "spike");
  if (hits.length) {
    // What fix() would leave: spikes removed (when a shape is left), then split (option).
    const { ring: prepared, spikes: spikesRemoved } = preparedAsFix(r, ctx.o);
    const simpleAfter = enclosesArea(prepared) && ringSelfHits(prepared, 1).length === 0;
    if (spikes.length && crossings.length) {
      // A spike that comes back to an earlier point also "touches" the boundary there; without the spikes it may be fine.
      const despiked: Ring = { xs: r.xs.slice(0, r.n), ys: r.ys.slice(0, r.n), n: r.n };
      dropSpikes(despiked);
      if (enclosesArea(despiked) && ringSelfHits(despiked, 1).length === 0) crossings = [];
    }
    if (spikes.length) {
      const s = spikes[0];
      ctx.add(
        "spike",
        spikes.length === 1
          ? `${where.label}The boundary goes out and straight back at ${at(s.x, s.y)} (a spike that encloses no land).`
          : `${where.label}The boundary goes out and straight back in ${count(spikes.length)} places (spikes that enclose no land), the first at ${at(s.x, s.y)}.`,
        { location: loc(where, { position: s.edgeB, coordinate: [s.x, s.y], path: [...where.path, s.edgeB] }), count: spikes.length, fixable: spikesRemoved > 0 },
      );
    }
    if (crossings.length) {
      const places = new Set(crossings.map((h) => `${h.x},${h.y}`)).size;
      const h = crossings[0];
      const verb = h.kind === "cross" ? "crosses itself" : h.kind === "touch" ? "touches itself" : "runs back along itself";
      const splittable = !simpleAfter && canSplit && ctx.o.splitSelfIntersections && prepared.n >= 3 && splitSelfIntersecting(prepared, ctx.o.truncateCoordinates) !== null;
      ctx.add(
        "self_intersection",
        places === 1
          ? `${where.label}The boundary ${verb} ${h.kind === "touch" ? "at" : "near"} ${at(h.x, h.y)}.`
          : `${where.label}The boundary crosses or touches itself in ${count(places)} places, the first ${h.kind === "touch" ? "at" : "near"} ${at(h.x, h.y)}.`,
        {
          location: loc(where, { coordinate: [h.x, h.y] }),
          count: places,
          fixable: simpleAfter || splittable,
          ...(!simpleAfter && !ctx.o.splitSelfIntersections && crossings.every((c) => c.kind !== "overlap")
            ? { suggestion: "Correct the order of the points, or run fix() with splitSelfIntersections to split the shape into separate polygons where it crosses itself." }
            : {}),
        },
      );
    }
    part.measured = crossings.length === 0;
    return part;
  }
  part.usable = true;
  part.measured = true;
  part.box = withBox(r);
  if (isCounterClockwise(r) === false)
    ctx.add("ring_orientation", `${where.label}The boundary runs clockwise; GeoJSON (RFC 7946) asks for counter-clockwise outer boundaries. EUIS accepts both.`, {
      location: loc(where),
    });
  if (offGrid && ctx.o.checkTruncation) checkTruncated(r, ctx, where, canSplit);
  return part;
}

/** The boundary as EUIS stores it (cut to 6 decimals) must still be valid. */
function checkTruncated(r: Ring, ctx: FeatureContext, where: Where, canSplit: boolean) {
  const t: Ring = { xs: new Float64Array(r.n), ys: new Float64Array(r.n), n: r.n };
  for (let i = 0; i < r.n; i++) {
    t.xs[i] = trunc6(r.xs[i]);
    t.ys[i] = trunc6(r.ys[i]);
  }
  let firstRepeat = -1;
  for (let i = 0; i < r.n && firstRepeat < 0; i++) {
    const j = i === r.n - 1 ? 0 : i + 1;
    if (t.xs[i] === t.xs[j] && t.ys[i] === t.ys[j]) firstRepeat = j;
  }
  const merged = dropRepeats(t);
  const prefix = `${where.label}After EUIS cuts the coordinates to 6 decimals,`;
  if (merged)
    ctx.add(
      "duplicate_after_truncation",
      merged === 1
        ? `${prefix} point ${count(firstRepeat + 1)} of the boundary becomes the same as the point before it (${at(r.xs[firstRepeat], r.ys[firstRepeat])}).`
        : `${prefix} ${count(merged)} points of the boundary become the same as the point before them, the first is point ${count(firstRepeat + 1)}.`,
      { location: loc(where, { position: firstRepeat, coordinate: [r.xs[firstRepeat], r.ys[firstRepeat]], path: [...where.path, firstRepeat] }), count: merged },
    );
  // fix() cuts the coordinates, then removes repeats and spikes, then splits (if asked to).
  const fixedByDefault = () => {
    if (!ctx.o.truncateCoordinates) return false;
    const p = preparedAsFix(r, ctx.o).ring;
    if (enclosesArea(p) && ringSelfHits(p, 1).length === 0) return true;
    return canSplit && ctx.o.splitSelfIntersections && p.n >= 3 && splitSelfIntersecting(p, true) !== null;
  };
  if (t.n < 3) {
    ctx.add("invalid_after_truncation", `${prefix} fewer than 3 distinct corners are left.`, { location: loc(where), fixable: false });
    return;
  }
  if (ringAreaM2(t.xs, t.ys, t.n) < MIN_AREA_HA * 10_000) {
    ctx.add("invalid_after_truncation", `${prefix} the boundary encloses almost no area.`, { location: loc(where), fixable: false });
    return;
  }
  const hits = ringSelfHits(t, 8);
  if (hits.length) {
    const h = hits[0];
    const what = h.kind === "spike" ? "goes out and straight back" : h.kind === "cross" ? "crosses itself" : h.kind === "touch" ? "touches itself" : "runs back along itself";
    ctx.add("invalid_after_truncation", `${prefix} the boundary ${what} ${h.kind === "cross" ? "near" : "at"} ${at(h.x, h.y)}. Move the points there further apart.`, {
      location: loc(where, { coordinate: [h.x, h.y] }),
      fixable: fixedByDefault(),
    });
  }
}

/* -------------------------------- Geometries ------------------------------- */

function checkPolygon(coords: unknown, ctx: FeatureContext, where: Where, name: string, group = 0): PolyPart {
  const failed: PolyPart = { box: null, fp: null, areaM2: 0, measured: false, usable: false, where, name, group };
  if (!Array.isArray(coords)) {
    ctx.add("coordinates_missing", `${where.label}The polygon has no coordinates.`, { location: loc(where) });
    return failed;
  }
  if (coords.length === 0) {
    ctx.add("empty_geometry", `${where.label}The polygon has no coordinates.`, { location: loc(where) });
    return failed;
  }
  let rings = coords;
  if (isPosition(coords[0])) {
    ctx.add("wrong_nesting", `${where.label}The polygon's points are not wrapped in a list of boundaries: GeoJSON needs one more pair of brackets around them.`, {
      location: loc(where),
      fixable: true,
    });
    rings = [coords];
  }
  const outerWhere: Where = { ...where, ring: 0, path: [...where.path, 0] };
  const outer = readRing(rings[0], ctx, outerWhere, false);
  const holes = rings.length - 1;
  let holeArea = 0;
  let degenerateHoles = 0;
  for (let k = 1; k < rings.length; k++) {
    const holeWhere: Where = { ...where, ring: k, path: [...where.path, k], label: `${where.label}${holes > 1 ? `Hole ${k}: ` : "Hole: "}` };
    const hole = readRing(rings[k], ctx, holeWhere, true);
    // A hole of fewer than 3 corners or under 1 m² encloses nothing: fix() removes it.
    const a = hole.ring ? ringAreaM2(hole.ring.xs, hole.ring.ys, hole.ring.n) : 0;
    if (hole.readable && a < MIN_AREA_HA * 10_000) degenerateHoles += 1;
    else holeArea += a;
  }
  const holesGo = holes === 0 || ctx.o.fillHoles || degenerateHoles === holes;
  if (holes > 0)
    ctx.add(
      "polygon_has_holes",
      `${where.label}The polygon has holes, which EUIS does not accept${holes > 1 ? ` (${count(holes)} holes)` : ""}. Describe the plot without holes, e.g. as two polygons that together cover the same land.`,
      {
        location: loc(where, { ring: 1, path: [...where.path, 1] }),
        count: holes,
        fixable: holesGo,
        ...(!ctx.o.fillHoles && degenerateHoles < holes
          ? { suggestion: "fix() with fillHoles removes the holes, so the plot then also covers the land inside them." }
          : {}),
      },
    );
  if (!outer.ring) return failed;
  const part = checkOuterShape(outer.ring, outer.offGrid, ctx, outerWhere, holesGo);
  part.where = where;
  part.name = name;
  part.group = group;
  part.areaM2 = Math.max(0, part.areaM2 - holeArea);
  if (holes > 0) part.usable = false; // EUIS rejects it until the holes are gone
  if (!holesGo) {
    part.box = null;
    part.fp = null;
  }
  return part;
}

function checkPoints(list: unknown[], ctx: FeatureContext, where: Where, multi: boolean): PointInfo[] {
  const pos = readPositions(list, ctx, where, multi ? "MultiPoint" : "point");
  if (!pos.ok) return [];
  const out: PointInfo[] = [];
  for (let i = 0; i < list.length; i++) out.push({ x: pos.xs[i], y: pos.ys[i], fp: pointFingerprint(pos.xs[i], pos.ys[i]) });
  return out;
}

/** "Shape 2: Polygon 1: " → "shape 2, polygon 1" */
const nameOf = (label: string) => label.replace(/: $/, "").replace(/: /g, ", ").toLowerCase();

/**
 * `group`: the member of the top GeometryCollection this geometry is in, so
 * parts of one member aren't compared twice.
 */
function checkGeometry(g: unknown, ctx: FeatureContext, base: (string | number)[], label: string, depth: number, partIndex?: number, group = 0): GeomInfo {
  const where: Where = { path: base, label, ...(partIndex !== undefined ? { part: partIndex } : {}) };
  if (!isObject(g)) {
    ctx.add("geometry_not_object", `${label}The geometry is not a GeoJSON geometry object.`, { location: loc(where) });
    return EMPTY_INFO();
  }
  const type = geometryTypeOf(g.type);
  if (!type) {
    if (typeof g.type === "string" && g.type.trim().toLowerCase() === "feature") {
      ctx.add(
        depth === 0 ? "feature_as_geometry" : "feature_in_geometry_collection",
        depth === 0
          ? `${label}The geometry is a whole Feature; it should be the geometry inside it.`
          : `${label}A GeometryCollection may hold only geometries, not a Feature.`,
        { location: loc(where), fixable: unwrappable(g) },
      );
      const inner = isObject(g.geometry) ? checkGeometry(g.geometry, ctx, [...base, "geometry"], label, depth, partIndex, group) : EMPTY_INFO();
      if (!unwrappable(g)) inner.blocked = true;
      return inner;
    }
    ctx.add(
      "unknown_geometry_type",
      typeof g.type === "string"
        ? `${label}"${g.type.slice(0, 40)}" is not a GeoJSON geometry type. EUIS accepts Point, MultiPoint, Polygon and MultiPolygon.`
        : `${label}The geometry has no "type".`,
      { location: loc(where, { path: [...base, "type"] }) },
    );
    return EMPTY_INFO();
  }
  if (g.type !== type)
    ctx.add("wrong_type_case", `${label}The geometry type is written "${String(g.type)}"; GeoJSON types are case-sensitive: "${type}".`, {
      location: loc(where, { path: [...base, "type"] }),
    });
  checkBbox(g.bbox, ctx, where, base, g);

  if (type === "GeometryCollection") return checkCollection(g, ctx, base, label, depth, partIndex, group);

  const coords = g.coordinates;
  const cwhere: Where = { ...where, path: [...base, "coordinates"] };
  if (!Array.isArray(coords)) {
    ctx.add("coordinates_missing", `${label}The ${type} has no "coordinates" list.`, { location: loc(cwhere) });
    return EMPTY_INFO();
  }

  switch (type) {
    case "Point": {
      let c: unknown[] = coords;
      if (c.length === 1 && isPosition(c[0])) {
        // The EUIS GeoJSON File Description's own Feature example writes a point this way, so EUIS probably reads it: a warning.
        ctx.add(
          "wrong_nesting",
          `${label}The point's coordinates have an extra pair of brackets: GeoJSON writes a point as [longitude, latitude], not [[longitude, latitude]].`,
          { location: loc(cwhere), fixable: true, severity: "warning" },
        );
        c = c[0] as unknown[];
      }
      if (c.length === 0) {
        ctx.add("empty_geometry", `${label}The point has no coordinates.`, { location: loc(cwhere) });
        return EMPTY_INFO();
      }
      const pts = checkPoints([c], ctx, cwhere, false);
      return { kind: "punctual", usable: pts.length === 1, polys: [], points: pts };
    }
    case "MultiPoint": {
      let list: unknown[] = coords;
      if (isPosition(coords)) {
        ctx.add("wrong_nesting", `${label}The MultiPoint's coordinates need one more pair of brackets: a list of [longitude, latitude] points.`, {
          location: loc(cwhere),
          fixable: true,
        });
        list = [coords];
      }
      if (list.length === 0) {
        ctx.add("empty_geometry", `${label}The MultiPoint has no points.`, { location: loc(cwhere) });
        return EMPTY_INFO();
      }
      if (list.length > ctx.o.maxParts)
        ctx.add("too_many_parts", `${label}The MultiPoint has ${count(list.length)} points; Locanix accepts up to ${count(ctx.o.maxParts)}.`, { location: loc(cwhere) });
      const pts = checkPoints(list, ctx, cwhere, true);
      if (list.length === 1)
        ctx.add("single_part_multi", `${label}The MultiPoint has a single point; EUIS describes a MultiPoint as two or more points. It can be a Point.`, {
          location: loc(cwhere),
        });
      const seen = new Map<string, number>();
      let dupes = 0;
      let dupAt = -1;
      pts.forEach((p, i) => {
        const key = `${p.fp[0]}:${p.fp[1]}`;
        if (seen.has(key)) {
          dupes += 1;
          if (dupAt < 0) dupAt = i;
        } else seen.set(key, i);
      });
      if (dupes)
        ctx.add(
          "duplicate_point",
          dupes === 1
            ? `${label}Point ${count(dupAt + 1)} of the MultiPoint is a copy of an earlier point (${at(pts[dupAt].x, pts[dupAt].y)}).`
            : `${label}${count(dupes)} points of the MultiPoint are copies of earlier points, the first is point ${count(dupAt + 1)}.`,
          { location: loc(cwhere, { part: dupAt, coordinate: [pts[dupAt].x, pts[dupAt].y], path: [...cwhere.path, dupAt] }), count: dupes },
        );
      return { kind: "punctual", usable: pts.length === list.length, polys: [], points: pts };
    }
    case "LineString":
    case "MultiLineString": {
      const closed = closedLines(type, coords);
      ctx.add(
        "unsupported_geometry_type",
        `${label}EUIS does not accept ${type} geometries: a production place must be a Point, MultiPoint, Polygon or MultiPolygon.${closed ? " The line ends where it starts, so it may be a plot boundary saved as a line." : ""}`,
        {
          location: loc(where, { path: [...base, "type"] }),
          fixable: closed && ctx.o.closedLinesToPolygons,
          ...(closed && !ctx.o.closedLinesToPolygons ? { suggestion: "fix() with closedLinesToPolygons turns closed lines into polygons." } : {}),
        },
      );
      // With closedLinesToPolygons, fix() makes it a polygon: check that polygon, so the report shows what fix() will face.
      if (closed && ctx.o.closedLinesToPolygons) {
        const polygon = type === "LineString" ? { type: "Polygon", coordinates: [coords] } : { type: "MultiPolygon", coordinates: coords.map((l) => [l]) };
        return checkGeometry(polygon, ctx, base, label, depth, partIndex, group);
      }
      return { kind: "linear", usable: false, polys: [], points: [] };
    }
    case "Polygon": {
      const part = checkPolygon(coords, ctx, cwhere, nameOf(label) || "polygon", group);
      return { kind: "polygonal", usable: part.usable, polys: [part], points: [] };
    }
    case "MultiPolygon": {
      let polys: unknown[] = coords;
      if (coords.length > 0 && Array.isArray(coords[0]) && isPosition((coords[0] as unknown[])[0])) {
        // A list of rings: one polygon's coordinates. With one ring it is unambiguous.
        ctx.add(
          "wrong_nesting",
          coords.length === 1
            ? `${label}The MultiPolygon's coordinates need one more pair of brackets (a list of polygons, each a list of boundaries).`
            : `${label}The MultiPolygon's coordinates are nested one level too shallow: it is unclear whether they are several polygons or one polygon with holes.`,
          { location: loc(cwhere), fixable: coords.length === 1 },
        );
        if (coords.length !== 1) return EMPTY_INFO();
        polys = [coords];
      }
      if (polys.length === 0) {
        ctx.add("empty_geometry", `${label}The MultiPolygon has no polygons.`, { location: loc(cwhere) });
        return EMPTY_INFO();
      }
      if (polys.length > ctx.o.maxParts)
        ctx.add("too_many_parts", `${label}The MultiPolygon has ${count(polys.length)} polygons; Locanix accepts up to ${count(ctx.o.maxParts)}.`, {
          location: loc(cwhere),
        });
      if (polys.length === 1)
        ctx.add("single_part_multi", `${label}The MultiPolygon has a single polygon; EUIS describes a MultiPolygon as two or more polygons. It can be a Polygon.`, {
          location: loc(cwhere),
        });
      const parts = polys.map((p, k) => {
        const partLabel = `${label}Polygon ${count(k + 1)}: `;
        return checkPolygon(p, ctx, { path: [...cwhere.path, k], part: k, label: partLabel }, nameOf(partLabel), group);
      });
      checkPartRelations(parts, ctx, label, false, true);
      return { kind: "polygonal", usable: parts.every((p) => p.usable), polys: parts, points: [] };
    }
  }
  return EMPTY_INFO();
}

function checkCollection(g: Record<string, unknown>, ctx: FeatureContext, base: (string | number)[], label: string, depth: number, partIndex?: number, group = 0): GeomInfo {
  const where: Where = { path: base, label, ...(partIndex !== undefined ? { part: partIndex } : {}) };
  const members = g.geometries;
  if (!Array.isArray(members)) {
    ctx.add("coordinates_missing", `${label}The GeometryCollection has no "geometries" list.`, { location: loc(where) });
    return EMPTY_INFO();
  }
  if (members.length === 0) {
    ctx.add("empty_geometry", `${label}The GeometryCollection is empty.`, { location: loc(where) });
    return EMPTY_INFO();
  }
  const infos = members.map((m, k) => {
    if (isObject(m) && typeof m.type === "string" && m.type.trim().toLowerCase() === "featurecollection") {
      ctx.add("feature_in_geometry_collection", `${label}Shape ${count(k + 1)}: A GeometryCollection may hold only geometries, not a FeatureCollection.`, {
        location: loc(where, { part: k, path: [...base, "geometries", k] }),
        fixable: false,
      });
      return { ...EMPTY_INFO(), blocked: true };
    }
    return checkGeometry(m, ctx, [...base, "geometries", k], `${label}Shape ${count(k + 1)}: `, depth + 1, k, depth === 0 ? k : group);
  });
  const kinds = new Set(infos.map((i) => i.kind));
  const nested = members.some((m) => isObject(m) && geometryTypeOf(m.type) === "GeometryCollection");
  const kind = kinds.size === 1 ? infos[0].kind : "mixed";
  // A Feature with properties (or a FeatureCollection) inside can't be unwrapped, so nothing is flattened.
  const blocked = infos.some((i) => i.blocked);
  const flattenable = (kind === "polygonal" || kind === "punctual") && !kinds.has("none") && !blocked;
  if (depth === 0)
    ctx.add(
      "geometry_collection",
      flattenable
        ? `${label}The geometry is a ${nested ? "nested " : ""}GeometryCollection of ${kind === "polygonal" ? "polygons" : "points"}; GeoJSON (RFC 7946) asks to use a ${kind === "polygonal" ? "MultiPolygon" : "MultiPoint"} instead, and Locanix analyzes only those.`
        : `${label}The geometry is a GeometryCollection that mixes different kinds of shapes. Use separate features, one per kind (points or polygons).`,
      { location: loc(where, { path: [...base, "type"] }), fixable: flattenable },
    );
  const polys = infos.flatMap((i) => i.polys);
  const points = infos.flatMap((i) => i.points);
  // fix() removes copies only once the collection became a MultiPolygon.
  if (depth === 0 && polys.length > 1) checkPartRelations(polys, ctx, label, true, flattenable);
  return { kind, usable: infos.every((i) => i.usable), polys, points, ...(blocked ? { blocked } : {}) };
}

/**
 * The polygons of one plot must not overlap; polygons sharing a border are
 * flagged; copies are removed by fix() (when `fixable`). In a GeometryCollection
 * (`collection`) only polygons of different members are compared, as those of
 * one MultiPolygon member were compared already.
 */
function checkPartRelations(parts: PolyPart[], ctx: FeatureContext, label: string, collection: boolean, fixable: boolean) {
  const name = (p: PolyPart) => (collection ? p.name : `polygon ${count((p.where.part ?? 0) + 1)}`);
  const copies = new Set<number>();
  const firstByFp = new Map<string, number>();
  parts.forEach((p, k) => {
    if (!p.fp) return;
    const key = `${p.fp[0]}:${p.fp[1]}`;
    const first = firstByFp.get(key);
    if (first === undefined) firstByFp.set(key, k);
    else {
      copies.add(k);
      if (!collection || parts[first].group !== p.group)
        ctx.add("duplicate_part", `${label}${capital(name(p))} is a copy of ${name(parts[first])}.`, { location: loc(p.where), fixable });
    }
  });
  const usable = parts.map((p, k) => ({ p, k })).filter(({ p, k }) => p.box && !copies.has(k));
  if (usable.length < 2) return;
  for (const r of partRelations(usable.map(({ p }) => p.box!))) {
    const a = usable[r.a].p;
    const b = usable[r.b].p;
    if (collection && a.group === b.group) continue;
    const near = r.x !== undefined && r.y !== undefined ? ` near ${at(r.x, r.y)}` : "";
    const coordinate = r.x !== undefined && r.y !== undefined ? { coordinate: [r.x, r.y] as [number, number] } : {};
    if (r.relation === "overlap")
      ctx.add("parts_overlap", `${label}${capital(name(a))} and ${name(b)} overlap${near}. The parts of one plot must not overlap.`, {
        location: loc(b.where, coordinate),
      });
    else if (r.relation === "identical")
      ctx.add("duplicate_part", `${label}${capital(name(b))} has the same boundary as ${name(a)}.`, { location: loc(b.where), fixable });
    else if (r.relation === "share_edge")
      ctx.add(
        "parts_share_edge",
        `${label}${capital(name(a))} and ${name(b)} share part of their border${near}. Some validity checks reject this; if EUIS does, merge them into one polygon or put them in separate features.`,
        { location: loc(b.where, coordinate) },
      );
  }
}

/** A LineString or MultiLineString whose every line ends where it starts (at least 4 points): a boundary saved as a line. */
export function closedLines(type: "LineString" | "MultiLineString", coords: unknown): boolean {
  if (!Array.isArray(coords)) return false;
  const lines: unknown[] = type === "LineString" ? [coords] : coords;
  return (
    lines.length > 0 &&
    lines.every((l) => {
      if (!Array.isArray(l) || l.length < 4 || !l.every(isPosition)) return false;
      const a = l[0] as number[];
      const b = l[l.length - 1] as number[];
      return a[0] === b[0] && a[1] === b[1];
    })
  );
}

/** A Feature nested where a geometry belongs can be replaced by its geometry when it carries no properties. */
export function unwrappable(f: Record<string, unknown>): boolean {
  if (typeof f.type !== "string" || f.type.trim().toLowerCase() !== "feature" || !isObject(f.geometry)) return false;
  const p = f.properties;
  return p === undefined || p === null || (isObject(p) && Object.keys(p).length === 0);
}

/** A "bbox" of 4 (or, for 3D data, 6) finite numbers. */
export const bboxShapeOk = (bbox: unknown): bbox is number[] =>
  Array.isArray(bbox) && (bbox.length === 4 || bbox.length === 6) && bbox.every((v) => typeof v === "number" && Number.isFinite(v));

/** `geometry`: what the bbox must contain (the geometry it belongs to, or the Feature's geometry). */
function checkBbox(bbox: unknown, ctx: FeatureContext, where: Where, base: (string | number)[], geometry: unknown) {
  if (bbox === undefined) return;
  if (!bboxShapeOk(bbox)) {
    ctx.add("bbox_invalid", `${where.label}The "bbox" is not a list of 4 numbers [west, south, east, north].`, { location: loc(where, { path: [...base, "bbox"] }) });
    return;
  }
  ctx.bboxes.push({ bbox, where, base, geometry });
}

/** Does the bbox contain every position of the geometry? West greater than east (crossing the antimeridian, RFC 7946 §5.2) is not compared. */
export function bboxContains(bbox: number[], geometry: unknown): boolean {
  const ext = extentOf(geometry);
  if (!ext) return true;
  const dims = bbox.length / 2;
  const [w, s] = bbox;
  const e = bbox[dims];
  const n = bbox[dims + 1];
  if (w > e) return true;
  return ext[0] >= w && ext[2] <= e && ext[1] >= s && ext[3] <= n;
}

function settleBboxes(ctx: FeatureContext) {
  for (const b of ctx.bboxes) {
    if (!bboxContains(b.bbox, b.geometry))
      ctx.add("bbox_invalid", `${b.where.label}The "bbox" [${b.bbox.map(fmt).join(", ")}] does not contain all the coordinates.`, {
        location: loc(b.where, { path: [...b.base, "bbox"] }),
      });
  }
}

/**
 * [west, south, east, north] of the usable positions of a geometry (numbers or
 * numbers written as text, within ±180/±90), or null when it has none.
 */
export function extentOf(geometry: unknown): [number, number, number, number] | null {
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  const num = (v: unknown) => (typeof v === "number" ? v : numericText(v));
  const walk = (v: unknown, depth: number) => {
    if (!Array.isArray(v) || depth > 6) return;
    if (v.length >= 2 && !Array.isArray(v[0])) {
      const x = num(v[0]);
      const y = num(v[1]);
      if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) return;
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
      return;
    }
    for (const item of v) walk(item, depth + 1);
  };
  const visit = (g: unknown, depth: number) => {
    if (!isObject(g) || depth > 8) return;
    if (Array.isArray(g.geometries)) for (const m of g.geometries) visit(m, depth + 1);
    else if (isObject(g.geometry)) visit(g.geometry, depth + 1);
    else walk(g.coordinates, 0);
  };
  visit(geometry, 0);
  return Number.isFinite(box[0]) ? box : null;
}

/* -------------------------------- Properties ------------------------------- */

const EUIS_KEYS = ["ProducerName", "ProducerCountry", "ProductionPlace", "Area"] as const;
type EuisKey = (typeof EUIS_KEYS)[number];
export const normKey = (k: string) => k.toLowerCase().replace(/[\s_.\-]/g, "");
export const EUIS_KEY_BY_NORM: ReadonlyMap<string, EuisKey> = new Map(EUIS_KEYS.map((k) => [normKey(k), k]));

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/** EUIS property names and values. Returns the hectares a point geometry stands for, or null. */
function checkProperties(props: Record<string, unknown> | null, ctx: FeatureContext, geo: GeomInfo, polygonHa: number | null): number | null {
  const o = ctx.o;
  const values: Partial<Record<EuisKey, unknown>> = {};
  const where = (key: string): IssueLocation => ({ path: ["properties", key] });
  if (props) {
    const renamed = new Set<EuisKey>();
    for (const key of Object.keys(props)) {
      const canonical = EUIS_KEY_BY_NORM.get(normKey(key));
      if (!canonical) continue;
      if (key === canonical) {
        values[canonical] = props[key];
        continue;
      }
      if (hasOwn(props, canonical)) {
        if (!same(props[canonical], props[key]))
          ctx.add("property_name_conflict", `The properties "${key}" and "${canonical}" differ; EUIS reads only "${canonical}" (property names are case-sensitive).`, {
            location: where(key),
          });
        continue;
      }
      if (renamed.has(canonical)) {
        ctx.add("property_name_conflict", `Two properties could be meant as "${canonical}", among them "${key}"; keep only one, spelled exactly "${canonical}".`, {
          location: where(key),
        });
        continue;
      }
      renamed.add(canonical);
      values[canonical] = props[key];
      ctx.add("property_name_case", `EUIS ignores the property "${key}": property names are case-sensitive. Rename it to "${canonical}".`, { location: where(key) });
    }
    if (hasOwn(props, "geometry"))
      ctx.add("reserved_property_name", `The properties include one named "geometry", which EUIS treats as an invalid property name. Rename or remove it.`, {
        location: where("geometry"),
      });
  }
  const keyOf = (k: EuisKey) => {
    if (!props || hasOwn(props, k)) return k;
    return Object.keys(props).find((key) => EUIS_KEY_BY_NORM.get(normKey(key)) === k) ?? k;
  };

  const textValue = (k: "ProducerName" | "ProductionPlace" | "ProducerCountry") => {
    const v = values[k];
    if (typeof v === "string" && untidyText(v))
      ctx.add("property_whitespace", `${k} has spaces or control characters around or inside its text ("${v.slice(0, 60)}").`, { location: where(keyOf(k)) });
    return v;
  };

  // ProducerCountry: ISO 3166-1 alpha-2, required per feature in Type II files.
  const country = textValue("ProducerCountry");
  if (blank(country)) {
    if (o.euisFileType === "II")
      ctx.add("producer_country_missing", "ProducerCountry is missing. EUIS Type II files need the two-letter country of production on every feature, e.g. \"ID\".", {
        location: where("ProducerCountry"),
      });
  } else if (typeof country !== "string") {
    ctx.add("producer_country_invalid", `ProducerCountry must be a two-letter ISO country code such as "ID", not ${JSON.stringify(country)?.slice(0, 40)}.`, {
      location: where(keyOf("ProducerCountry")),
      fixable: false,
    });
  } else {
    const t = cleanText(country);
    const code = t.toUpperCase();
    if (COUNTRY_CODES.has(code)) {
      if (code !== t)
        ctx.add("producer_country_invalid", `ProducerCountry "${t}" must be written in capitals: "${code}".`, { location: where(keyOf("ProducerCountry")), fixable: true });
    } else {
      const hint = suggestCountry(t);
      ctx.add("producer_country_invalid", `ProducerCountry "${t.slice(0, 40)}" is not an ISO 3166-1 two-letter country code.${hint ? ` Did you mean "${hint}"?` : ""}`, {
        location: where(keyOf("ProducerCountry")),
        fixable: false,
        ...(hint ? { suggestion: `Use "${hint}".` } : {}),
      });
    }
  }

  for (const k of ["ProducerName", "ProductionPlace"] as const) {
    const v = textValue(k);
    if (blank(v)) {
      if (k === "ProducerName" && o.euisFileType === "II")
        ctx.add("producer_name_missing", "ProducerName is missing. EUIS Type II files group plots by ProducerName and ProducerCountry.", { location: where(k) });
      if (k === "ProductionPlace")
        ctx.add("production_place_missing", "ProductionPlace is missing. EUIS recommends naming each production place.", { location: where(k) });
    } else if (typeof v !== "string") {
      const convertible = typeof v === "number" && Number.isFinite(v);
      ctx.add("property_not_string", `${k} should be text; it is ${convertible ? `the number ${v}` : `a ${Array.isArray(v) ? "list" : typeof v}`}.`, {
        location: where(keyOf(k)),
        fixable: convertible,
      });
    }
  }

  // Area: a number of hectares. For points it is the plot's size (EUIS uses 4 ha when it is missing).
  // A MultiPoint's Area is shared by its distinct points: a copy of a point is the same place (and fix() removes it).
  const spots = geo.kind === "punctual" ? new Set(geo.points.map((p) => `${p.fp[0]}:${p.fp[1]}`)).size : 0;
  const raw = values.Area;
  let area: number | null = null;
  if (blank(raw)) {
    if (geo.kind === "punctual")
      ctx.add(
        "point_area_missing",
        `The point has no "Area"; EUIS will count it as ${POINT_DEFAULT_HA} ha${spots > 1 ? " per point" : ""}. Give the plot's real size in hectares.`,
        { location: where("Area") },
      );
  } else if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) ctx.add("area_invalid", `Area must be a positive number of hectares; it is ${raw}.`, { location: where(keyOf("Area")) });
    else area = raw;
  } else if (typeof raw === "string") {
    const n = areaText(raw);
    ctx.add(
      "area_not_number",
      `Area is written as text ("${raw.slice(0, 30)}"); EUIS needs a number (Area: 3, not "3"), otherwise it reads the area as 0.${n === null ? " Write the number of hectares only." : ""}`,
      { location: where(keyOf("Area")), fixable: n !== null && n > 0 },
    );
    if (n !== null && n <= 0) ctx.add("area_invalid", `Area must be a positive number of hectares; it is ${n}.`, { location: where(keyOf("Area")) });
    else if (n !== null) area = n;
  } else {
    ctx.add("area_not_number", `Area must be a number of hectares, not ${Array.isArray(raw) ? "a list" : typeof raw}.`, { location: where(keyOf("Area")), fixable: false });
  }

  if (geo.kind === "punctual" && spots > 0) {
    if (area !== null) {
      if (area < MIN_AREA_HA)
        ctx.add("point_area_too_small", `Area is ${area} ha; EUIS needs at least ${MIN_AREA_HA} ha (1 m²).`, { location: where(keyOf("Area")) });
      const each = area / spots;
      if (!o.cattle && each > POINT_MAX_HA + 1e-9)
        ctx.add(
          "point_area_too_large",
          `${spots > 1 ? `Each of the ${count(spots)} points stands for ${ha(each)}` : `The point stands for ${ha(area)}`}; EUIS accepts points only for plots of up to ${POINT_MAX_HA} ha (except cattle). Describe the plot with a polygon.`,
          { location: where(keyOf("Area")) },
        );
      return area;
    }
    return POINT_DEFAULT_HA * spots;
  }
  if (geo.kind === "polygonal" && area !== null && polygonHa !== null && polygonHa > 0) {
    const diff = Math.abs(area - polygonHa);
    if (diff > Math.max(0.1 * polygonHa, 0.01)) {
      const ratio = area / polygonHa;
      ctx.add("area_mismatch", `The Area property says ${ha(area)}, but the boundary measures ${ha(polygonHa)}.`, {
        location: where(keyOf("Area")),
        ...(ratio > 5000 && ratio < 20000 ? { suggestion: "Area must be in hectares; the value looks like square metres." } : {}),
      });
    }
  }
  return null;
}

/* --------------------------------- Feature --------------------------------- */

/**
 * One feature checked on its own. `codes` and `errors` count every issue found,
 * including those beyond maxIssuesPerFeature, so fix() can compare before and
 * after.
 */
export type FeatureCheck = { report: FeatureReport; fingerprint: Fingerprint | null; producer: string | null; codes: Set<IssueCode>; errors: number };

function checked(ctx: FeatureContext, report: FeatureReport, fingerprint: Fingerprint | null, producer: string | null): FeatureCheck {
  let errors = 0;
  const codes = new Set<IssueCode>();
  for (const i of ctx.issues) {
    codes.add(i.code);
    if (i.severity === "error") errors += 1;
  }
  return { report, fingerprint, producer, codes, errors };
}

function finishFeature(ctx: FeatureContext, geometryType: string | null, areaHa: number | null): FeatureReport {
  settleBboxes(ctx);
  const o = ctx.o;
  if (ctx.outOfRange) {
    const all = ctx.outOfRange === ctx.positions;
    if (all && ctx.projected === ctx.outOfRange) {
      for (const issue of ctx.rangeIssues) {
        issue.code = "projected_coordinates";
        issue.message = `${issue.message.replace(/ outside the valid range:.*$/, "")} far outside longitude/latitude: the coordinates look like metres in a projected system (such as UTM or Web Mercator). Convert the file to WGS 84 (EPSG:4326) longitude/latitude.`;
        issue.fixable = false;
      }
    } else if (ctx.swappable) {
      for (const issue of ctx.rangeIssues) {
        issue.fixable = o.swapCoordinates;
        issue.suggestion = o.swapCoordinates
          ? "Longitude and latitude are swapped; fix() swaps them back."
          : "Longitude and latitude seem to be swapped (GeoJSON wants longitude first). fix() with swapCoordinates swaps them back.";
      }
    }
  }
  if (ctx.extra)
    ctx.add("extra_coordinate_values", `${plural(ctx.extra, "point has", "points have")} more than two values (e.g. an altitude). EUIS uses only longitude and latitude.`, {
      count: ctx.extra,
    });
  if (ctx.offGrid)
    ctx.add("coordinate_precision_high", `${plural(ctx.offGrid, "point has", "points have")} more than 6 decimals. EUIS keeps 6 decimals (about 11 cm) and cuts the rest.`, {
      count: ctx.offGrid,
    });
  if (ctx.positions > 0 && ctx.onGrid5 && ctx.outOfRange === 0)
    ctx.add(
      "coordinate_precision_low",
      "The coordinates have at most 5 decimals (about 1 m or coarser). The EUDR asks for at least 6 decimal digits; check that the points weren't rounded.",
    );

  const sorted = ctx.issues
    .map((issue, i) => ({ issue, i }))
    .sort((a, b) => SEVERITY_RANK[a.issue.severity] - SEVERITY_RANK[b.issue.severity] || a.i - b.i)
    .map((x) => x.issue)
    .slice(0, o.maxIssuesPerFeature);
  return {
    index: ctx.index,
    valid: !sorted.some((i) => i.severity === "error") && !ctx.issues.some((i) => i.severity === "error"),
    issues: sorted,
    geometryType,
    areaHa,
  };
}

function featureFingerprint(geo: GeomInfo): Fingerprint | null {
  if (!geo.usable) return null;
  if (geo.kind === "polygonal") {
    const fps = geo.polys.map((p) => p.fp);
    return fps.every((f) => f) ? combineFingerprints(2, fps as Fingerprint[]) : null;
  }
  if (geo.kind === "punctual") return combineFingerprints(1, geo.points.map((p) => p.fp));
  return null;
}

/** Checks one element of "features" on its own; `fixable` is validate()'s first estimate (see settle in api.ts). */
export function checkFeature(raw: unknown, index: number, o: ResolvedOptions): FeatureCheck {
  const ctx = new FeatureContext(index, o);
  const none = (geometryType: string | null = null): FeatureCheck => checked(ctx, finishFeature(ctx, geometryType, null), null, null);
  if (!isObject(raw)) {
    ctx.add("feature_not_object", `This entry of the "features" list is ${Array.isArray(raw) ? "a list" : raw === null ? "null" : `a ${typeof raw}`}, not a GeoJSON Feature.`);
    return none();
  }
  let feature: Record<string, unknown> = raw;
  const t = raw.type;
  if (t !== "Feature") {
    const lower = typeof t === "string" ? t.trim().toLowerCase() : "";
    if (lower === "feature") {
      ctx.add("wrong_type_case", `The type is written "${String(t)}"; GeoJSON types are case-sensitive: "Feature".`, { location: { path: ["type"] } });
    } else if (lower === "featurecollection") {
      ctx.add("nested_feature_collection", "This entry is itself a FeatureCollection; the \"features\" list must hold Features only.");
      return none();
    } else if (geometryTypeOf(t)) {
      ctx.add("not_a_feature", `This entry is a bare ${geometryTypeOf(t)} geometry; it must be wrapped in a Feature ({"type": "Feature", "properties": {…}, "geometry": …}).`, {
        location: { path: ["type"] },
        fixable: true,
      });
      feature = { type: "Feature", properties: {}, geometry: raw };
    } else if (t === undefined && hasOwn(raw, "geometry")) {
      ctx.add("not_a_feature", 'This entry has no "type"; a Feature needs "type": "Feature".', { location: { path: ["type"] }, fixable: true });
    } else {
      ctx.add("not_a_feature", `This entry has the type ${t === undefined ? "(none)" : JSON.stringify(t).slice(0, 40)}, not "Feature".`, { location: { path: ["type"] } });
      return none();
    }
  }

  let props: Record<string, unknown> | null = null;
  if (!hasOwn(feature, "properties")) ctx.add("properties_missing", 'The Feature has no "properties" member; GeoJSON requires one (it may be empty).');
  else if (isObject(feature.properties)) props = feature.properties;
  else if (feature.properties !== null)
    ctx.add("properties_not_object", `The "properties" of the Feature must be an object, not ${Array.isArray(feature.properties) ? "a list" : `a ${typeof feature.properties}`}.`, {
      location: { path: ["properties"] },
    });
  checkBbox(feature.bbox, ctx, { path: [], label: "" }, [], feature.geometry);

  const g = feature.geometry;
  const geometryType = isObject(g) && typeof g.type === "string" ? g.type.slice(0, 40) : null;
  let geo = EMPTY_INFO();
  if (!hasOwn(feature, "geometry")) ctx.add("geometry_missing", 'The Feature has no "geometry".');
  else if (g === null) ctx.add("geometry_null", "The Feature has no geometry (null), so it has no location to declare.", { location: { path: ["geometry"] } });
  else geo = checkGeometry(g, ctx, ["geometry"], "", 0);

  let polygonHa: number | null = null;
  if (geo.kind === "polygonal" && geo.polys.length && geo.polys.every((p) => p.measured)) polygonHa = geo.polys.reduce((s, p) => s + p.areaM2, 0) / 10_000;
  const pointHa = checkProperties(props, ctx, geo, polygonHa);
  const areaHa = geo.kind === "punctual" ? (geo.points.length ? pointHa : null) : polygonHa;

  if (polygonHa !== null && geo.kind === "polygonal") {
    if (polygonHa > o.largeAreaHa)
      ctx.add("area_very_large", `The plot measures ${ha(polygonHa)}, which is unusually large for one plot of land. Check that it is a single plot and that the coordinates are right.`);
    else if (polygonHa >= MIN_AREA_HA && polygonHa < o.smallAreaHa)
      ctx.add("area_very_small", `The plot measures only ${fmt(polygonHa * 10_000)} m². Check the coordinates.`);
  }

  let producer: string | null = null;
  if (o.euisFileType === "II" && props) {
    const name = props.ProducerName;
    const cc = props.ProducerCountry;
    producer = `${typeof name === "string" ? cleanText(name) : ""}\u0000${typeof cc === "string" ? cleanText(cc).toUpperCase() : ""}`;
  }
  return checked(ctx, finishFeature(ctx, geometryType, areaHa), featureFingerprint(geo), producer);
}

/* -------------------------------- Collection ------------------------------- */

/**
 * Settles the `fixable` flags of a feature's report (api.ts runs the repair to
 * see what it really removes). validate.ts can't do it itself: fix.ts builds on
 * this module.
 */
export type Settle = (report: FeatureReport, raw: unknown, o: ResolvedOptions) => void;

/**
 * Checks a FeatureCollection one feature at a time (the public
 * CollectionValidator in api.ts adds the repair check through `settle`).
 */
export class CollectionChecker {
  readonly options: ResolvedOptions;
  private readonly seen: FingerprintIndex | null;
  private readonly producers = new Set<string>();
  private producersOver = false;
  private count = 0;

  constructor(
    options?: GeoJsonOptions,
    private readonly settle?: Settle,
  ) {
    this.options = resolveOptions(options);
    this.seen = this.options.checkDuplicates ? new FingerprintIndex() : null;
  }

  /** Checks one element of "features"; `index` defaults to the number of features seen so far. */
  feature(raw: unknown, index = this.count): FeatureReport {
    this.count = Math.max(this.count, index + 1);
    const { report, fingerprint, producer } = checkFeature(raw, index, this.options);
    this.settle?.(report, raw, this.options);
    if (fingerprint && this.seen) {
      const first = this.seen.firstOrAdd(fingerprint, index);
      if (first >= 0 && first !== index) {
        report.issues.push({
          code: "duplicate_geometry",
          severity: ISSUE_CATALOG.duplicate_geometry.severity,
          message: `This plot has exactly the same geometry as feature ${count(first + 1)}.`,
          featureIndex: index,
          fixable: false,
          relatedFeatureIndex: first,
        });
      }
    }
    if (producer !== null && !this.producersOver) {
      this.producers.add(producer);
      if (this.producers.size > EUIS_MAX_PRODUCERS) this.producersOver = true;
    }
    return report;
  }

  /** Problems of the collection as a whole, once every feature was checked. */
  finish(): Issue[] {
    const out: Issue[] = [];
    const issue = (code: IssueCode, message: string): Issue => ({ code, severity: ISSUE_CATALOG[code].severity, message, featureIndex: null, fixable: false });
    if (this.count === 0) out.push(issue("empty_collection", "The file has no features: EUIS needs at least one point or polygon."));
    if (this.count > this.options.maxFeatures)
      out.push(issue("too_many_features", `The file has ${count(this.count)} features; at most ${count(this.options.maxFeatures)} are accepted here. Split it into smaller files.`));
    if (this.producersOver)
      out.push(
        issue(
          "too_many_producers",
          `The file has more than ${count(EUIS_MAX_PRODUCERS)} producers (different ProducerName and ProducerCountry pairs); EUIS accepts up to ${count(EUIS_MAX_PRODUCERS)} per commodity.`,
        ),
      );
    return out;
  }
}

/** A legacy "crs" name that means WGS 84 longitude/latitude. */
export const CRS84 = /(crs84|crs:84|epsg:{1,2}4326|epsg\/0\/4326|wgs[ _-]?84)/i;

/**
 * Checks GeoJSON text or a parsed value: a FeatureCollection (the EUIS form), a
 * single Feature or a bare geometry. The public validate() in api.ts passes
 * `settle`.
 */
export function checkGeoJson(input: unknown, options?: GeoJsonOptions, settle?: Settle): ValidationResult {
  const o = resolveOptions(options);
  const collection: Issue[] = [];
  const top = (code: IssueCode, message: string, extra: Partial<Issue> = {}): Issue => {
    const issue: Issue = { code, severity: ISSUE_CATALOG[code].severity, message, featureIndex: null, fixable: ISSUE_CATALOG[code].fix === "yes", ...extra };
    collection.push(issue);
    return issue;
  };
  const result = (features: FeatureReport[]): ValidationResult => {
    const issues = [...collection, ...features.flatMap((f) => f.issues)];
    const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
    for (const i of issues) counts[i.severity] += 1;
    return {
      valid: counts.error === 0,
      featureCount: features.length,
      validFeatureCount: features.filter((f) => f.valid).length,
      counts,
      collectionIssues: collection,
      features,
      issues,
    };
  };

  if (o.byteSize !== null && o.byteSize > o.maxBytes)
    top(
      "file_too_large",
      `The file is ${(o.byteSize / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB; EUIS accepts up to ${(o.maxBytes / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB of geolocation per statement. Split it, or use fewer points on straight sides and points instead of polygons for plots under 4 ha.`,
    );

  let root = input;
  if (typeof input === "string") {
    const text = input.replace(/^\uFEFF/, "");
    if (!text.trim()) {
      top("invalid_json", "The file is empty.");
      return result([]);
    }
    try {
      root = JSON.parse(text);
    } catch (e) {
      top("invalid_json", `The file is not valid JSON (${(e as Error).message.replace(/^JSON\.parse: /, "")}). A bracket, comma or quote is probably missing or extra.`);
      return result([]);
    }
  }
  if (!isObject(root)) {
    top("not_an_object", "The file is not a GeoJSON object: it must start with { and have a \"type\".");
    return result([]);
  }

  const crs = root.crs;
  if (crs !== undefined && crs !== null) {
    const name = isObject(crs) && isObject(crs.properties) && typeof crs.properties.name === "string" ? crs.properties.name : JSON.stringify(crs).slice(0, 80);
    if (CRS84.test(name)) top("crs_member", 'The file has a "crs" member; GeoJSON (RFC 7946) no longer uses it, as coordinates are always WGS 84. It can be removed.');
    else top("crs_not_wgs84", `The file says its coordinates are in "${name}". EUIS accepts only WGS 84 longitude/latitude (EPSG:4326): convert the file first.`);
  }
  if (root.bbox !== undefined && !bboxShapeOk(root.bbox))
    top("bbox_invalid", 'The file\'s "bbox" is not a list of 4 numbers [west, south, east, north].');

  const validator = new CollectionChecker(options, settle);
  const t = root.type;
  const lower = typeof t === "string" ? t.trim().toLowerCase() : "";
  if (lower === "featurecollection") {
    if (t !== "FeatureCollection") top("wrong_type_case", `The type is written "${String(t)}"; GeoJSON types are case-sensitive: "FeatureCollection".`);
    if (!Array.isArray(root.features)) {
      top("features_missing", 'The FeatureCollection has no "features" list.');
      return result([]);
    }
    const features = root.features.map((f, i) => validator.feature(f, i));
    collection.push(...validator.finish());
    return result(features);
  }
  if (lower === "feature" || geometryTypeOf(t)) {
    top("not_feature_collection", `The file is a single ${lower === "feature" ? "Feature" : geometryTypeOf(t)}, not a FeatureCollection as EUIS expects.`);
    const element = lower === "feature" ? root : { type: "Feature", properties: {}, geometry: root };
    const features = [validator.feature(element, 0)];
    collection.push(...validator.finish());
    return result(features);
  }
  top("unknown_type", typeof t === "string" ? `"${t.slice(0, 40)}" is not a GeoJSON type.` : 'The file has no "type"; a GeoJSON file starts with {"type": "FeatureCollection", …}.');
  return result([]);
}
