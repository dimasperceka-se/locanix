import { ISSUE_CATALOG } from "./codes";
import { repairFeature, repairInput } from "./fix";
import type { FeatureReport, FixResult, GeoJsonOptions, IssueCode, ValidationResult } from "./types";
import { CollectionChecker, checkFeature, checkGeoJson, isObject, resolveOptions, type ResolvedOptions } from "./validate";

/** Codes fix() has a repair for (ISSUE_CATALOG: anything but "no"). */
const repairable = (code: IssueCode) => ISSUE_CATALOG[code].fix !== "no";

/**
 * The public validate() and fix(). An issue is marked fixable when fix() with
 * the same options leaves no issue of its code in the feature, and the catalog
 * lists a repair for the code. settle() finds out by running the repair on the
 * feature (validate.ts' own `fixable` flags are first estimates), so the flag
 * holds whatever the combination of problems: one repair can make room for
 * another, and a repair that would leave more errors is not made.
 */
function settle(report: FeatureReport, raw: unknown, o: ResolvedOptions) {
  if (!report.issues.some((i) => repairable(i.code))) return;
  const r = repairFeature(raw, report.index, o);
  for (const issue of report.issues) issue.fixable = r.fixes.length > 0 && repairable(issue.code) && !r.left.has(issue.code);
}

/**
 * Checks a FeatureCollection one feature at a time, for files too large to hold
 * in memory (the Enterprise upload). Call feature() for every element of
 * "features" in file order, then finish() for the problems of the whole file.
 */
export class CollectionValidator extends CollectionChecker {
  constructor(options?: GeoJsonOptions) {
    super(options, settle);
  }
}

/**
 * Validates GeoJSON text or a parsed value: a FeatureCollection (the EUIS
 * form), a single Feature or a bare geometry.
 */
export function validate(input: unknown, options?: GeoJsonOptions): ValidationResult {
  return checkGeoJson(input, options, settle);
}

/** Checks one feature on its own (no comparison with other features). */
export function validateFeature(feature: unknown, index = 0, options?: GeoJsonOptions): FeatureReport {
  const o = resolveOptions(options);
  const { report } = checkFeature(feature, index, o);
  settle(report, feature, o);
  return report;
}

/** Bytes of a string in UTF-8. */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i += 1;
    } else n += 3;
  }
  return n;
}

/**
 * Repairs GeoJSON text or a parsed value and validates the result. `output`
 * is the repaired GeoJSON as an object (the input when it can't be parsed);
 * the input itself is never modified. With options.byteSize, the size limit is
 * checked again on the repaired file written as compact JSON.
 */
export function fix(input: unknown, options?: GeoJsonOptions): FixResult {
  const o = resolveOptions(options);
  const { output, fixes } = repairInput(input, o);
  const again = o.byteSize !== null && isObject(output) ? { ...options, byteSize: utf8Length(JSON.stringify(output)) } : options;
  const report = validate(output, again);
  return { output, fixes, remaining: report.issues, report };
}

/**
 * The checks the workspace uses on a ring of [lon, lat] (open, as lib/geo.ts
 * keeps them, or closed), in the shape of lib/geo.ts' GeoChecks, plus the
 * issues behind them. The 6-decimal check is off: the workspace stores the
 * points it is given.
 */
export function checkRing(ring: ArrayLike<ArrayLike<number>>, options?: GeoJsonOptions) {
  const positions = Array.from(ring, (p) => [p[0], p[1]]);
  const n = positions.length;
  const isClosed = n > 1 && positions[0][0] === positions[n - 1][0] && positions[0][1] === positions[n - 1][1];
  const closed = n > 0 && !isClosed ? [...positions, positions[0]] : positions;
  const report = validateFeature({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [closed] } }, 0, { checkTruncation: false, ...options });
  const issues = report.issues.filter((i) => !["production_place_missing", "ring_orientation", "coordinate_precision_low", "coordinate_precision_high"].includes(i.code));
  const has = (...codes: IssueCode[]) => issues.some((i) => codes.includes(i.code));
  return {
    valid: report.valid,
    issues,
    areaHa: report.areaHa ?? 0,
    duplicateVertices: has("duplicate_position"),
    zeroArea: has("zero_area", "ring_too_few_positions"),
    selfIntersection: has("self_intersection", "spike"),
  };
}
