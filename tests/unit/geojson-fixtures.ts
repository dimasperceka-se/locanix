/**
 * Hand-made GeoJSON for the lib/geojson tests: small builders, and one or more
 * fixtures for every issue code. Coordinates have 6 decimals (as EUIS keeps)
 * unless a fixture is about precision.
 */
import type { GeoJsonOptions, IssueCode } from "../../lib/geojson";

export type Pos = [number, number];
type Obj = Record<string, unknown>;

/** Rounded to 6 decimals, as a well-made file has them. */
export const p6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Closed square ring, counter-clockwise unless `cw`. Side in degrees (0.001° ≈ 111 m at the equator). */
export function square(x: number, y: number, side = 0.001, cw = false): Pos[] {
  const r: Pos[] = [
    [p6(x), p6(y)],
    [p6(x + side), p6(y)],
    [p6(x + side), p6(y + side)],
    [p6(x), p6(y + side)],
  ];
  if (cw) r.reverse();
  return [...r, r[0]];
}

/** Closed ring from open positions. */
export const ring = (...pts: Pos[]): Pos[] => [...pts, pts[0]];

export const polygon = (...rings: unknown[]) => ({ type: "Polygon", coordinates: rings });
export const multiPolygon = (...polys: unknown[][]) => ({ type: "MultiPolygon", coordinates: polys });
export const point = (x: number, y: number) => ({ type: "Point", coordinates: [x, y] });

export const feature = (geometry: unknown, properties: Obj | null = { ProductionPlace: "Plot" }): Obj => ({ type: "Feature", properties, geometry });
export const collection = (...features: unknown[]): Obj => ({ type: "FeatureCollection", features });
/** A FeatureCollection with one feature per geometry. */
export const fc = (...geometries: unknown[]) => collection(...geometries.map((g, i) => feature(g, { ProductionPlace: `Plot ${i + 1}` })));

/** A clean plot: about 1.23 ha, 6-decimal coordinates, counter-clockwise. */
export const X = 101.123451;
export const Y = 0.512341;
export const goodSquare = () => square(X, Y);

export type Fixture = {
  name: string;
  input: unknown;
  options?: GeoJsonOptions;
  /** Codes validate() must report (in any feature or the file). */
  expect: IssueCode[];
};

const bowTie = (): Pos[] => ring([X, Y], [p6(X + 0.001), p6(Y + 0.001)], [p6(X + 0.001), Y], [X, p6(Y + 0.001)]);
/** Two squares meeting at one corner, drawn as one boundary (a figure 8 that touches itself). */
const pinch = (): Pos[] => {
  const a = 0.001;
  return ring([X, Y], [p6(X + a), Y], [p6(X + a), p6(Y + a)], [p6(X + 2 * a), p6(Y + a)], [p6(X + 2 * a), p6(Y + 2 * a)], [p6(X + a), p6(Y + 2 * a)], [p6(X + a), p6(Y + a)], [X, p6(Y + a)]);
};
/** Simple as written; once cut to 6 decimals, point 4 lands on the first side. */
const notchedOnGrid = (): Pos[] =>
  ring([X, Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [p6(X + 0.0005), Y + 0.00000005], [X, p6(Y + 0.001)]);

export const FIXTURES: Fixture[] = [
  // The file as a whole
  { name: "invalid JSON", input: '{"type": "FeatureCollection", "features": [', expect: ["invalid_json"] },
  { name: "empty text", input: "  ", expect: ["invalid_json"] },
  { name: "not an object", input: "[1, 2]", expect: ["not_an_object"] },
  { name: "unknown type", input: { type: "Topology", objects: {} }, expect: ["unknown_type"] },
  { name: "single Feature", input: feature(polygon(goodSquare())), expect: ["not_feature_collection"] },
  { name: "bare geometry", input: polygon(goodSquare()), expect: ["not_feature_collection"] },
  { name: "features missing", input: { type: "FeatureCollection" }, expect: ["features_missing"] },
  { name: "empty collection", input: collection(), expect: ["empty_collection"] },
  { name: "too many features", input: fc(polygon(goodSquare()), polygon(square(X + 0.01, Y)), polygon(square(X + 0.02, Y))), options: { maxFeatures: 2 }, expect: ["too_many_features"] },
  { name: "file too large", input: fc(polygon(goodSquare())), options: { byteSize: 30_000_000 }, expect: ["file_too_large"] },
  {
    name: "crs naming WGS 84",
    input: { ...fc(polygon(goodSquare())), crs: { type: "name", properties: { name: "urn:ogc:def:crs:OGC:1.3:CRS84" } } },
    expect: ["crs_member"],
  },
  { name: "crs naming UTM", input: { ...fc(polygon(goodSquare())), crs: { type: "name", properties: { name: "EPSG:32748" } } }, expect: ["crs_not_wgs84"] },
  {
    name: "more than 1,000 producers",
    input: collection(...Array.from({ length: 1001 }, (_, i) => feature(point(p6(X + i * 0.001), Y), { ProducerName: `Producer ${i}`, ProducerCountry: "ID", ProductionPlace: "P", Area: 1 }))),
    options: { euisFileType: "II" },
    expect: ["too_many_producers"],
  },
  { name: "root type in lower case", input: { type: "featurecollection", features: [feature(polygon(goodSquare()))] }, expect: ["wrong_type_case"] },
  { name: "root bbox not 4 numbers", input: { ...fc(polygon(goodSquare())), bbox: [1, 2, 3] }, expect: ["bbox_invalid"] },

  // Elements of "features"
  { name: "feature is a number", input: collection(42), expect: ["feature_not_object"] },
  { name: "feature is a bare geometry", input: collection(polygon(goodSquare())), expect: ["not_a_feature"] },
  { name: "feature without type", input: collection({ properties: {}, geometry: polygon(goodSquare()) }), expect: ["not_a_feature"] },
  { name: "feature of unknown type", input: collection({ type: "Place", geometry: polygon(goodSquare()) }), expect: ["not_a_feature"] },
  { name: "FeatureCollection inside features", input: collection(collection(feature(polygon(goodSquare())))), expect: ["nested_feature_collection"] },
  { name: "feature type in lower case", input: collection({ type: "feature", properties: {}, geometry: polygon(goodSquare()) }), expect: ["wrong_type_case"] },
  { name: "geometry type in lower case", input: fc({ type: "polygon", coordinates: [goodSquare()] }), expect: ["wrong_type_case"] },
  { name: "properties missing", input: collection({ type: "Feature", geometry: polygon(goodSquare()) }), expect: ["properties_missing"] },
  { name: "properties not an object", input: collection({ type: "Feature", properties: "Farm", geometry: polygon(goodSquare()) }), expect: ["properties_not_object"] },
  { name: "geometry missing", input: collection({ type: "Feature", properties: {} }), expect: ["geometry_missing"] },
  { name: "geometry null", input: collection(feature(null)), expect: ["geometry_null"] },
  { name: "geometry as text", input: collection(feature("POLYGON((1 2, 3 4, 5 6, 1 2))")), expect: ["geometry_not_object"] },
  { name: "Feature as geometry", input: fc({ type: "Feature", properties: {}, geometry: polygon(goodSquare()) }), expect: ["feature_as_geometry"] },
  { name: "Feature with properties as geometry", input: fc({ type: "Feature", properties: { a: 1 }, geometry: polygon(goodSquare()) }), expect: ["feature_as_geometry"] },
  { name: "two features, same plot", input: fc(polygon(goodSquare()), polygon([...goodSquare()].reverse())), expect: ["duplicate_geometry"] },
  { name: "feature bbox too small", input: collection({ ...feature(polygon(goodSquare())), bbox: [X, Y, X + 0.0005, Y + 0.0005] }), expect: ["bbox_invalid"] },
  { name: "geometry bbox not numbers", input: fc({ ...polygon(goodSquare()), bbox: ["a", "b", "c", "d"] }), expect: ["bbox_invalid"] },

  // Geometry types and structure
  { name: "LineString", input: fc({ type: "LineString", coordinates: [[X, Y], [p6(X + 0.001), Y]] }), expect: ["unsupported_geometry_type"] },
  { name: "closed LineString", input: fc({ type: "LineString", coordinates: goodSquare() }), expect: ["unsupported_geometry_type"] },
  { name: "closed LineString, closedLinesToPolygons", input: fc({ type: "LineString", coordinates: goodSquare() }), options: { closedLinesToPolygons: true }, expect: ["unsupported_geometry_type"] },
  { name: "closed MultiLineString, closedLinesToPolygons", input: fc({ type: "MultiLineString", coordinates: [goodSquare(), square(X + 0.01, Y)] }), options: { closedLinesToPolygons: true }, expect: ["unsupported_geometry_type"] },
  { name: "unknown geometry type", input: fc({ type: "Circle", coordinates: [X, Y], radius: 50 }), expect: ["unknown_geometry_type"] },
  {
    name: "GeometryCollection of polygons",
    input: fc({ type: "GeometryCollection", geometries: [polygon(goodSquare()), polygon(square(X + 0.01, Y))] }),
    expect: ["geometry_collection"],
  },
  {
    name: "GeometryCollection, mixed",
    input: fc({ type: "GeometryCollection", geometries: [polygon(goodSquare()), point(X + 0.01, Y)] }),
    expect: ["geometry_collection"],
  },
  {
    name: "GeometryCollection holding a Feature",
    input: fc({ type: "GeometryCollection", geometries: [{ type: "Feature", properties: null, geometry: polygon(goodSquare()) }, polygon(square(X + 0.01, Y))] }),
    expect: ["feature_in_geometry_collection", "geometry_collection"],
  },
  {
    name: "GeometryCollection holding a Feature with properties",
    input: fc({ type: "GeometryCollection", geometries: [{ type: "Feature", properties: { a: 1 }, geometry: polygon(goodSquare()) }, polygon(square(X + 0.01, Y))] }),
    expect: ["feature_in_geometry_collection", "geometry_collection"],
  },
  {
    name: "GeometryCollection with copies",
    input: fc({ type: "GeometryCollection", geometries: [polygon(goodSquare()), polygon(goodSquare()), { type: "GeometryCollection", geometries: [polygon(square(X + 0.01, Y))] }] }),
    expect: ["geometry_collection", "duplicate_part"],
  },
  { name: "coordinates missing", input: fc({ type: "Polygon" }), expect: ["coordinates_missing"] },
  { name: "empty polygon", input: fc({ type: "Polygon", coordinates: [] }), expect: ["empty_geometry"] },
  { name: "empty MultiPoint", input: fc({ type: "MultiPoint", coordinates: [] }), expect: ["empty_geometry"] },
  { name: "polygon without ring brackets", input: fc({ type: "Polygon", coordinates: goodSquare() }), expect: ["wrong_nesting"] },
  { name: "point in double brackets", input: collection(feature({ type: "Point", coordinates: [[X, Y]] }, { ProductionPlace: "P", Area: 1 })), expect: ["wrong_nesting"] },
  { name: "MultiPoint of one bare position", input: collection(feature({ type: "MultiPoint", coordinates: [X, Y] }, { ProductionPlace: "P", Area: 1 })), expect: ["wrong_nesting", "single_part_multi"] },
  { name: "MultiPolygon one level short, one ring", input: fc({ type: "MultiPolygon", coordinates: [goodSquare()] }), expect: ["wrong_nesting"] },
  { name: "MultiPolygon one level short, two rings", input: fc({ type: "MultiPolygon", coordinates: [goodSquare(), square(X + 0.01, Y)] }), expect: ["wrong_nesting"] },
  { name: "MultiPolygon of one polygon", input: fc(multiPolygon([goodSquare()])), expect: ["single_part_multi"] },
  {
    name: "MultiPoint over maxParts",
    input: collection(feature({ type: "MultiPoint", coordinates: [[X, Y], [p6(X + 0.01), Y], [p6(X + 0.02), Y]] }, { ProductionPlace: "P", Area: 3 })),
    options: { maxParts: 2 },
    expect: ["too_many_parts"],
  },
  { name: "MultiPolygon with a copy", input: fc(multiPolygon([goodSquare()], [square(X + 0.01, Y)], [[...goodSquare()].reverse()])), expect: ["duplicate_part"] },
  {
    name: "MultiPolygon with the same boundary drawn with an extra point",
    input: fc(multiPolygon([goodSquare()], [ring([X, Y], [p6(X + 0.0005), Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)])])),
    expect: ["duplicate_part"],
  },
  {
    name: "MultiPoint with a repeated point",
    input: collection(feature({ type: "MultiPoint", coordinates: [[X, Y], [p6(X + 0.01), Y], [X, Y]] }, { ProductionPlace: "P", Area: 2 })),
    expect: ["duplicate_point"],
  },

  // Positions
  { name: "position of one number", input: fc(polygon([[X, Y], [p6(X + 0.001)], [p6(X + 0.001), p6(Y + 0.001)], [X, Y]])), expect: ["position_invalid"] },
  {
    name: "coordinates as text",
    input: fc(polygon(goodSquare().map(([x, y]) => [String(x), String(y)]))),
    expect: ["coordinate_not_number"],
  },
  { name: "infinite coordinate", input: fc(polygon(ring([X, Y], [Infinity, Y], [p6(X + 0.001), p6(Y + 0.001)]))), expect: ["coordinate_not_finite"] },
  { name: "longitude out of range", input: fc(polygon(ring([X, Y], [200, Y], [p6(X + 0.001), p6(Y + 0.001)]))), expect: ["coordinate_out_of_range"] },
  { name: "latitude and longitude swapped", input: fc(polygon(goodSquare().map(([x, y]) => [y, x]))), expect: ["coordinate_out_of_range"] },
  {
    name: "latitude and longitude swapped, swapCoordinates",
    input: fc(polygon(goodSquare().map(([x, y]) => [y, x]))),
    options: { swapCoordinates: true },
    expect: ["coordinate_out_of_range"],
  },
  { name: "UTM metres", input: fc(polygon(ring([500000.5, 9800000.25], [500100.5, 9800000.25], [500100.5, 9800100.25], [500000.5, 9800100.25]))), expect: ["projected_coordinates"] },
  { name: "altitude in positions", input: fc(polygon(goodSquare().map(([x, y]) => [x, y, 12.5]))), expect: ["extra_coordinate_values"] },
  { name: "4-decimal coordinates", input: fc(polygon(square(101.1234, 0.5123))), expect: ["coordinate_precision_low"] },
  {
    name: "9-decimal coordinates",
    input: fc(polygon(ring([101.123456789, 0.512345678], [101.124456789, 0.512345678], [101.124456789, 0.513345678], [101.123456789, 0.513345678]))),
    expect: ["coordinate_precision_high"],
  },

  // Boundaries
  { name: "open boundary", input: fc(polygon(goodSquare().slice(0, 4))), expect: ["ring_not_closed"] },
  { name: "nearly closed boundary", input: fc(polygon([...goodSquare().slice(0, 4), [X + 0.0000004, Y + 0.0000002]])), options: { truncateCoordinates: false }, expect: ["ring_not_closed"] },
  { name: "unclosed triangle of 3 points", input: fc(polygon([[X, Y], [p6(X + 0.001), Y], [X, p6(Y + 0.001)]])), expect: ["ring_too_few_positions", "ring_not_closed"] },
  { name: "boundary of 2 distinct points", input: fc(polygon(ring([X, Y], [p6(X + 0.001), Y]))), expect: ["ring_too_few_positions"] },
  { name: "boundary over maxRingPositions", input: fc(polygon(ring([X, Y], [p6(X + 0.0005), Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)]))), options: { maxRingPositions: 4 }, expect: ["ring_too_many_positions"] },
  { name: "repeated point", input: fc(polygon(ring([X, Y], [p6(X + 0.001), Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)]))), expect: ["duplicate_position"] },
  { name: "spike", input: fc(polygon(ring([X, Y], [p6(X + 0.001), Y], [p6(X + 0.002), Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)]))), expect: ["spike"] },
  { name: "bow-tie", input: fc(polygon(bowTie())), expect: ["self_intersection"] },
  { name: "bow-tie, splitSelfIntersections", input: fc(polygon(bowTie())), options: { splitSelfIntersections: true }, expect: ["self_intersection"] },
  { name: "figure 8 touching itself", input: fc(polygon(pinch())), expect: ["self_intersection"] },
  { name: "figure 8, splitSelfIntersections", input: fc(polygon(pinch())), options: { splitSelfIntersections: true }, expect: ["self_intersection"] },
  {
    name: "boundary running back along itself",
    input: fc(polygon(ring([X, Y], [p6(X + 0.003), Y], [p6(X + 0.003), p6(Y + 0.001)], [p6(X + 0.002), p6(Y + 0.001)], [p6(X + 0.002), Y], [p6(X + 0.001), Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)]))),
    options: { splitSelfIntersections: true },
    expect: ["self_intersection"],
  },
  { name: "points on one line", input: fc(polygon(ring([X, Y], [p6(X + 0.001), Y], [p6(X + 0.002), Y]))), expect: ["zero_area"] },
  { name: "tiny triangle", input: fc(polygon(ring([X, Y], [p6(X + 0.000005), Y], [X, p6(Y + 0.000005)]))), expect: ["zero_area"] },
  { name: "clockwise boundary", input: fc(polygon(square(X, Y, 0.001, true))), expect: ["ring_orientation"] },
  { name: "polygon with a hole", input: fc(polygon(square(X, Y, 0.002), square(X + 0.0005, Y + 0.0005, 0.0005, true))), expect: ["polygon_has_holes"] },
  { name: "polygon with a hole, fillHoles", input: fc(polygon(square(X, Y, 0.002), square(X + 0.0005, Y + 0.0005, 0.0005, true))), options: { fillHoles: true }, expect: ["polygon_has_holes"] },
  { name: "polygon with an empty hole", input: fc(polygon(square(X, Y, 0.002), ring([p6(X + 0.0005), p6(Y + 0.0005)], [p6(X + 0.0006), p6(Y + 0.0005)], [p6(X + 0.0007), p6(Y + 0.0005)]))), expect: ["polygon_has_holes"] },
  { name: "boundary across the antimeridian", input: fc(polygon(ring([179.999, -16.5], [-179.999, -16.5], [-179.999, -16.499], [179.999, -16.499]))), expect: ["crosses_antimeridian"] },
  { name: "MultiPolygon parts overlap", input: fc(multiPolygon([goodSquare()], [square(X + 0.0005, Y + 0.0005)])), expect: ["parts_overlap"] },
  { name: "MultiPolygon part inside another", input: fc(multiPolygon([square(X, Y, 0.003)], [square(X + 0.001, Y + 0.001)])), expect: ["parts_overlap"] },
  { name: "MultiPolygon parts share a side", input: fc(multiPolygon([goodSquare()], [square(X + 0.001, Y)])), expect: ["parts_share_edge"] },
  {
    name: "points equal once cut to 6 decimals",
    input: fc(polygon(ring([X, Y], [101.1244561, Y], [101.1244569, Y], [p6(X + 0.001), p6(Y + 0.001)], [X, p6(Y + 0.001)]))),
    expect: ["duplicate_after_truncation"],
  },
  { name: "invalid once cut to 6 decimals", input: fc(polygon(notchedOnGrid())), expect: ["invalid_after_truncation"] },
  { name: "invalid once cut, splitSelfIntersections", input: fc(polygon(notchedOnGrid())), options: { splitSelfIntersections: true }, expect: ["invalid_after_truncation"] },
  { name: "very large plot", input: fc(polygon(square(101.5, 0.5, 1))), expect: ["area_very_large"] },
  { name: "very small plot", input: fc(polygon(square(X, Y, 0.00003))), expect: ["area_very_small"] },

  // EUIS properties
  { name: "property names in other case", input: collection(feature(polygon(goodSquare()), { productionplace: "Farm", PRODUCERCOUNTRY: "ID", producer_name: "Budi" })), expect: ["property_name_case"] },
  { name: "Area and area differ", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", Area: 1.23, area: 5 })), expect: ["property_name_conflict"] },
  { name: "property named geometry", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", geometry: "x" })), expect: ["reserved_property_name"] },
  { name: "names as numbers", input: collection(feature(polygon(goodSquare()), { ProductionPlace: 12, ProducerName: 7 })), expect: ["property_not_string"] },
  { name: "names with spaces", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "  Farm 1\t", ProducerName: "Budi\u0007" })), expect: ["property_whitespace"] },
  { name: "Type II without ProducerCountry", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", ProducerName: "Budi" })), options: { euisFileType: "II" }, expect: ["producer_country_missing"] },
  { name: "ProducerCountry in lower case", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", ProducerCountry: "id" })), expect: ["producer_country_invalid"] },
  { name: "ProducerCountry alpha-3", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", ProducerCountry: "IDN" })), expect: ["producer_country_invalid"] },
  { name: "ProducerCountry a number", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", ProducerCountry: 62 })), expect: ["producer_country_invalid"] },
  { name: "Type II without ProducerName", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", ProducerCountry: "ID" })), options: { euisFileType: "II" }, expect: ["producer_name_missing"] },
  { name: "no ProductionPlace", input: collection(feature(polygon(goodSquare()), {})), expect: ["production_place_missing"] },
  { name: "Area as text", input: collection(feature(point(X, Y), { ProductionPlace: "Farm", Area: "3" })), expect: ["area_not_number"] },
  { name: "Area as text with a comma", input: collection(feature(point(X, Y), { ProductionPlace: "Farm", Area: "2,5" })), expect: ["area_not_number"] },
  { name: "Area as unreadable text", input: collection(feature(point(X, Y), { ProductionPlace: "Farm", Area: "about 3 ha" })), expect: ["area_not_number"] },
  { name: "Area zero", input: collection(feature(point(X, Y), { ProductionPlace: "Farm", Area: 0 })), expect: ["area_invalid"] },
  { name: "point without Area", input: collection(feature(point(X, Y), { ProductionPlace: "Farm" })), expect: ["point_area_missing"] },
  { name: "point of 10 ha", input: collection(feature(point(X, Y), { ProductionPlace: "Farm", Area: 10 })), expect: ["point_area_too_large"] },
  { name: "point under 1 m²", input: collection(feature(point(X, Y), { ProductionPlace: "Farm", Area: 0.00005 })), expect: ["point_area_too_small"] },
  { name: "Area in square metres", input: collection(feature(polygon(goodSquare()), { ProductionPlace: "Farm", Area: 12300 })), expect: ["area_mismatch"] },
];

/** Option sets the repair properties are checked with. */
export const OPTION_SETS: GeoJsonOptions[] = [
  {},
  { truncateCoordinates: false },
  { swapCoordinates: true, closedLinesToPolygons: true, splitSelfIntersections: true, fillHoles: true },
  { euisFileType: "II", checkTruncation: false },
];
