import { createHash } from "node:crypto";
import { Polygon } from "ol/geom";
import { fromLonLat, toLonLat } from "ol/proj";
import { getArea } from "ol/sphere";
import { CollectionValidator, ISSUE_CATALOG, fixFeature, type AppliedFix, type FeatureReport, type GeoJsonOptions } from "../../geojson";
import type { LonLatRing } from "../../geo";
import { canonicalRing, ringKey } from "../billingGeometry";

/**
 * Reading large GeoJSON uploads without loading them whole: FeatureScanner walks
 * the bytes and hands over one element of the top-level "features" list at a time;
 * normalizeFeature checks it against what EUIS accepts (lib/geojson), repairs
 * what can be repaired safely, and prepares the polygons sent to the analysis API.
 */

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LBRACE = 0x7b;
const RBRACE = 0x7d;
const LBRACKET = 0x5b;
const RBRACKET = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

export class ScanError extends Error {}

export type ScannedItem = { raw: Buffer | null; rawBytes: number; problem: "oversize" | "not_object" | null };

/**
 * A byte-level scanner for `{"type":"FeatureCollection","features":[ … ]}`. Strings
 * are tracked so brackets inside names don't count; UTF-8 is safe because every
 * byte of a multi-byte character is ≥ 0x80. Items collect in `items` as `push()`
 * runs; the caller takes them after each push.
 */
export class FeatureScanner {
  readonly items: ScannedItem[] = [];
  rootType: string | null = null;
  sawFeatures = false;
  private started = false;
  private closed = false;
  private skippedBom = false;
  private depth = 0;
  private inString = false;
  private escape = false;
  private rootString: number[] | null = null;
  private lastString = "";
  private key = "";
  private inFeatures = false;
  private elementOpen = false;
  private capturing = false;
  private pieces: Buffer[] = [];
  private captured = 0;
  private oversize = false;

  /** `maxRawBytes`: a feature longer than this in the file is not kept in memory. */
  constructor(private readonly maxRawBytes: number) {}

  push(buf: Buffer) {
    let i = 0;
    if (!this.skippedBom) {
      this.skippedBom = true;
      if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
    }
    let captureStart = this.capturing ? 0 : -1;
    for (; i < buf.length; i++) {
      const c = buf[i];
      if (this.inString) {
        if (this.escape) this.escape = false;
        else if (c === BACKSLASH) this.escape = true;
        else if (c === QUOTE) {
          this.inString = false;
          if (this.rootString) this.endRootString();
          continue;
        }
        if (this.rootString && this.rootString.length < 64) this.rootString.push(c);
        continue;
      }
      if (isSpace(c)) continue;
      if (this.closed) throw new ScanError("The file has more content after the end of the GeoJSON.");
      if (!this.started) {
        if (c !== LBRACE) throw new ScanError("The file is not a GeoJSON FeatureCollection.");
        this.started = true;
      }
      // The first character of an element of the features list.
      if (this.inFeatures && this.depth === 2 && !this.elementOpen && c !== COMMA && c !== RBRACKET) {
        this.elementOpen = true;
        if (c === LBRACE) {
          this.capturing = true;
          this.pieces = [];
          this.captured = 0;
          this.oversize = false;
          captureStart = i;
        } else this.items.push({ raw: null, rawBytes: 0, problem: "not_object" });
      }
      switch (c) {
        case QUOTE:
          this.inString = true;
          this.rootString = this.depth === 1 ? [] : null;
          break;
        case LBRACE:
        case LBRACKET:
          if (c === LBRACKET && this.depth === 1 && this.key === "features") {
            this.inFeatures = true;
            this.sawFeatures = true;
            this.elementOpen = false;
          }
          this.depth += 1;
          break;
        case RBRACE:
        case RBRACKET:
          this.depth -= 1;
          if (this.depth < 0) throw new ScanError("The GeoJSON has unbalanced brackets.");
          if (this.capturing && this.depth === 2) {
            this.addPiece(buf.subarray(captureStart, i + 1));
            this.finishCapture();
            captureStart = -1;
          }
          if (this.inFeatures && this.depth === 1) this.inFeatures = false;
          if (this.depth === 0) this.closed = true;
          break;
        case COLON:
          if (this.depth === 1) this.key = this.lastString;
          break;
        case COMMA:
          if (this.depth === 1) this.key = "";
          if (this.inFeatures && this.depth === 2) this.elementOpen = false;
          break;
      }
    }
    if (this.capturing && captureStart >= 0) this.addPiece(buf.subarray(captureStart));
  }

  /** Call once the whole file was pushed. */
  finish() {
    if (!this.started) throw new ScanError("The file is empty.");
    if (this.inString || this.depth !== 0 || !this.closed) throw new ScanError("The file ends before the GeoJSON is complete. Upload it again.");
    if (this.rootType !== null && this.rootType !== "FeatureCollection") {
      throw new ScanError(`The file is a GeoJSON ${this.rootType}, not a FeatureCollection.`);
    }
    if (!this.sawFeatures) throw new ScanError('The GeoJSON has no "features" list.');
  }

  private endRootString() {
    const text = Buffer.from(this.rootString!).toString("utf8");
    this.rootString = null;
    // A string right after `"type":` at the root is the root type; any other is a key or another value.
    if (this.key === "type") this.rootType = text;
    this.lastString = text;
  }

  private addPiece(piece: Buffer) {
    this.captured += piece.length;
    if (this.oversize) return;
    if (this.captured > this.maxRawBytes) {
      this.oversize = true;
      this.pieces = [];
      return;
    }
    this.pieces.push(Buffer.from(piece)); // a copy: the stream owns its buffer
  }

  private finishCapture() {
    this.capturing = false;
    if (this.oversize) this.items.push({ raw: null, rawBytes: this.captured, problem: "oversize" });
    else this.items.push({ raw: this.pieces.length === 1 ? this.pieces[0] : Buffer.concat(this.pieces), rawBytes: this.captured, problem: null });
    this.pieces = [];
  }
}

/* -------------------------------------------------------------------------- */
/*  One feature                                                               */
/* -------------------------------------------------------------------------- */

export type ParsedRecord = {
  seq: number;
  name: string;
  plotRef: string | null;
  geomType: string | null;
  /** The feature as minified GeoJSON after the repairs, kept for the DDS export. */
  feature: string | null;
  /** Open rings sent to the analysis API: one per polygon, a square per point. */
  parts: LonLatRing[] | null;
  bytes: number;
  areaHa: number;
  plotKey: string | null;
  valid: boolean;
  /** Why the plot can't be used (empty when valid). */
  issues: string[];
  /** Accepted, but worth a look (a point without "Area", fewer than 6 decimals, a duplicate…). */
  warnings: string[];
  /** What Locanix repaired, in plain English. */
  repairs: string[];
};

/**
 * The checks and repairs of lib/geojson (docs/geojson-validation.md): only
 * repairs that can't change what the plot means (closing a boundary, removing
 * repeated points, text numbers, property-name case…). Splitting a crossed
 * boundary or filling holes is left to the owner of the file.
 *
 * Coordinates are kept as uploaded, not cut to 6 decimals: the billing key of a
 * plot (plotKey) is made from them, and must match the key the workspace makes
 * for the same plot. EUIS cuts them itself; problems that cut would cause are
 * still reported (checkTruncation).
 */
const CHECKS: GeoJsonOptions = { maxIssuesPerFeature: 20, truncateCoordinates: false };
const MAX_NOTES = 10;
const POINT_DEFAULT_HA = 4;
const TOO_LARGE = "This plot alone is larger than one EUIS statement allows (25 MB). Simplify its boundary.";

/** One per upload: it remembers every plot's geometry to point out duplicates. */
export function newChecker() {
  return new CollectionValidator(CHECKS);
}

const NAME_KEYS = ["ProductionPlace", "name", "Name", "NAME", "plot_name", "PlotName", "nama", "Nama"];
const REF_KEYS = ["plot_id", "PlotID", "plotId", "PLOT_ID", "id", "ID", "Id"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// Control characters (NUL above all) can't be stored in PostgreSQL text.
const text = (v: unknown) =>
  typeof v === "string" || (typeof v === "number" && Number.isFinite(v))
    ? String(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200)
    : "";
const firstOf = (props: Obj, keys: string[]) => {
  for (const k of keys) {
    const t = text(props[k]);
    if (t) return t;
  }
  return "";
};

const messages = (list: { message: string }[]) => list.slice(0, MAX_NOTES).map((x) => x.message.slice(0, 500));
/** Repairs worth telling the owner about; the normal tidying (6 decimals, ring direction, altitude…) is not listed per plot. */
const worthTelling = (fixes: AppliedFix[]) => fixes.filter((f) => ISSUE_CATALOG[f.code].severity !== "info");

const round7 = (n: number) => Math.round(n * 1e7) / 1e7;

/** A square of exactly `areaHa` centred on the point, for the analysis API (which needs polygons). */
export function squareAround(lon: number, lat: number, areaHa: number): LonLatRing {
  const [x, y] = fromLonLat([lon, lat]);
  const square = (half: number) => [
    [x - half, y + half],
    [x + half, y + half],
    [x + half, y - half],
    [x - half, y - half],
  ];
  let half = Math.sqrt(areaHa * 10_000) / 2 / Math.cos((lat * Math.PI) / 180);
  const first = square(half);
  const measured = getArea(new Polygon([[...first, first[0]]]), { projection: "EPSG:3857" });
  if (measured > 0) half *= Math.sqrt((areaHa * 10_000) / measured);
  return square(half).map((c) => {
    const [lo, la] = toLonLat(c);
    return [round7(lo), round7(la)] as [number, number];
  });
}

/** A closed ring of a checked polygon → the open ring the analysis API takes. */
const openRing = (ring: number[][]): LonLatRing => ring.slice(0, -1).map((p) => [p[0], p[1]] as [number, number]);

/**
 * The polygons sent to the analysis API for a checked geometry: the outer
 * boundary of each polygon, a square per point (its share of "Area", or 4 ha).
 * null for a geometry the analysis can't take.
 */
function partsOf(geometry: Obj | null, areaHa: number | null): LonLatRing[] | null {
  const c = geometry?.coordinates;
  if (!Array.isArray(c) || !c.length) return null;
  switch (geometry!.type) {
    case "Polygon":
      return [openRing(c[0] as number[][])];
    case "MultiPolygon":
      return (c as number[][][][]).map((poly) => openRing(poly[0]));
    case "Point":
      return typeof c[0] === "number" ? [squareAround(c[0], c[1] as number, areaHa ?? POINT_DEFAULT_HA)] : null;
    case "MultiPoint": {
      const each = (areaHa ?? POINT_DEFAULT_HA * c.length) / c.length;
      return (c as number[][]).map((p) => squareAround(p[0], p[1], each));
    }
    default:
      return null;
  }
}

const plotKeyOf = (parts: LonLatRing[]) =>
  parts.length === 1 ? ringKey(parts[0]) : createHash("sha256").update(parts.map(canonicalRing).sort().join("|")).digest("hex");

type Base = Omit<ParsedRecord, "valid" | "issues" | "parts" | "plotKey" | "areaHa">;

function invalid(base: Base, issues: string[]): ParsedRecord {
  return { ...base, parts: null, plotKey: null, areaHa: 0, valid: false, issues };
}

let reportedCrash = false;

/**
 * Checks one feature and repairs what can be repaired safely: `checker` (one
 * per upload, from newChecker) also compares it with the plots before it.
 * `maxFeatureBytes`: a plot that alone would go over the EUIS size limit can
 * never be filed, so it is invalid.
 */
export function normalizeFeature(item: ScannedItem, seq: number, maxFeatureBytes: number, checker: CollectionValidator): ParsedRecord {
  const fallbackName = `Plot ${seq + 1}`;
  const empty: Base = { seq, name: fallbackName, plotRef: null, geomType: null, feature: null, bytes: item.rawBytes, warnings: [], repairs: [] };
  if (item.problem === "oversize") return invalid(empty, [TOO_LARGE]);
  if (item.problem === "not_object" || !item.raw) return invalid(empty, ["This entry of the features list is not a GeoJSON Feature."]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(item.raw.toString("utf8"));
  } catch {
    return invalid(empty, ["This feature is not valid JSON."]);
  }

  let repaired: unknown;
  let fixes: AppliedFix[];
  let report: FeatureReport;
  try {
    ({ feature: repaired, fixes } = fixFeature(parsed, seq, CHECKS));
    report = checker.feature(repaired, seq);
  } catch (e) {
    if (!reportedCrash) {
      reportedCrash = true;
      console.error("[enterprise] GeoJSON check failed:", e instanceof Error ? e.message : e);
    }
    return invalid(empty, ["This feature could not be checked."]);
  }

  const f = isObj(repaired) ? repaired : {};
  const props = isObj(f.properties) ? f.properties : {};
  const geometry = isObj(f.geometry) ? f.geometry : null;
  const feature = JSON.stringify(repaired);
  const base: Base = {
    seq,
    name: firstOf(props, NAME_KEYS) || fallbackName,
    plotRef: firstOf(props, REF_KEYS) || text(f.id) || null,
    geomType: typeof geometry?.type === "string" ? geometry.type.slice(0, 40) : null,
    feature,
    bytes: Buffer.byteLength(feature),
    warnings: messages(report.issues.filter((i) => i.severity === "warning" && i.code !== "geometry_collection")),
    repairs: messages(worthTelling(fixes)),
  };

  const errors = report.issues.filter((i) => i.severity === "error");
  if (errors.length) return invalid(base, messages(errors));
  if (base.bytes > maxFeatureBytes) return invalid(base, [TOO_LARGE]);
  const parts = partsOf(geometry, report.areaHa);
  if (!parts) {
    return invalid(base, [
      base.geomType === "GeometryCollection"
        ? "A GeometryCollection that mixes points and polygons can't be analyzed, and EUIS expects a Point, MultiPoint, Polygon or MultiPolygon. Put each in its own feature."
        : `${base.geomType ?? "This"} geometry is not supported. EUIS accepts Point, MultiPoint, Polygon and MultiPolygon.`,
    ]);
  }
  return { ...base, parts, areaHa: report.areaHa ?? 0, plotKey: plotKeyOf(parts), valid: true, issues: [] };
}
