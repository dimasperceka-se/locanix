import { COUNTRY_CODES } from "./countries";
import {
  MIN_AREA_HA,
  crossesAntimeridian,
  dropRepeats,
  hasShape,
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
import { count, ha, plural } from "./text";
import type { AppliedFix, GeoJsonOptions, IssueCode, IssueLocation } from "./types";
import {
  CRS84,
  EUIS_KEY_BY_NORM,
  areaText,
  bboxContains,
  bboxShapeOk,
  cleanText,
  closedLines,
  extentOf,
  geometryTypeOf,
  hasOwn,
  isObject,
  isPosition,
  normKey,
  numericText,
  resolveOptions,
  untidyText,
  checkFeature,
  unwrappable,
  type ResolvedOptions,
} from "./validate";

/**
 * Repairs that keep the meaning of the data. Every change is listed in
 * `fixes`; whatever needs a person's judgement is left alone and reported in
 * `remaining`.
 *
 * Each feature is repaired on its own, again and again until nothing changes
 * (one repair can make room for another), and the result is kept only when
 * the feature has no more errors than before; otherwise the reshaping options
 * are dropped, and then the feature is left as it is (repairFeature). validate()
 * runs the same repair to mark an issue `fixable` only when it really goes.
 *
 * A plot never moves by more than EUIS itself moves it: cutting coordinates
 * to 6 decimals (under 11 cm) is the only change to a position, apart from
 * swapping longitude and latitude (swapCoordinates option) and the crossing
 * points added when a boundary is split (splitSelfIntersections option).
 */

type Obj = Record<string, unknown>;

/* -------------------------------- Recorder -------------------------------- */

type Entry = {
  code: IssueCode;
  n: number;
  message?: string;
  make?: (n: number) => string;
  location?: IssueLocation;
};

/** The changes made to one feature (or to the file), in order; changes of one kind are summed up in one message. */
class Recorder {
  private readonly entries: Entry[] = [];
  private readonly keyed = new Map<string, Entry>();

  constructor(readonly index: number | null) {}

  add(code: IssueCode, message: string, location?: IssueLocation) {
    this.entries.push({ code, n: 1, message, ...(location ? { location } : {}) });
  }

  /** Adds n to the change of kind `key`, created (in place, with n = 0) on first use. */
  tally(key: string, code: IssueCode, make: (n: number) => string, n = 1): Entry {
    let e = this.keyed.get(key);
    if (!e) {
      e = { code, n: 0, make };
      this.keyed.set(key, e);
      this.entries.push(e);
    }
    e.n += n;
    return e;
  }

  done(): AppliedFix[] {
    const out: AppliedFix[] = [];
    for (const e of this.entries) {
      if (e.n <= 0) continue;
      const fix: AppliedFix = { code: e.code, featureIndex: this.index, message: e.message ?? e.make!(e.n) };
      if (e.location) fix.location = e.location;
      if (!e.message && e.n > 1) fix.count = e.n;
      out.push(fix);
    }
    return out;
  }
}

const boundaries = (n: number) => (n === 1 ? "a boundary" : `${count(n)} boundaries`);

/* ------------------------------- Feature state ----------------------------- */

class FeatureFixer {
  /** Longitude and latitude are swapped in this feature (swapCoordinates option). */
  swap = false;
  /** Area added by filling holes, m². */
  filledM2 = 0;
  private text!: Entry;
  private extra!: Entry;
  private swapped!: Entry;
  private truncated!: Entry;

  constructor(
    readonly o: ResolvedOptions,
    readonly rec: Recorder,
  ) {}

  /** Puts the changes to single points first in the list, before those to boundaries and parts. */
  reservePositionNotes() {
    this.text = this.rec.tally("text", "coordinate_not_number", (n) => `Converted the coordinates of ${plural(n, "point")} from text to numbers.`, 0);
    this.swapped = this.rec.tally(
      "swap",
      "coordinate_out_of_range",
      (n) => `Swapped longitude and latitude in ${plural(n, "point")}: they were written latitude first, and only the swapped order is a valid location.`,
      0,
    );
    this.extra = this.rec.tally(
      "extra",
      "extra_coordinate_values",
      (n) => `Removed the values after longitude and latitude (such as an altitude) from ${plural(n, "point")}; EUIS uses only longitude and latitude.`,
      0,
    );
    this.truncated = this.rec.tally(
      "truncate",
      "coordinate_precision_high",
      (n) => `Cut ${plural(n, "point")} to 6 decimals, as EUIS does when it stores them (each moves by less than 11 cm).`,
      0,
    );
  }

  commit(c: PositionCounts) {
    this.text.n += c.text;
    this.extra.n += c.extra;
    this.swapped.n += c.swapped;
    this.truncated.n += c.truncated;
  }
}

/* -------------------------------- Positions ------------------------------- */

type PositionCounts = { text: number; extra: number; swapped: number; truncated: number };

type NormalList = {
  /** The list as it is to be written: the input array itself when nothing changed. */
  list: unknown[];
  /** Every position is two finite numbers within ±180 / ±90. */
  ok: boolean;
  /** Coordinates before cutting to 6 decimals (valid where ok). */
  xs: Float64Array;
  ys: Float64Array;
  counts: PositionCounts;
};

/**
 * Normalises every position of a list: numbers written as text become numbers,
 * values after the second are dropped, longitude and latitude are swapped (when
 * the feature needs it) and in-range coordinates are cut to 6 decimals.
 * Positions that can't be read are left as they are.
 */
function normalList(list: unknown[], f: FeatureFixer): NormalList {
  const n = list.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const counts: PositionCounts = { text: 0, extra: 0, swapped: 0, truncated: 0 };
  let out: unknown[] | null = null;
  let ok = true;
  for (let i = 0; i < n; i++) {
    const p = list[i];
    if (!Array.isArray(p) || p.length < 2) {
      ok = false;
      continue;
    }
    let x: number;
    let y: number;
    let changed = false;
    if (typeof p[0] === "number" && typeof p[1] === "number") {
      x = p[0];
      y = p[1];
    } else {
      const nx = typeof p[0] === "number" ? p[0] : numericText(p[0]);
      const ny = typeof p[1] === "number" ? p[1] : numericText(p[1]);
      if (nx === null || ny === null) {
        ok = false;
        continue;
      }
      x = nx;
      y = ny;
      changed = true;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      ok = false;
      continue;
    }
    if (changed) counts.text += 1;
    if (p.length > 2) {
      changed = true;
      counts.extra += 1;
    }
    if (f.swap) {
      const t = x;
      x = y;
      y = t;
      changed = true;
      counts.swapped += 1;
    }
    xs[i] = x;
    ys[i] = y;
    if (Math.abs(x) > 180 || Math.abs(y) > 90) ok = false;
    else if (f.o.truncateCoordinates) {
      const tx = trunc6(x);
      const ty = trunc6(y);
      if (tx !== x || ty !== y) {
        x = tx;
        y = ty;
        changed = true;
        counts.truncated += 1;
      }
    }
    if (changed) {
      out ??= list.slice();
      out[i] = [x, y];
    }
  }
  return { list: out ?? list, ok: ok && n > 0, xs, ys, counts };
}

/** Feature-wide: are longitude and latitude swapped? Read like validate() reads positions. */
function decideSwap(g: unknown, o: ResolvedOptions): boolean {
  if (!o.swapCoordinates) return false;
  let positions = 0;
  let outside = 0;
  let projected = 0;
  let swappable = true;
  const list = (l: unknown) => {
    if (!Array.isArray(l)) return;
    for (const p of l) {
      if (!Array.isArray(p) || p.length < 2) continue;
      const x = typeof p[0] === "number" ? p[0] : numericText(p[0]);
      const y = typeof p[1] === "number" ? p[1] : numericText(p[1]);
      if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      positions += 1;
      const ax = Math.abs(x);
      const ay = Math.abs(y);
      if (ax > 90 || ay > 180) swappable = false;
      if (ax > 180 || ay > 90) {
        outside += 1;
        if (ax > 1000 || ay > 1000) projected += 1;
      }
    }
  };
  const visit = (geom: unknown) => {
    if (!isObject(geom)) return;
    const type = geometryTypeOf(geom.type);
    if (!type) {
      if (typeof geom.type === "string" && geom.type.trim().toLowerCase() === "feature") visit(geom.geometry);
      return;
    }
    const c = geom.coordinates;
    if (type === "GeometryCollection") {
      if (Array.isArray(geom.geometries)) geom.geometries.forEach(visit);
    } else if (type === "Point") list([c]);
    else if (type === "MultiPoint") list(c);
    else if (type === "Polygon") {
      if (Array.isArray(c)) c.forEach(list);
    } else if (type === "MultiPolygon" && Array.isArray(c) && !ambiguousMultiPolygon(c)) {
      for (const poly of c) if (Array.isArray(poly)) poly.forEach(list);
    }
  };
  visit(g);
  if (!outside || !swappable) return false;
  return !(outside === positions && projected === outside);
}

/** MultiPolygon coordinates one level too shallow with several rings: several polygons, or one with holes? */
const ambiguousMultiPolygon = (c: unknown[]) => c.length > 1 && Array.isArray(c[0]) && isPosition((c[0] as unknown[])[0]);

/* ---------------------------------- Rings --------------------------------- */

type RingRead = {
  /** The ring as it is to be written if its shape is left alone. */
  coords: unknown;
  /** Every point usable. */
  readable: boolean;
  /** Open ring, repeats removed, before cutting (null when unreadable or fewer than 3 corners). */
  raw: Ring | null;
  /** The same after cutting to 6 decimals (when enabled) and removing the repeats that creates. */
  ring: Ring | null;
  /** coords must be rebuilt from `ring` (it was closed or lost points). */
  rebuild: boolean;
  counts: PositionCounts;
  notes: { open: "" | "open" | "nearly"; repeats: number; truncRepeats: number };
};

function readRing(raw: unknown, f: FeatureFixer): RingRead {
  const none = { open: "" as const, repeats: 0, truncRepeats: 0 };
  if (!Array.isArray(raw)) return { coords: raw, readable: false, raw: null, ring: null, rebuild: false, counts: { text: 0, extra: 0, swapped: 0, truncated: 0 }, notes: none };
  const nl = normalList(raw, f);
  const total = raw.length;
  if (!nl.ok) return { coords: nl.list, readable: false, raw: null, ring: null, rebuild: false, counts: nl.counts, notes: none };
  const { xs, ys } = nl;
  const last = total - 1;
  const closed = total > 1 && xs[0] === xs[last] && ys[0] === ys[last];
  const nearly = !closed && total > 1 && trunc6(xs[0]) === trunc6(xs[last]) && trunc6(ys[0]) === trunc6(ys[last]);
  const R: Ring = { xs, ys, n: closed || nearly ? total - 1 : total };
  const repeats = dropRepeats(R);
  // Fewer than 3 corners: nothing to repair, only the points are normalised.
  if (R.n < 3) return { coords: nl.list, readable: true, raw: null, ring: null, rebuild: false, counts: nl.counts, notes: none };
  let T = R;
  let truncRepeats = 0;
  if (f.o.truncateCoordinates) {
    T = { xs: new Float64Array(R.n), ys: new Float64Array(R.n), n: R.n };
    for (let i = 0; i < R.n; i++) {
      T.xs[i] = trunc6(R.xs[i]);
      T.ys[i] = trunc6(R.ys[i]);
    }
    truncRepeats = dropRepeats(T);
  }
  return {
    coords: nl.list,
    readable: true,
    raw: { xs: R.xs.slice(0, R.n), ys: R.ys.slice(0, R.n), n: R.n },
    ring: T,
    rebuild: !closed || repeats > 0 || truncRepeats > 0,
    counts: nl.counts,
    notes: { open: closed ? "" : nearly ? "nearly" : "open", repeats, truncRepeats },
  };
}

/** Records the changes made while reading a ring that is kept. */
function commitRing(r: RingRead, f: FeatureFixer) {
  f.commit(r.counts);
  const { open, repeats, truncRepeats } = r.notes;
  if (open === "open") f.rec.tally("close", "ring_not_closed", (n) => `Closed ${boundaries(n)} by repeating the first point at the end.`);
  if (open === "nearly")
    f.rec.tally("close-nearly", "ring_not_closed", (n) => `Made the last point of ${boundaries(n)} identical to the first; they were less than 11 cm apart.`);
  if (repeats) f.rec.tally("repeats", "duplicate_position", (n) => `Removed ${plural(n, "repeated point")} (a point equal to the one before it).`, repeats);
  if (truncRepeats)
    f.rec.tally(
      "repeats-truncation",
      "duplicate_after_truncation",
      (n) => `Removed ${plural(n, "point")} that became equal to the point before ${n === 1 ? "it" : "them"} once cut to 6 decimals.`,
      truncRepeats,
    );
}

/** Closed list of [lon, lat] positions. */
function ringCoords(r: Ring): number[][] {
  const out: number[][] = new Array(r.n + 1);
  for (let i = 0; i < r.n; i++) out[i] = [r.xs[i], r.ys[i]];
  out[r.n] = [r.xs[0], r.ys[0]];
  return out;
}

/** Reverses the direction of an open ring, keeping its first point first. */
function reverseRing(r: Ring) {
  for (let i = 1, j = r.n - 1; i < j; i++, j--) {
    let t = r.xs[i];
    r.xs[i] = r.xs[j];
    r.xs[j] = t;
    t = r.ys[i];
    r.ys[i] = r.ys[j];
    r.ys[j] = t;
  }
}

const enclosesArea = (r: Ring) => r.n >= 3 && ringAreaM2(r.xs, r.ys, r.n) >= MIN_AREA_HA * 10_000;

/* -------------------------------- Polygons -------------------------------- */

/** What MultiPolygon de-duplication needs to know about a polygon: like validate()'s PolyPart. */
type PartMeta = { box: RingBox | null; fp: Fingerprint | null };

/**
 * `notes` records the changes; the caller runs it only if the polygon is kept
 * (a copy of another polygon of the plot is dropped with everything done to it).
 * `split`: the same polygon split where it crosses itself (splitSelfIntersections),
 * which the caller uses once it knows the polygon is not a copy of another.
 */
type PolygonFix = { polys: unknown[][]; metas: PartMeta[]; changed: boolean; notes: () => void; split?: PolygonFix };

/** One polygon's list of rings → one polygon (or several, when split), each a list of rings. */
function fixPolygon(rings: unknown[], f: FeatureFixer, needBox: boolean): PolygonFix {
  const o = f.o;
  const pending: (() => void)[] = [];
  const notes = () => pending.forEach((note) => note());
  const tally = (...args: Parameters<Recorder["tally"]>) => pending.push(() => f.rec.tally(...args));
  const outer = readRing(rings[0], f);
  pending.push(() => commitRing(outer, f));

  // Holes: EUIS accepts none. Those enclosing nothing always go; all of them with fillHoles.
  const holes: unknown[] = [];
  let removed = 0;
  for (let k = 1; k < rings.length; k++) {
    const h = readRing(rings[k], f);
    const area = h.raw ? ringAreaM2(h.raw.xs, h.raw.ys, h.raw.n) : 0;
    if (o.fillHoles || (h.readable && area < MIN_AREA_HA * 10_000)) {
      removed += 1;
      if (o.fillHoles) f.filledM2 += area;
      continue;
    }
    pending.push(() => commitRing(h, f));
    holes.push(h.rebuild && h.ring ? ringCoords(h.ring) : h.coords);
  }
  if (removed) {
    if (o.fillHoles)
      tally(
        "holes-filled",
        "polygon_has_holes",
        (n) => `Removed ${plural(n, "hole")}, so the plot now also covers the land inside ${n === 1 ? "it" : "them"} (${ha(f.filledM2 / 10_000)} more).`,
        removed,
      );
    else tally("holes-empty", "polygon_has_holes", (n) => `Removed ${plural(n, "hole")} that enclosed no area.`, removed);
  }

  const meta: PartMeta = { box: null, fp: null };
  let outerCoords = outer.rebuild && outer.ring ? ringCoords(outer.ring) : outer.coords;
  const R = outer.raw;
  let T = outer.ring;
  // The shape is repaired only where validate() checks it: a readable boundary
  // that doesn't cross the antimeridian and encloses at least 1 m².
  if (R && T && !crossesAntimeridian(R) && hasShape(R)) {
    let reshaped = false;
    const w = withoutSpikes(T);
    if (w.removed > 0) {
      T = w.ring;
      reshaped = true;
      tally("spikes", "spike", (n) => `Removed ${plural(n, "point")} of spikes, where the boundary went out and straight back, enclosing no land.`, w.removed);
    }
    const ccw = enclosesArea(T) ? isCounterClockwise(T) : null;
    let simple: boolean | null = null;
    const isSimple = () => (simple ??= enclosesArea(T!) && ringSelfHits(T!, 1).length === 0);

    let split: PolygonFix | undefined;
    if (holes.length === 0 && o.splitSelfIntersections && T.n >= 3 && !isSimple()) {
      const pieces = splitSelfIntersecting(T, o.truncateCoordinates);
      if (pieces) {
        const polys: unknown[][] = [];
        const metas: PartMeta[] = [];
        let total = 0;
        for (const p of pieces) {
          if (isCounterClockwise(p) === false) reverseRing(p);
          total += ringAreaM2(p.xs, p.ys, p.n);
          polys.push([ringCoords(p)]);
          metas.push({ box: withBox(p), fp: ringFingerprint(p) });
        }
        const before = pending.slice();
        const message = `Split the boundary that crossed itself into ${count(pieces.length)} polygons at the points where it crossed (together ${ha(total / 10_000)}).`;
        split = {
          polys,
          metas,
          changed: true,
          notes: () => {
            before.forEach((note) => note());
            f.rec.add("self_intersection", message);
          },
        };
      }
    }
    if (ccw === false && isSimple()) {
      reverseRing(T);
      reshaped = true;
      tally("orientation", "ring_orientation", (n) => `Reversed the order of the points of ${boundaries(n)} so it runs counter-clockwise, as GeoJSON asks.`);
    }
    if (reshaped) outerCoords = ringCoords(T);
    if (holes.length === 0) {
      meta.fp = ringFingerprint(T);
      if (needBox && isSimple()) meta.box = withBox(T);
    }
    if (split) {
      const poly = [outerCoords];
      return { polys: [poly], metas: [meta], changed: true, notes, split };
    }
  }
  const poly = [outerCoords, ...holes];
  const changed = poly.length !== rings.length || poly.some((r, k) => r !== rings[k]);
  return { polys: [changed ? poly : rings], metas: [meta], changed, notes };
}

/** Polygons that repeat another polygon of the same plot (indexes), to be dropped. */
function copiesOf(metas: (PartMeta | null)[]): Set<number> {
  const drop = new Set<number>();
  const first = new Map<string, number>();
  metas.forEach((m, k) => {
    if (!m?.fp) return;
    const key = `${m.fp[0]}:${m.fp[1]}`;
    if (first.has(key)) drop.add(k);
    else first.set(key, k);
  });
  const boxed = metas.map((m, k) => (m?.box && !drop.has(k) ? k : -1)).filter((k) => k >= 0);
  if (boxed.length > 1)
    for (const r of partRelations(boxed.map((k) => metas[k]!.box!))) if (r.relation === "identical") drop.add(boxed[r.b]);
  return drop;
}

/* -------------------------------- Geometries ------------------------------- */

type Kind = "polygonal" | "punctual" | "linear" | "mixed" | "none" | "blocked";

/** The kind of a geometry after structure(), as validate() decides whether a GeometryCollection can be flattened. */
function kindOf(g: unknown): Kind {
  if (!isObject(g)) return "none";
  const type = geometryTypeOf(g.type);
  if (!type) {
    const t = typeof g.type === "string" ? g.type.trim().toLowerCase() : "";
    if (t === "feature") return !isObject(g.geometry) ? "none" : unwrappable(g) ? kindOf(g.geometry) : "blocked";
    return t === "featurecollection" ? "blocked" : "none";
  }
  if (type === "GeometryCollection") return collectionKind(g.geometries);
  const c = g.coordinates;
  if (!Array.isArray(c)) return "none";
  switch (type) {
    case "Point":
    case "MultiPoint":
      return c.length > 0 ? "punctual" : "none";
    case "LineString":
    case "MultiLineString":
      return "linear";
    case "Polygon":
      return "polygonal";
    case "MultiPolygon":
      return c.length === 0 || ambiguousMultiPolygon(c) ? "none" : "polygonal";
  }
}

function collectionKind(members: unknown): Kind {
  if (!Array.isArray(members) || members.length === 0) return "none";
  const kinds = new Set(members.map(kindOf));
  if (kinds.has("blocked")) return "blocked";
  return kinds.size === 1 ? [...kinds][0] : "mixed";
}

function collectParts(members: unknown[], out: unknown[]) {
  for (const m of members) {
    if (!isObject(m)) continue;
    const c = m.coordinates;
    switch (geometryTypeOf(m.type)) {
      case "Polygon":
      case "Point":
        out.push(c);
        break;
      case "MultiPolygon":
      case "MultiPoint":
        if (Array.isArray(c)) out.push(...c);
        break;
      case "GeometryCollection":
        if (Array.isArray(m.geometries)) collectParts(m.geometries, out);
        break;
    }
  }
}

/**
 * Structure: type names, brackets, Features used as geometries, closed lines
 * (option) and GeometryCollections that can be one Multi geometry.
 */
function structure(g: unknown, depth: number, f: FeatureFixer): unknown {
  if (!isObject(g)) return g;
  const rec = f.rec;
  const type = geometryTypeOf(g.type);
  if (!type) {
    if (typeof g.type === "string" && g.type.trim().toLowerCase() === "feature" && isObject(g.geometry)) {
      if (unwrappable(g)) {
        if (depth === 0) rec.add("feature_as_geometry", "Replaced the Feature written where the geometry belongs with the geometry inside it.");
        else
          rec.tally("unwrap", "feature_in_geometry_collection", (n) =>
            n === 1 ? "Replaced a Feature inside the GeometryCollection with its geometry." : `Replaced ${count(n)} Features inside the GeometryCollection with their geometries.`,
          );
        return structure(g.geometry, depth, f);
      }
      const inner = structure(g.geometry, depth, f);
      return inner === g.geometry ? g : { ...g, geometry: inner };
    }
    return g;
  }
  let out: Obj = g;
  if (g.type !== type) {
    out = { ...g, type };
    rec.add("wrong_type_case", `Corrected the geometry type "${String(g.type).slice(0, 40)}" to "${type}" (GeoJSON types are case-sensitive).`);
  }
  const c = out.coordinates;
  switch (type) {
    case "Point":
      if (Array.isArray(c) && c.length === 1 && isPosition(c[0])) {
        out = { ...out, coordinates: c[0] };
        rec.add("wrong_nesting", "Removed the extra pair of brackets around the point's coordinates.");
      }
      break;
    case "MultiPoint":
      if (isPosition(c)) {
        out = { ...out, coordinates: [c] };
        rec.add("wrong_nesting", "Put the MultiPoint's single position in a list, as GeoJSON requires.");
      }
      break;
    case "LineString":
    case "MultiLineString":
      if (f.o.closedLinesToPolygons && closedLines(type, c)) {
        const polygon = type === "LineString";
        out = { ...out, type: polygon ? "Polygon" : "MultiPolygon", coordinates: polygon ? [c] : (c as unknown[]).map((l) => [l]) };
        rec.add("unsupported_geometry_type", `Turned the closed ${type} into a ${polygon ? "Polygon" : "MultiPolygon"}: ${polygon ? "the line ends" : "each line ends"} where it starts.`);
      }
      break;
    case "Polygon":
      if (Array.isArray(c) && c.length > 0 && isPosition(c[0])) {
        out = { ...out, coordinates: [c] };
        rec.add("wrong_nesting", "Put the polygon's points in a list of boundaries (one more pair of brackets), as GeoJSON requires.");
      }
      break;
    case "MultiPolygon": {
      if (!Array.isArray(c) || c.length === 0 || ambiguousMultiPolygon(c)) break;
      let polys: unknown[] = c;
      if (Array.isArray(c[0]) && isPosition((c[0] as unknown[])[0])) {
        polys = [c];
        rec.add("wrong_nesting", "Put the MultiPolygon's boundary in a list of polygons (one more pair of brackets), as GeoJSON requires.");
      }
      let wrapped = 0;
      const parts = polys.map((p) => {
        if (Array.isArray(p) && p.length > 0 && isPosition(p[0])) {
          wrapped += 1;
          return [p];
        }
        return p;
      });
      if (wrapped)
        rec.add(
          "wrong_nesting",
          `Put the points of ${wrapped === 1 ? "a polygon" : `${count(wrapped)} polygons`} of the MultiPolygon in a list of boundaries (one more pair of brackets).`,
        );
      if (polys !== c || wrapped) out = { ...out, coordinates: parts };
      break;
    }
    case "GeometryCollection": {
      const members = out.geometries;
      if (!Array.isArray(members) || members.length === 0) break;
      const next = members.map((m) => structure(m, depth + 1, f));
      if (depth === 0) {
        const kind = collectionKind(next);
        if (kind === "polygonal" || kind === "punctual") {
          const parts: unknown[] = [];
          collectParts(next, parts);
          const { geometries: _members, ...rest } = out;
          const multi = kind === "polygonal" ? "MultiPolygon" : "MultiPoint";
          rec.add("geometry_collection", `Turned the GeometryCollection into a ${multi} of its ${plural(parts.length, kind === "polygonal" ? "polygon" : "point")}.`);
          return { ...rest, type: multi, coordinates: parts };
        }
      }
      if (next.some((m, k) => m !== members[k])) out = { ...out, geometries: next };
      break;
    }
  }
  return out;
}

/** Positions, boundaries and parts, on a geometry already through structure(). */
function content(g: unknown, f: FeatureFixer): unknown {
  if (!isObject(g)) return g;
  const type = geometryTypeOf(g.type);
  if (!type) {
    if (typeof g.type === "string" && g.type.trim().toLowerCase() === "feature" && isObject(g.geometry)) {
      const inner = content(g.geometry, f);
      return inner === g.geometry ? g : { ...g, geometry: inner };
    }
    return g;
  }
  if (type === "GeometryCollection") {
    const members = g.geometries;
    if (!Array.isArray(members)) return g;
    const next = members.map((m) => content(m, f));
    return next.some((m, k) => m !== members[k]) ? { ...g, geometries: next } : g;
  }
  const c = g.coordinates;
  if (!Array.isArray(c) || c.length === 0) return g;
  switch (type) {
    case "Point": {
      const nl = normalList([c], f);
      f.commit(nl.counts);
      return nl.list[0] === c ? g : { ...g, coordinates: nl.list[0] };
    }
    case "MultiPoint": {
      const nl = normalList(c, f);
      f.commit(nl.counts);
      let list = nl.list;
      if (nl.ok) {
        const seen = new Set<string>();
        const keep: unknown[] = [];
        for (let i = 0; i < list.length; i++) {
          const fp = pointFingerprint(nl.xs[i], nl.ys[i]);
          const key = `${fp[0]}:${fp[1]}`;
          if (seen.has(key)) continue;
          seen.add(key);
          keep.push(list[i]);
        }
        if (keep.length < list.length) {
          f.rec.tally("point-copies", "duplicate_point", (n) => `Removed ${plural(n, "point")} that repeated another point of the MultiPoint.`, list.length - keep.length);
          list = keep;
        }
      }
      if (list.length === 1) {
        f.rec.add("single_part_multi", "Turned the MultiPoint, which held a single point, into a Point.");
        return { ...g, type: "Point", coordinates: list[0] };
      }
      return list === c ? g : { ...g, coordinates: list };
    }
    case "Polygon": {
      const r0 = fixPolygon(c, f, false);
      const r = r0.split ?? r0;
      r.notes();
      if (r.polys.length > 1) return { ...g, type: "MultiPolygon", coordinates: r.polys };
      return r.changed ? { ...g, coordinates: r.polys[0] } : g;
    }
    case "MultiPolygon": {
      if (ambiguousMultiPolygon(c)) return g;
      // First every polygon as it is (not split), so copies are found as validate() finds them; then the kept ones, split if asked.
      const fixes = c.map((p) => (Array.isArray(p) && p.length > 0 ? fixPolygon(p, f, true) : null));
      const drop = copiesOf(fixes.map((r) => (r ? r.metas[0] : null)));
      const kept: unknown[] = [];
      let changed = drop.size > 0;
      fixes.forEach((r0, k) => {
        if (drop.has(k)) return;
        if (!r0) {
          kept.push(c[k]);
          return;
        }
        const r = r0.split ?? r0;
        r.notes();
        if (r.changed) changed = true;
        kept.push(...r.polys);
      });
      if (drop.size)
        f.rec.tally("copies", "duplicate_part", (n) => `Removed ${plural(n, "polygon")} that repeated another polygon of the same plot.`, drop.size);
      if (kept.length === 1) {
        f.rec.add("single_part_multi", "Turned the MultiPolygon, which held a single polygon, into a Polygon.");
        return { ...g, type: "Polygon", coordinates: kept[0] };
      }
      return changed ? { ...g, coordinates: kept } : g;
    }
  }
  return g; // lines: EUIS doesn't take them; left as they are
}

/* ---------------------------------- bbox ---------------------------------- */

/** undefined: keep it; null: remove it; else the bbox to write. */
function repairedBbox(bbox: unknown, geometry: unknown): number[] | null | undefined {
  if (bbox === undefined) return undefined;
  if (bboxShapeOk(bbox) && bboxContains(bbox, geometry)) return undefined;
  return extentOf(geometry);
}

function noteBbox(rec: Recorder, before: unknown, after: number[] | null, where: string) {
  rec.add(
    "bbox_invalid",
    after === null
      ? `Removed the "bbox" of ${where}, which was not a list of 4 numbers.`
      : bboxShapeOk(before)
        ? `Recomputed the "bbox" of ${where} so it contains all the coordinates.`
        : `Replaced the "bbox" of ${where}, which was not a list of 4 numbers, with one computed from the coordinates.`,
  );
}

function withBbox<T extends Obj>(o: T, bbox: number[] | null): T {
  const copy: Obj = { ...o };
  if (bbox === null) delete copy.bbox;
  else copy.bbox = bbox;
  return copy as T;
}

/** The bbox members of a geometry and of the geometries inside it. */
function fixGeometryBboxes(g: unknown, rec: Recorder): unknown {
  if (!isObject(g)) return g;
  let out: Obj = g;
  if (Array.isArray(g.geometries)) {
    const members = g.geometries;
    const next = members.map((m) => fixGeometryBboxes(m, rec));
    if (next.some((m, k) => m !== members[k])) out = { ...out, geometries: next };
  } else if (isObject(g.geometry)) {
    const inner = fixGeometryBboxes(g.geometry, rec);
    if (inner !== g.geometry) out = { ...out, geometry: inner };
  }
  const b = repairedBbox(out.bbox, out);
  if (b !== undefined) {
    noteBbox(rec, out.bbox, b, "the geometry");
    out = withBbox(out, b);
  }
  return out;
}

/* -------------------------------- Properties ------------------------------- */

function fixProperties(props: Obj, rec: Recorder): Obj {
  const renames = new Map<string, string>();
  const claimed = new Set<string>();
  for (const key of Object.keys(props)) {
    const canonical = EUIS_KEY_BY_NORM.get(normKey(key));
    if (!canonical || key === canonical || hasOwn(props, canonical) || claimed.has(canonical)) continue;
    claimed.add(canonical);
    renames.set(key, canonical);
  }
  let out: Obj = props;
  if (renames.size) {
    out = {};
    for (const key of Object.keys(props)) out[renames.get(key) ?? key] = props[key];
    for (const [from, to] of renames)
      rec.add("property_name_case", `Renamed the property "${from}" to "${to}", the name EUIS reads (property names are case-sensitive).`, { path: ["properties", to] });
  }
  const set = (k: string, v: unknown) => {
    if (out === props) out = { ...props };
    out[k] = v;
  };
  for (const k of ["ProducerName", "ProductionPlace", "ProducerCountry"]) {
    const v = out[k];
    if (typeof v === "string" && untidyText(v)) {
      set(k, cleanText(v));
      rec.add("property_whitespace", `Removed the spaces or control characters around or inside ${k} ("${cleanText(v).slice(0, 60)}").`, { path: ["properties", k] });
    }
  }
  const cc = out.ProducerCountry;
  if (typeof cc === "string") {
    const code = cc.toUpperCase();
    if (code !== cc && COUNTRY_CODES.has(code)) {
      set("ProducerCountry", code);
      rec.add("producer_country_invalid", `Wrote ProducerCountry "${cc}" in capitals: "${code}".`, { path: ["properties", "ProducerCountry"] });
    }
  }
  for (const k of ["ProducerName", "ProductionPlace"]) {
    const v = out[k];
    if (typeof v === "number" && Number.isFinite(v)) {
      set(k, String(v));
      rec.add("property_not_string", `Wrote ${k} as the text "${v}" instead of a number.`, { path: ["properties", k] });
    }
  }
  const area = out.Area;
  if (typeof area === "string") {
    const n = areaText(area);
    if (n !== null && n > 0) {
      set("Area", n);
      rec.add("area_not_number", `Wrote Area as the number ${n} instead of the text "${area.slice(0, 30)}" (EUIS reads text as 0 ha).`, { path: ["properties", "Area"] });
    }
  }
  return out;
}

/* --------------------------------- Feature --------------------------------- */

function fixOne(raw: unknown, index: number, o: ResolvedOptions): { feature: unknown; fixes: AppliedFix[] } {
  const rec = new Recorder(index);
  if (!isObject(raw)) return { feature: raw, fixes: [] };
  let f: Obj = raw;
  const t = raw.type;
  if (t !== "Feature") {
    const lower = typeof t === "string" ? t.trim().toLowerCase() : "";
    const geometryType = geometryTypeOf(t);
    if (lower === "feature") {
      f = { ...raw, type: "Feature" };
      rec.add("wrong_type_case", `Corrected the type "${String(t).slice(0, 40)}" to "Feature" (GeoJSON types are case-sensitive).`, { path: ["type"] });
    } else if (geometryType) {
      f = { type: "Feature", properties: {}, geometry: raw };
      rec.add("not_a_feature", `Wrapped the bare ${geometryType} geometry in a Feature.`);
    } else if (t === undefined && hasOwn(raw, "geometry")) {
      f = { type: "Feature", ...raw };
      rec.add("not_a_feature", 'Added the missing "type": "Feature".', { path: ["type"] });
    } else return { feature: raw, fixes: [] };
  }
  const edit = (): Obj => {
    if (f === raw) f = { ...raw };
    return f;
  };
  if (!hasOwn(f, "properties")) {
    edit().properties = {};
    rec.add("properties_missing", 'Added the empty "properties" member GeoJSON requires.');
  }

  const fx = new FeatureFixer(o, rec);
  const g0 = f.geometry;
  if (isObject(g0)) {
    const g1 = structure(g0, 0, fx);
    fx.swap = decideSwap(g1, o);
    fx.reservePositionNotes();
    let g2 = content(g1, fx);
    g2 = fixGeometryBboxes(g2, rec);
    if (g2 !== g0) edit().geometry = g2;
  }
  const b = repairedBbox(f.bbox, f.geometry);
  if (b !== undefined) {
    noteBbox(rec, f.bbox, b, "the feature");
    f = withBbox(edit(), b);
  }
  if (isObject(f.properties)) {
    const p = fixProperties(f.properties, rec);
    if (p !== f.properties) edit().properties = p;
  }
  return { feature: f, fixes: rec.done() };
}

/** Repairs run again on their own result until nothing changes: one repair can make room for another. */
const MAX_PASSES = 4;

function repeatFix(raw: unknown, index: number, o: ResolvedOptions): { feature: unknown; fixes: AppliedFix[] } {
  let feature = raw;
  const fixes: AppliedFix[] = [];
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const r = fixOne(feature, index, o);
    if (r.fixes.length === 0) break;
    feature = r.feature;
    fixes.push(...r.fixes);
  }
  return { feature, fixes };
}

/** The options that change the shape or place of a plot, which fix() drops first when a repair goes wrong. */
const RESHAPING = { swapCoordinates: false, closedLinesToPolygons: false, splitSelfIntersections: false, fillHoles: false } as const;

/**
 * One feature repaired and checked again. A repair is kept only when the
 * feature has no more errors afterwards than before (with the same options):
 * a split polygon can turn out to overlap another polygon of the plot, for
 * example. Then fix() tries again without splitting, then without any of the
 * reshaping options, and finally leaves the feature as it is. `left`: the
 * issue codes of the result.
 */
export function repairFeature(raw: unknown, index: number, o: ResolvedOptions): { feature: unknown; fixes: AppliedFix[]; left: Set<IssueCode> } {
  const before = checkFeature(raw, index, o);
  const attempts = [o];
  if (o.splitSelfIntersections) attempts.push({ ...o, splitSelfIntersections: false });
  if (o.swapCoordinates || o.closedLinesToPolygons || o.fillHoles) attempts.push({ ...o, ...RESHAPING });
  for (const options of attempts) {
    const r = repeatFix(raw, index, options);
    if (r.fixes.length === 0) break;
    const after = checkFeature(r.feature, index, o);
    if (after.errors <= before.errors) return { ...r, left: after.codes };
  }
  return { feature: raw, fixes: [], left: before.codes };
}

/**
 * Repairs one element of "features" on its own, for files handled feature by
 * feature (the Enterprise upload). The input is not modified; when nothing
 * needs repair the same object is returned.
 */
export function fixFeature(feature: unknown, index = 0, options?: GeoJsonOptions): { feature: unknown; fixes: AppliedFix[] } {
  const r = repairFeature(feature, index, resolveOptions(options));
  return { feature: r.feature, fixes: r.fixes };
}

/* -------------------------------- Collection ------------------------------- */

/**
 * Repairs GeoJSON text or a parsed value (fix() in api.ts adds the check of the
 * result). `output` is the repaired GeoJSON as an object (the input when it
 * can't be parsed); the input itself is never modified.
 */
export function repairInput(input: unknown, o: ResolvedOptions): { output: unknown; fixes: AppliedFix[] } {
  const fixes: AppliedFix[] = [];
  const finish = (output: unknown) => ({ output, fixes });

  let root = input;
  if (typeof input === "string") {
    const text = input.replace(/^\uFEFF/, "");
    try {
      root = JSON.parse(text);
    } catch {
      return finish(input);
    }
  }
  if (!isObject(root)) return finish(root);

  const top = new Recorder(null);
  let out: Obj = root;
  const edit = (): Obj => {
    if (out === root) out = { ...root };
    return out;
  };
  const crs = root.crs;
  if (crs !== undefined && crs !== null) {
    const name = isObject(crs) && isObject(crs.properties) && typeof crs.properties.name === "string" ? crs.properties.name : JSON.stringify(crs).slice(0, 80);
    if (CRS84.test(name)) {
      delete edit().crs;
      top.add("crs_member", 'Removed the "crs" member: GeoJSON coordinates are always WGS 84 longitude/latitude.');
    }
  }
  if (root.bbox !== undefined && !bboxShapeOk(root.bbox)) {
    delete edit().bbox;
    top.add("bbox_invalid", 'Removed the file\'s "bbox", which was not a list of 4 numbers.');
  }

  const t = root.type;
  const lower = typeof t === "string" ? t.trim().toLowerCase() : "";
  if (lower === "featurecollection") {
    if (t !== "FeatureCollection") {
      edit().type = "FeatureCollection";
      top.add("wrong_type_case", `Corrected the type "${String(t).slice(0, 40)}" to "FeatureCollection" (GeoJSON types are case-sensitive).`);
    }
    fixes.push(...top.done());
    const features = out.features;
    if (Array.isArray(features)) {
      let changed = false;
      const next = features.map((feature, i) => {
        const r = repairFeature(feature, i, o);
        if (r.feature !== feature) changed = true;
        for (const x of r.fixes) fixes.push(x);
        return r.feature;
      });
      if (changed) edit().features = next;
    }
    return finish(out);
  }
  if (lower === "feature" || geometryTypeOf(t)) {
    const what = lower === "feature" ? "Feature" : geometryTypeOf(t);
    top.add("not_feature_collection", `Wrapped the single ${what} in a FeatureCollection, as EUIS expects.`);
    fixes.push(...top.done());
    // A "crs" that names another system stays at the top, where validate() reports it.
    const { crs: kept, ...element } = out;
    const feature = lower === "feature" ? element : { type: "Feature", properties: {}, geometry: element };
    const r = repairFeature(feature, 0, o);
    fixes.push(...r.fixes);
    return finish({ type: "FeatureCollection", ...(kept !== undefined ? { crs: kept } : {}), features: [r.feature] });
  }
  fixes.push(...top.done());
  return finish(out);
}
