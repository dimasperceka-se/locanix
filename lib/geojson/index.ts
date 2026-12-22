/**
 * GeoJSON validation and repair for EUDR plots: one module for the workspace
 * upload (browser) and the Enterprise datasets (server). Pure TypeScript, no
 * dependencies. docs/geojson-validation.md lists every check and fix with the
 * public rule behind it (RFC 7946, the EUIS GeoJSON File Description, the EUIS
 * API and UI Validation Rules).
 *
 *   const report = validate(text, { byteSize: file.size });
 *   const { output, fixes, remaining } = fix(text);
 *
 * Large files can be checked one feature at a time with CollectionValidator
 * (and repaired with fixFeature).
 */
export { validate, validateFeature, CollectionValidator, fix, checkRing } from "./api";
export { resolveOptions, EUIS_MAX_BYTES, EUIS_MAX_PRODUCERS, POINT_MAX_HA, POINT_DEFAULT_HA } from "./validate";
export type { ResolvedOptions } from "./validate";
export { fixFeature } from "./fix";
export { ISSUE_CATALOG, ISSUE_CODES } from "./codes";
export type { CodeInfo, FixKind } from "./codes";
export { COUNTRY_CODES, suggestCountry } from "./countries";
export { EARTH_RADIUS_M, MIN_AREA_HA, ringAreaHa, ringSignedAreaM2, trunc6 } from "./geometry";
export { orient2d, pointInRing, segmentHit } from "./predicates";
export type {
  AppliedFix,
  FeatureReport,
  FixResult,
  GeoJsonOptions,
  Issue,
  IssueCode,
  IssueLocation,
  Severity,
  ValidationResult,
} from "./types";
