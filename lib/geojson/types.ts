/**
 * Types of the GeoJSON validation and repair module (lib/geojson).
 *
 * The module is pure TypeScript without dependencies, so the same code runs in
 * the browser (workspace uploads) and in Node (Enterprise datasets).
 * docs/geojson-validation.md lists every check, its severity and its source.
 */

/**
 * - "error": EUIS would reject it, or the plot can't be analyzed.
 * - "warning": accepted, but probably a mistake worth a look.
 * - "info": harmless departure from the standard form; fix() normalises it and
 *   a user interface may hide it.
 */
export type Severity = "error" | "warning" | "info";

export type IssueCode =
  // The file as a whole
  | "invalid_json"
  | "not_an_object"
  | "unknown_type"
  | "not_feature_collection"
  | "features_missing"
  | "empty_collection"
  | "too_many_features"
  | "file_too_large"
  | "crs_member"
  | "crs_not_wgs84"
  | "too_many_producers"
  // One element of "features"
  | "feature_not_object"
  | "not_a_feature"
  | "nested_feature_collection"
  | "wrong_type_case"
  | "properties_missing"
  | "properties_not_object"
  | "geometry_missing"
  | "geometry_null"
  | "geometry_not_object"
  | "feature_as_geometry"
  | "duplicate_geometry"
  | "bbox_invalid"
  // Geometry types and structure
  | "unsupported_geometry_type"
  | "unknown_geometry_type"
  | "geometry_collection"
  | "feature_in_geometry_collection"
  | "coordinates_missing"
  | "empty_geometry"
  | "wrong_nesting"
  | "single_part_multi"
  | "too_many_parts"
  | "duplicate_part"
  | "duplicate_point"
  // Positions
  | "position_invalid"
  | "coordinate_not_number"
  | "coordinate_not_finite"
  | "coordinate_out_of_range"
  | "projected_coordinates"
  | "extra_coordinate_values"
  | "coordinate_precision_low"
  | "coordinate_precision_high"
  // Boundaries (rings) and polygons
  | "ring_not_closed"
  | "ring_too_few_positions"
  | "ring_too_many_positions"
  | "duplicate_position"
  | "spike"
  | "self_intersection"
  | "zero_area"
  | "ring_orientation"
  | "polygon_has_holes"
  | "crosses_antimeridian"
  | "parts_overlap"
  | "parts_share_edge"
  | "duplicate_after_truncation"
  | "invalid_after_truncation"
  | "area_very_large"
  | "area_very_small"
  // EUIS properties
  | "property_name_case"
  | "property_name_conflict"
  | "reserved_property_name"
  | "property_not_string"
  | "property_whitespace"
  | "producer_country_missing"
  | "producer_country_invalid"
  | "producer_name_missing"
  | "production_place_missing"
  | "area_not_number"
  | "area_invalid"
  | "point_area_missing"
  | "point_area_too_large"
  | "point_area_too_small"
  | "area_mismatch";

/** Where in a feature a problem is. Indexes count from 0. */
export type IssueLocation = {
  /** Member of a MultiPolygon, MultiPoint or GeometryCollection. */
  part?: number;
  /** Ring of a polygon: 0 is the outer boundary, 1 and up are holes. */
  ring?: number;
  /** Position in the ring, line or MultiPoint. */
  position?: number;
  /** [longitude, latitude] at or near the problem. */
  coordinate?: [number, number];
  /** JSON path inside the feature, e.g. ["geometry", "coordinates", 0, 3]. */
  path?: (string | number)[];
};

export type Issue = {
  /** Stable snake_case identifier; see ISSUE_CATALOG and docs/geojson-validation.md. */
  code: IssueCode;
  severity: Severity;
  /** Plain English for the person who made the file. Numbers in it count from 1. */
  message: string;
  /** 0-based index in "features"; null for a problem of the file as a whole. */
  featureIndex: number | null;
  /**
   * fix() with the same options repairs it: afterwards no issue of this code
   * is left in this feature (or in the file, for a file issue). Found by running
   * the repair, so it holds whatever else is wrong with the feature. Never set
   * for a code that ISSUE_CATALOG marks fix: "no".
   */
  fixable: boolean;
  location?: IssueLocation;
  /** How many places this issue stands for (e.g. 3 repeated points), when more than one. */
  count?: number;
  /** The other feature involved (0-based), e.g. the earlier copy of a duplicate plot. */
  relatedFeatureIndex?: number;
  /** What to do about it when fix() doesn't, e.g. an option of fix() that would. */
  suggestion?: string;
};

export type GeoJsonOptions = {
  /**
   * EUIS file variant ("GeoJSON File Description", File Variants): "I" for the
   * API and the producer-level import, "II" for the commodity-level import,
   * where every feature carries ProducerCountry. Default "I".
   */
  euisFileType?: "I" | "II";
  /** Commodity of the plots. "cattle" lets a point stand for more than 4 ha (EUIS Validation Rules). */
  commodity?: string;
  /** Size of the file in bytes, to check the EUIS limit on geolocation data. */
  byteSize?: number;
  /** EUIS limit on the geolocation data of one DDS. Default 25,000,000 bytes. */
  maxBytes?: number;
  /** Most features in one collection. Default: no limit. */
  maxFeatures?: number;
  /** Most positions in one boundary (Locanix analysis limit). Default 5,000. */
  maxRingPositions?: number;
  /** Most polygons or points in one Multi geometry (Locanix analysis limit). Default 500. */
  maxParts?: number;
  /** Plots larger than this many hectares get a warning. Default 10,000. */
  largeAreaHa?: number;
  /** Polygons smaller than this many hectares (but at least 0.0001 ha) get a warning. Default 0.01. */
  smallAreaHa?: number;
  /** Check the geometry again as EUIS stores it, cut to 6 decimals. Default true. */
  checkTruncation?: boolean;
  /** Look for features with the same geometry. Default true. */
  checkDuplicates?: boolean;
  /** Most issues kept per feature, errors first; the rest are dropped (and not counted). Default 50. */
  maxIssuesPerFeature?: number;

  /* Repairs. validate() marks an issue fixable when fix() with the same options repairs it, so pass the same options to both. */

  /**
   * fix(): cut coordinates to 6 decimals, exactly as EUIS does when it stores
   * them. Default: the value of checkTruncation (true), so a cut that breaks a
   * plot has always been reported by validate() first.
   */
  truncateCoordinates?: boolean;
  /** fix(): swap longitude and latitude in features where only the swapped order is in range. Default false. */
  swapCoordinates?: boolean;
  /** fix(): turn closed LineStrings (first point = last point) into Polygons. Default false. */
  closedLinesToPolygons?: boolean;
  /**
   * fix(): split a boundary that crosses or touches itself into separate
   * polygons at the crossing points, when every resulting polygon is valid and
   * none overlaps another. Default false: the result may differ from what was
   * meant (e.g. two corners entered in the wrong order).
   */
  splitSelfIntersections?: boolean;
  /** fix(): remove the holes of polygons, so the plot also covers the land inside them. Default false. */
  fillHoles?: boolean;
};

export type FeatureReport = {
  /** 0-based index in "features". */
  index: number;
  /** No issue of severity "error". */
  valid: boolean;
  issues: Issue[];
  /** The geometry type as written in the file, if any. */
  geometryType: string | null;
  /**
   * Hectares as EUIS counts them: polygons measured on a sphere of radius
   * 6,371,008.8 m (the same formula as OpenLayers' getArea, used elsewhere in
   * Locanix), points from "Area" or 4 ha each when it is missing. null when the
   * geometry can't be measured.
   */
  areaHa: number | null;
};

export type ValidationResult = {
  /** No issue of severity "error" anywhere. */
  valid: boolean;
  featureCount: number;
  validFeatureCount: number;
  counts: Record<Severity, number>;
  /** Problems of the file as a whole (featureIndex null). */
  collectionIssues: Issue[];
  /** One report per element of "features", in file order. */
  features: FeatureReport[];
  /** Every issue: the file's first, then feature by feature. */
  issues: Issue[];
};

export type AppliedFix = {
  code: IssueCode;
  /** 0-based index in "features"; null for a change to the file as a whole. */
  featureIndex: number | null;
  /** What was changed, in plain English. */
  message: string;
  location?: IssueLocation;
  /** How many places were changed, when more than one. */
  count?: number;
};

export type FixResult = {
  /** The repaired GeoJSON; the input itself is never modified. */
  output: unknown;
  /** Every change made, in order. */
  fixes: AppliedFix[];
  /** The issues left in the output. */
  remaining: Issue[];
  /** The full validation of the output. */
  report: ValidationResult;
};
