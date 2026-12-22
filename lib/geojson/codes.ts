import type { GeoJsonOptions, IssueCode, Severity } from "./types";

/**
 * Every issue code with its severity, how fix() repairs it, and the public
 * rule it comes from. docs/geojson-validation.md explains each one; a unit
 * test keeps the two in step.
 *
 * The `fix` kind describes the repair fix() has for the code. Whether one
 * particular issue is repaired is its `fixable` flag: validate() sets it by
 * running the repair (see api.ts), and never for a code marked "no".
 *
 * Sources:
 * - RFC 7946, "The GeoJSON Format" (IETF, 2016).
 * - EUIS "GeoJSON File Description", EUIS "API and UI Validation Rules" and the
 *   EUIS FAQ, in the EUDR Information System – Operator API Reference
 *   published by the European Commission.
 * - "Locanix": limits of Locanix's own analysis pipeline, or plausibility
 *   checks that catch likely mistakes without a rule behind them.
 */
export type FixKind =
  /** fix() repairs it (when `option` names an option: with that option on, which for truncateCoordinates is the default). */
  | "yes"
  /** fix() repairs it when the data allows (see the docs); with the option named in `option`, if any, more often or always. */
  | "sometimes"
  /** Only with the option named in `option`, and only when the data allows. */
  | "option"
  /** Never: the person who made the file has to decide. */
  | "no";

export type CodeInfo = { severity: Severity; fix: FixKind; option?: keyof GeoJsonOptions; source: string };

const EUIS_DESC = "EUIS GeoJSON File Description";
const EUIS_RULES = "EUIS API and UI Validation Rules";
const COMMON = `${EUIS_DESC}, Common GeoJSON file errors`;

export const ISSUE_CATALOG: Record<IssueCode, CodeInfo> = {
  // The file as a whole
  invalid_json: { severity: "error", fix: "no", source: `RFC 7946 §2; ${COMMON} #8` },
  not_an_object: { severity: "error", fix: "no", source: "RFC 7946 §2, §3" },
  unknown_type: { severity: "error", fix: "no", source: "RFC 7946 §3, §7" },
  not_feature_collection: { severity: "warning", fix: "yes", source: `${EUIS_DESC}, Definitions and Examples; RFC 7946 §3.3` },
  features_missing: { severity: "error", fix: "no", source: "RFC 7946 §3.3" },
  empty_collection: { severity: "error", fix: "no", source: `${EUIS_DESC}, Definitions (FeatureCollection: one or more features)` },
  too_many_features: { severity: "error", fix: "no", source: "Locanix (maxFeatures option)" },
  file_too_large: { severity: "error", fix: "no", source: `${EUIS_RULES}, Geolocation data size; ${COMMON} #16` },
  crs_member: { severity: "info", fix: "yes", source: "RFC 7946 §4 and Appendix B.1" },
  crs_not_wgs84: { severity: "error", fix: "no", source: `RFC 7946 §4; ${EUIS_DESC}, Introduction (WGS 84 only)` },
  too_many_producers: { severity: "error", fix: "no", source: `${EUIS_RULES}, Geolocation Producers information` },

  // One element of "features"
  feature_not_object: { severity: "error", fix: "no", source: "RFC 7946 §3.3" },
  not_a_feature: { severity: "error", fix: "sometimes", source: "RFC 7946 §3.2, §3.3" },
  nested_feature_collection: { severity: "error", fix: "no", source: "RFC 7946 §3.3" },
  wrong_type_case: { severity: "error", fix: "yes", source: `RFC 7946 §1.4 (case-sensitive types); ${EUIS_DESC}, Definitions` },
  properties_missing: { severity: "info", fix: "yes", source: "RFC 7946 §3.2" },
  properties_not_object: { severity: "error", fix: "no", source: "RFC 7946 §3.2" },
  geometry_missing: { severity: "error", fix: "no", source: "RFC 7946 §3.2" },
  geometry_null: { severity: "error", fix: "no", source: `${EUIS_RULES}, Mandatory geolocation` },
  geometry_not_object: { severity: "error", fix: "no", source: "RFC 7946 §3.2" },
  feature_as_geometry: { severity: "error", fix: "sometimes", source: "RFC 7946 §3.2" },
  duplicate_geometry: { severity: "warning", fix: "no", source: "Locanix (plausibility)" },
  bbox_invalid: { severity: "warning", fix: "yes", source: "RFC 7946 §5" },

  // Geometry types and structure
  unsupported_geometry_type: { severity: "error", fix: "option", option: "closedLinesToPolygons", source: `${EUIS_DESC}, Definitions; ${COMMON} #5` },
  unknown_geometry_type: { severity: "error", fix: "no", source: `RFC 7946 §1.4, §3.1; ${COMMON} #5` },
  geometry_collection: { severity: "warning", fix: "sometimes", source: "RFC 7946 §3.1.8" },
  feature_in_geometry_collection: { severity: "error", fix: "sometimes", source: "RFC 7946 §3.1.8" },
  coordinates_missing: { severity: "error", fix: "no", source: `RFC 7946 §3.1; ${EUIS_DESC}, Definitions` },
  empty_geometry: { severity: "error", fix: "no", source: `RFC 7946 §3.1; ${EUIS_RULES}, Mandatory geolocation` },
  wrong_nesting: { severity: "error", fix: "sometimes", source: "RFC 7946 §3.1.2–§3.1.7" },
  single_part_multi: { severity: "info", fix: "yes", source: `${EUIS_DESC}, Definitions (MultiPoint and MultiPolygon: two or more)` },
  too_many_parts: { severity: "error", fix: "no", source: "Locanix (maxParts option)" },
  duplicate_part: { severity: "error", fix: "sometimes", source: `${EUIS_RULES}, Geolocation invalid geometry; ${COMMON} #2` },
  duplicate_point: { severity: "warning", fix: "yes", source: "Locanix (plausibility)" },

  // Positions
  position_invalid: { severity: "error", fix: "no", source: `RFC 7946 §3.1.1; ${EUIS_DESC}, Definitions` },
  coordinate_not_number: { severity: "error", fix: "yes", source: `RFC 7946 §3.1.1; ${COMMON} #14` },
  coordinate_not_finite: { severity: "error", fix: "no", source: "RFC 7946 §3.1.1" },
  coordinate_out_of_range: { severity: "error", fix: "option", option: "swapCoordinates", source: `${EUIS_RULES}, Geolocation invalid coordinates; ${COMMON} #11` },
  projected_coordinates: { severity: "error", fix: "no", source: `RFC 7946 §4; ${EUIS_DESC}, Introduction (convert to WGS 84)` },
  extra_coordinate_values: { severity: "info", fix: "yes", source: `RFC 7946 §3.1.1; ${EUIS_DESC}, Definitions` },
  coordinate_precision_low: { severity: "warning", fix: "no", source: "EUIS FAQ, What is geolocation in EUDR context? (at least 6 decimal digits)" },
  coordinate_precision_high: { severity: "info", fix: "yes", option: "truncateCoordinates", source: `${EUIS_DESC}, Important notes; ${EUIS_RULES}, Geolocation invalid coordinates; RFC 7946 §11.2` },

  // Boundaries (rings) and polygons
  ring_not_closed: { severity: "error", fix: "yes", source: `RFC 7946 §3.1.6; ${COMMON} #4` },
  ring_too_few_positions: { severity: "error", fix: "sometimes", source: `RFC 7946 §3.1.6; ${EUIS_DESC}, Definitions (Polygon: at least four pairs)` },
  ring_too_many_positions: { severity: "error", fix: "no", source: "Locanix (maxRingPositions option)" },
  duplicate_position: { severity: "error", fix: "yes", source: `${COMMON} #7` },
  spike: { severity: "error", fix: "sometimes", source: `${COMMON} #2; ${EUIS_RULES}, Geolocation invalid geometry` },
  self_intersection: { severity: "error", fix: "sometimes", option: "splitSelfIntersections", source: `${EUIS_DESC}, Definitions; ${COMMON} #1, #2` },
  zero_area: { severity: "error", fix: "no", source: `${COMMON} #6; ${EUIS_RULES}, Geolocation area for point (0.0001 ha minimum)` },
  ring_orientation: { severity: "info", fix: "yes", source: "RFC 7946 §3.1.6 (right-hand rule)" },
  polygon_has_holes: { severity: "error", fix: "sometimes", option: "fillHoles", source: `${EUIS_DESC}, Definitions; ${COMMON} #3, #15` },
  crosses_antimeridian: { severity: "error", fix: "no", source: "RFC 7946 §3.1.9" },
  parts_overlap: { severity: "error", fix: "no", source: `${EUIS_RULES}, Geolocation invalid geometry; ${COMMON} #2` },
  parts_share_edge: { severity: "warning", fix: "no", source: `${EUIS_RULES}, Geolocation invalid geometry (OGC Simple Features validity)` },
  duplicate_after_truncation: { severity: "error", fix: "yes", option: "truncateCoordinates", source: `${COMMON} #7; ${EUIS_DESC}, Important notes` },
  invalid_after_truncation: { severity: "error", fix: "sometimes", source: `${EUIS_DESC}, Important notes; ${COMMON} #7` },
  area_very_large: { severity: "warning", fix: "no", source: "EUIS FAQ, What is a plot of land?; Locanix (largeAreaHa option)" },
  area_very_small: { severity: "warning", fix: "no", source: "Locanix (smallAreaHa option)" },

  // EUIS properties
  property_name_case: { severity: "warning", fix: "yes", source: `${EUIS_DESC}, Definitions (other properties are ignored); ${COMMON} #9` },
  property_name_conflict: { severity: "warning", fix: "no", source: `${COMMON} #9` },
  reserved_property_name: { severity: "error", fix: "no", source: `${COMMON} #9` },
  property_not_string: { severity: "warning", fix: "sometimes", source: `${EUIS_DESC}, Definitions` },
  property_whitespace: { severity: "info", fix: "yes", source: "Locanix (normalisation)" },
  producer_country_missing: { severity: "error", fix: "no", source: `${EUIS_DESC}, File Variants (Type II); ${EUIS_RULES}, Production country` },
  producer_country_invalid: { severity: "error", fix: "sometimes", source: `${COMMON} #12; ${EUIS_RULES}, Production country` },
  producer_name_missing: { severity: "warning", fix: "no", source: `${EUIS_DESC}, File Variants (Type II: producers grouped by ProducerName and ProducerCountry)` },
  production_place_missing: { severity: "info", fix: "no", source: `${EUIS_DESC}, Important notes (ProductionPlace recommended)` },
  area_not_number: { severity: "error", fix: "sometimes", source: `${COMMON} #14` },
  area_invalid: { severity: "error", fix: "no", source: `${EUIS_RULES}, Geolocation area for point` },
  point_area_missing: { severity: "warning", fix: "no", source: `${EUIS_DESC}, Important notes; ${EUIS_RULES}, Geolocation area for point (4 ha by default)` },
  point_area_too_large: { severity: "error", fix: "no", source: `${EUIS_RULES}, Geolocation area for point; EUIS FAQ, What is geolocation in EUDR context?` },
  point_area_too_small: { severity: "error", fix: "no", source: `${EUIS_RULES}, Geolocation area for point (at least 0.0001 ha)` },
  area_mismatch: { severity: "warning", fix: "no", source: "Locanix (plausibility)" },
};

export const ISSUE_CODES = Object.keys(ISSUE_CATALOG) as IssueCode[];
