# GeoJSON validation and repair

`lib/geojson` checks the GeoJSON files people upload (plots of land for EUDR
due diligence) and repairs the problems that can be repaired without changing
what the file means. It is one module for both places that read plots:

- the workspace upload, in the browser ([`lib/uploadCheck.ts`](../lib/uploadCheck.ts)). It
  repairs with `fillHoles` and `closedLinesToPolygons` too, because the workspace analyzes the
  outer boundary of each polygon anyway; both repairs are listed to the user;
- the Enterprise datasets, on the server, where files can hold a million features
  ([`lib/server/enterprise/parse.ts`](../lib/server/enterprise/parse.ts)). It uses the default
  options: only repairs that can't change what a plot means.

Both list repairs and warnings to the user, but not the normal tidying (issues of severity
"info", such as the direction of a boundary). Both pass `truncateCoordinates: false`: Locanix
recognises a plot already paid for by its exact boundary, so coordinates are kept as uploaded.
EUIS cuts them to 6 decimals when it stores them, and the problems that cut would cause are
still reported (`checkTruncation` stays on).

It is plain TypeScript with no dependencies and no Node-only APIs.

Every check comes from a public source: the GeoJSON standard (RFC 7946), the
European Commission's EUDR Information System (EUIS) documentation, or one of
Locanix's own limits or plausibility checks, which are marked as such.

## Using it

```ts
import { validate, fix } from "@/lib/geojson";

// Check a file: text or a parsed object.
const report = validate(text, { byteSize: file.size });
report.valid;          // no errors
report.issues;         // every problem, the file's first, then feature by feature
report.features[3];    // { index, valid, issues, geometryType, areaHa }

// Repair what can be repaired safely, and check the result.
const { output, fixes, remaining } = fix(text);
// output:    the repaired GeoJSON (the input itself is never modified)
// fixes:     what was changed, in plain English
// remaining: the issues left in the output
```

Each issue has a stable `code` (see the tables below), a `severity`, a plain
English `message`, the `featureIndex` it belongs to (counting from 0, or `null`
for the file as a whole), `fixable`, and often a `location` (part, ring,
position, coordinate and JSON path), a `count` and a `suggestion`.

Large files can be handled one feature at a time, without holding them in
memory:

```ts
import { CollectionValidator, fixFeature } from "@/lib/geojson";

const checker = new CollectionValidator({ euisFileType: "II" });
for (const [i, feature] of streamOfFeatures) {
  const report = checker.feature(feature, i);           // one feature's issues
  const { feature: repaired, fixes } = fixFeature(feature, i);
}
const fileIssues = checker.finish();                    // empty file, too many producers, ...
```

`validateFeature(feature)` checks one feature on its own, and
`checkRing(ring)` answers the three questions `lib/geo.ts` asks about a drawn
boundary (duplicate points, zero area, self-intersection) with the same checks.

`ISSUE_CATALOG` holds the severity, repair and source of every code, for user
interfaces that want to group or explain issues.

## Sources

- **RFC 7946**, "The GeoJSON Format", IETF, August 2016:
  <https://datatracker.ietf.org/doc/html/rfc7946>. Cited by section (§).
- **EUIS GeoJSON File Description** (updated 17 August 2026), in the *EUDR
  Information System – Operator API Reference* published by the European
  Commission. Cited by section: Introduction, Definitions, File Variants,
  Important notes, Examples, and the numbered list "Common GeoJSON file errors"
  (#1 to #16).
- **EUIS API and UI Validation Rules**, in the same reference. Cited by rule
  name, for example "Geolocation area for point".
- **EUIS FAQ**, in the same reference: "What is geolocation in EUDR context?"
  and "What is a plot of land?".
- **Locanix**: a limit of Locanix's own analysis pipeline, or a plausibility
  check that catches a likely mistake without a published rule behind it.

The two examples in the EUIS GeoJSON File Description (Type I, "FAZENDA
TABOAO", and Type II, "Cocoa Farm 01" to "04") are part of the unit tests: they
pass without errors, and the areas computed here agree with their `Area`
properties to within 0.3%.

## Severities

| Severity | Meaning |
| --- | --- |
| error | EUIS would reject the file, or the plot can't be analysed. `valid` is false. |
| warning | Accepted, but probably a mistake worth a look. |
| info | A harmless departure from the standard form. `fix()` normalises it; a user interface may hide it. |

## What fix() does, and what "fixable" means

`fix()` makes only repairs that keep the meaning of the data, and lists every
change it makes. Anything that needs a person's judgement is left alone and
reported. In particular:

- **A plot never moves by more than EUIS itself moves it.** EUIS cuts
  coordinates to 6 decimals when it stores them; that cut (less than 11 cm) is
  the only change `fix()` makes to a position. The exceptions need an option:
  swapping longitude and latitude (`swapCoordinates`) and the crossing points
  added when a boundary is split (`splitSelfIntersections`).
- **Each feature is repaired on its own, and checked again.** The repair is
  run again on its own result until nothing changes, because one repair can
  make room for another (for example, once `fillHoles` has removed a hole
  written in the other coordinate order, a swap of longitude and latitude
  becomes possible). The result is kept only if the feature has no more errors
  than before. If it has more (a split polygon that turns out to overlap
  another polygon of the plot, for example), `fix()` tries again without
  splitting, then without any of the options that reshape plots, and finally
  leaves the feature as it was.
- **The input is never modified.** Objects that need no change are reused, so
  a file without problems comes back as the very same object.
- **A second `fix()` changes nothing.**

An issue is marked `fixable` when `fix()` with the same options leaves no
issue of that code in that feature (or in the file, for a file issue).
`validate()` finds this out by running the repair, so the flag holds whatever
else is wrong with the feature. Pass the same options to `validate()` and
`fix()`. A code marked "no" in the tables is never marked fixable, even when
another repair happens to make it go away (`fix()` still lists what it did).

The "fix()" column of the tables says how `fix()` deals with each code:

- **yes**: repaired (with the option in brackets on; `truncateCoordinates` is
  on by default).
- **sometimes**: repaired when the data allows it, as explained below the
  table; the option in brackets, if any, makes it possible in more cases.
- **option**: repaired only with the option in brackets, and only when the
  data allows it.
- **no**: never; the person who made the file has to decide.

## Options

Options are the same for `validate()` and `fix()`.

| Option | Default | Effect |
| --- | --- | --- |
| `euisFileType` | `"I"` | `"II"`: the EUIS Type II file (commodity-level import), where every feature needs `ProducerCountry` and producers are counted. |
| `commodity` | none | `"cattle"`: a point may stand for more than 4 ha. |
| `byteSize` | none | Size of the file in bytes, to check the EUIS limit. `fix()` measures the repaired file again, written as compact JSON. |
| `maxBytes` | 25,000,000 | The EUIS limit on geolocation data per statement (25 MB, read as 25,000,000 bytes). |
| `maxFeatures` | no limit | Most features in one file. |
| `maxRingPositions` | 5,000 | Most points in one boundary (Locanix analysis limit). |
| `maxParts` | 500 | Most polygons or points in one Multi geometry (Locanix analysis limit). |
| `largeAreaHa` | 10,000 | Plots larger than this get a warning. |
| `smallAreaHa` | 0.01 | Polygons smaller than this (but at least 0.0001 ha) get a warning. |
| `checkTruncation` | true | Check each boundary again as EUIS stores it, cut to 6 decimals. |
| `checkDuplicates` | true | Look for features with the same geometry. |
| `maxIssuesPerFeature` | 50 | Most issues kept per feature, errors first; the rest are dropped and not counted. |
| `truncateCoordinates` | same as `checkTruncation` | `fix()` cuts coordinates to 6 decimals, as EUIS does. Tied to the check by default, so a cut that would break a plot has always been reported first. |
| `swapCoordinates` | false | `fix()` swaps longitude and latitude in a feature where they were written the wrong way round (see `coordinate_out_of_range`). |
| `closedLinesToPolygons` | false | `fix()` turns a LineString or MultiLineString whose lines end where they start into a Polygon or MultiPolygon. `validate()` then also checks the polygon the line becomes. |
| `splitSelfIntersections` | false | `fix()` splits a boundary that crosses or touches itself into separate polygons at the crossing points. Off by default: two corners entered in the wrong order also make a boundary cross itself, and then splitting gives the wrong plot. |
| `fillHoles` | false | `fix()` removes the holes of polygons, so the plot then also covers the land inside them. |

## The checks

### The file as a whole

| Code | Severity | fix() | Source |
| --- | --- | --- | --- |
| `invalid_json` | error | no | RFC 7946 §2; EUIS GeoJSON File Description, Common GeoJSON file errors #8 |
| `not_an_object` | error | no | RFC 7946 §2, §3 |
| `unknown_type` | error | no | RFC 7946 §3, §7 |
| `not_feature_collection` | warning | yes | EUIS GeoJSON File Description, Definitions and Examples; RFC 7946 §3.3 |
| `features_missing` | error | no | RFC 7946 §3.3 |
| `empty_collection` | error | no | EUIS GeoJSON File Description, Definitions (FeatureCollection: one or more features) |
| `too_many_features` | error | no | Locanix (maxFeatures option) |
| `file_too_large` | error | no | EUIS API and UI Validation Rules, Geolocation data size; EUIS GeoJSON File Description, Common GeoJSON file errors #16 |
| `crs_member` | info | yes | RFC 7946 §4 and Appendix B.1 |
| `crs_not_wgs84` | error | no | RFC 7946 §4; EUIS GeoJSON File Description, Introduction (WGS 84 only) |
| `too_many_producers` | error | no | EUIS API and UI Validation Rules, Geolocation Producers information |

- `invalid_json`: the text is empty or not JSON (a missing bracket, comma or
  quote). A byte order mark at the start is accepted.
- `not_an_object`, `unknown_type`: the file is not a GeoJSON object, or its
  `type` is not a GeoJSON type.
- `not_feature_collection`: the file is a single Feature or a bare geometry.
  EUIS documents and shows FeatureCollections. `fix()` wraps it in one.
- `features_missing`, `empty_collection`: no `features` list, or an empty one.
- `too_many_features`: more features than `maxFeatures`.
- `file_too_large`: more than 25,000,000 bytes (with `byteSize`). EUIS limits
  the geolocation data of one statement to 25 MB and suggests fewer points on
  straight sides and points instead of polygons for plots under 4 ha.
- `crs_member`: the file has a `crs` member that names WGS 84 (for example
  `urn:ogc:def:crs:OGC:1.3:CRS84` or `EPSG:4326`). RFC 7946 removed `crs`;
  coordinates are always WGS 84. `fix()` removes it.
- `crs_not_wgs84`: the `crs` names another system. EUIS accepts only WGS 84
  longitude/latitude, so the file must be converted first.
- `too_many_producers`: in a Type II file, more than 1,000 different
  `ProducerName` and `ProducerCountry` pairs (EUIS: at most 1,000 producers per
  commodity).

### One entry of "features"

| Code | Severity | fix() | Source |
| --- | --- | --- | --- |
| `feature_not_object` | error | no | RFC 7946 §3.3 |
| `not_a_feature` | error | sometimes | RFC 7946 §3.2, §3.3 |
| `nested_feature_collection` | error | no | RFC 7946 §3.3 |
| `wrong_type_case` | error | yes | RFC 7946 §1.4 (case-sensitive types); EUIS GeoJSON File Description, Definitions |
| `properties_missing` | info | yes | RFC 7946 §3.2 |
| `properties_not_object` | error | no | RFC 7946 §3.2 |
| `geometry_missing` | error | no | RFC 7946 §3.2 |
| `geometry_null` | error | no | EUIS API and UI Validation Rules, Mandatory geolocation |
| `geometry_not_object` | error | no | RFC 7946 §3.2 |
| `feature_as_geometry` | error | sometimes | RFC 7946 §3.2 |
| `duplicate_geometry` | warning | no | Locanix (plausibility) |
| `bbox_invalid` | warning | yes | RFC 7946 §5 |

- `feature_not_object`: the entry is a number, text, list or null.
- `not_a_feature`: the entry is not a Feature. `fix()` wraps a bare geometry in
  a Feature, and adds `"type": "Feature"` to an entry that has a geometry but
  no type; anything else is left alone.
- `nested_feature_collection`: the entry is itself a FeatureCollection.
- `wrong_type_case`: a type written in the wrong case (`"feature"`,
  `"polygon"`). GeoJSON types are case-sensitive. `fix()` corrects it, for the
  file, features and geometries.
- `properties_missing`: no `properties` member (GeoJSON requires one; it may be
  empty). `fix()` adds an empty one.
- `properties_not_object`: `properties` is not an object or null.
- `geometry_missing`, `geometry_null`, `geometry_not_object`: no geometry.
  EUIS needs geolocation for every production place.
- `feature_as_geometry`: a whole Feature written where the geometry belongs.
  `fix()` replaces it with the geometry inside it when that Feature has no
  properties of its own (otherwise data would be lost).
- `duplicate_geometry`: the feature has exactly the same geometry as an
  earlier feature (compared at 6 decimals, whatever point a boundary starts at
  and whichever way it runs). Often a copy-paste mistake; it may also be two
  producers on one plot, so it is a warning and nothing is removed.
- `bbox_invalid`: a `bbox` that is not 4 (or 6) numbers, or that doesn't
  contain all the coordinates of its geometry. `fix()` recomputes it from the
  repaired coordinates, or removes a malformed one at the top of the file.

### Geometry types and structure

| Code | Severity | fix() | Source |
| --- | --- | --- | --- |
| `unsupported_geometry_type` | error | option (closedLinesToPolygons) | EUIS GeoJSON File Description, Definitions; EUIS GeoJSON File Description, Common GeoJSON file errors #5 |
| `unknown_geometry_type` | error | no | RFC 7946 §1.4, §3.1; EUIS GeoJSON File Description, Common GeoJSON file errors #5 |
| `geometry_collection` | warning | sometimes | RFC 7946 §3.1.8 |
| `feature_in_geometry_collection` | error | sometimes | RFC 7946 §3.1.8 |
| `coordinates_missing` | error | no | RFC 7946 §3.1; EUIS GeoJSON File Description, Definitions |
| `empty_geometry` | error | no | RFC 7946 §3.1; EUIS API and UI Validation Rules, Mandatory geolocation |
| `wrong_nesting` | error | sometimes | RFC 7946 §3.1.2–§3.1.7 |
| `single_part_multi` | info | yes | EUIS GeoJSON File Description, Definitions (MultiPoint and MultiPolygon: two or more) |
| `too_many_parts` | error | no | Locanix (maxParts option) |
| `duplicate_part` | error | sometimes | EUIS API and UI Validation Rules, Geolocation invalid geometry; EUIS GeoJSON File Description, Common GeoJSON file errors #2 |
| `duplicate_point` | warning | yes | Locanix (plausibility) |

- `unsupported_geometry_type`: a LineString or MultiLineString. EUIS accepts
  only Point, MultiPoint, Polygon and MultiPolygon. When every line ends where
  it starts (at least 4 points), it is probably a boundary saved as a line:
  with `closedLinesToPolygons`, `validate()` checks it as the polygon it would
  become and `fix()` turns it into one.
- `unknown_geometry_type`: a type that is not a GeoJSON geometry type, or none.
- `geometry_collection`: RFC 7946 asks producers to avoid GeometryCollections,
  and EUIS describes them only briefly. When every member is a polygon (or
  every member a point), `fix()` turns the collection into one MultiPolygon (or
  MultiPoint); a mix of points and polygons is left alone.
- `feature_in_geometry_collection`: a Feature inside a GeometryCollection.
  `fix()` replaces it with its geometry when it has no properties.
- `coordinates_missing`, `empty_geometry`: no `coordinates` (or `geometries`),
  or an empty list.
- `wrong_nesting`: the coordinates have one pair of brackets too many or too
  few. `fix()` corrects the cases with one meaning: a point written
  `[[lon, lat]]`, a MultiPoint written as one position, a Polygon whose points
  are not in a list of boundaries, a MultiPolygon written as one polygon. A
  MultiPolygon one level too shallow with several boundaries is left alone: it
  could be several polygons or one polygon with holes. A point written
  `[[lon, lat]]` is only a warning, because the EUIS GeoJSON File Description
  writes its own Feature example that way.
- `single_part_multi`: a MultiPoint or MultiPolygon with a single member. EUIS
  describes them as two or more. `fix()` makes it a Point or Polygon.
- `too_many_parts`: more members than `maxParts`.
- `duplicate_part`: a polygon of a MultiPolygon (or of a GeometryCollection)
  is a copy of another one: the same boundary at 6 decimals, from any starting
  point and in either direction, or the same land drawn with other points.
  `fix()` removes the copy, in a MultiPolygon and in a GeometryCollection it
  can flatten into one.
- `duplicate_point`: a point of a MultiPoint repeats another. `fix()` removes
  it. A MultiPoint's `Area` is shared by its distinct points, so removing a
  copy doesn't change what each point stands for.

### Positions

| Code | Severity | fix() | Source |
| --- | --- | --- | --- |
| `position_invalid` | error | no | RFC 7946 §3.1.1; EUIS GeoJSON File Description, Definitions |
| `coordinate_not_number` | error | yes | RFC 7946 §3.1.1; EUIS GeoJSON File Description, Common GeoJSON file errors #14 |
| `coordinate_not_finite` | error | no | RFC 7946 §3.1.1 |
| `coordinate_out_of_range` | error | option (swapCoordinates) | EUIS API and UI Validation Rules, Geolocation invalid coordinates; EUIS GeoJSON File Description, Common GeoJSON file errors #11 |
| `projected_coordinates` | error | no | RFC 7946 §4; EUIS GeoJSON File Description, Introduction (convert to WGS 84) |
| `extra_coordinate_values` | info | yes | RFC 7946 §3.1.1; EUIS GeoJSON File Description, Definitions |
| `coordinate_precision_low` | warning | no | EUIS FAQ, What is geolocation in EUDR context? (at least 6 decimal digits) |
| `coordinate_precision_high` | info | yes (truncateCoordinates) | EUIS GeoJSON File Description, Important notes; EUIS API and UI Validation Rules, Geolocation invalid coordinates; RFC 7946 §11.2 |

- `position_invalid`: a position that is not a list of at least two numbers.
- `coordinate_not_number`: numbers written as text, such as `["101.5", "0.5"]`.
  `fix()` writes them as numbers. (Text that isn't a number is
  `position_invalid`.)
- `coordinate_not_finite`: a coordinate that is not a finite number.
- `coordinate_out_of_range`: longitude outside −180..180 or latitude outside
  −90..90. With `swapCoordinates`, `fix()` swaps longitude and latitude in the
  whole feature, never in single points, and only when some points are out of
  range and every point of the feature is in range once swapped (holes that
  `fix()` removes don't count). Otherwise the points are left alone.
- `projected_coordinates`: every point of the feature is out of range, with
  values beyond ±1,000: the file is in metres, in a projected system such as
  UTM or Web Mercator. It has to be converted to WGS 84 longitude/latitude
  (EPSG:4326).
- `extra_coordinate_values`: positions with more than two values, such as an
  altitude. EUIS uses only longitude and latitude. `fix()` drops the rest.
- `coordinate_precision_low`: every coordinate of the feature has at most 5
  decimals (about 1 m or coarser). The EUIS FAQ asks for at least 6 decimal
  digits. JSON can't tell 101.50000 from 101.5, so this is a warning to check
  that the points weren't rounded, not an error.
- `coordinate_precision_high`: coordinates with more than 6 decimals. EUIS
  cuts them to 6 decimals when it stores them (about 11 cm). `fix()` does the
  same cut, so what Locanix analyses is what EUIS stores.

### Boundaries and polygons

| Code | Severity | fix() | Source |
| --- | --- | --- | --- |
| `ring_not_closed` | error | yes | RFC 7946 §3.1.6; EUIS GeoJSON File Description, Common GeoJSON file errors #4 |
| `ring_too_few_positions` | error | sometimes | RFC 7946 §3.1.6; EUIS GeoJSON File Description, Definitions (Polygon: at least four pairs) |
| `ring_too_many_positions` | error | no | Locanix (maxRingPositions option) |
| `duplicate_position` | error | yes | EUIS GeoJSON File Description, Common GeoJSON file errors #7 |
| `spike` | error | sometimes | EUIS GeoJSON File Description, Common GeoJSON file errors #2; EUIS API and UI Validation Rules, Geolocation invalid geometry |
| `self_intersection` | error | sometimes (splitSelfIntersections) | EUIS GeoJSON File Description, Definitions; EUIS GeoJSON File Description, Common GeoJSON file errors #1, #2 |
| `zero_area` | error | no | EUIS GeoJSON File Description, Common GeoJSON file errors #6; EUIS API and UI Validation Rules, Geolocation area for point (0.0001 ha minimum) |
| `ring_orientation` | info | yes | RFC 7946 §3.1.6 (right-hand rule) |
| `polygon_has_holes` | error | sometimes (fillHoles) | EUIS GeoJSON File Description, Definitions; EUIS GeoJSON File Description, Common GeoJSON file errors #3, #15 |
| `crosses_antimeridian` | error | no | RFC 7946 §3.1.9 |
| `parts_overlap` | error | no | EUIS API and UI Validation Rules, Geolocation invalid geometry; EUIS GeoJSON File Description, Common GeoJSON file errors #2 |
| `parts_share_edge` | warning | no | EUIS API and UI Validation Rules, Geolocation invalid geometry (OGC Simple Features validity) |
| `duplicate_after_truncation` | error | yes (truncateCoordinates) | EUIS GeoJSON File Description, Common GeoJSON file errors #7; EUIS GeoJSON File Description, Important notes |
| `invalid_after_truncation` | error | sometimes | EUIS GeoJSON File Description, Important notes; EUIS GeoJSON File Description, Common GeoJSON file errors #7 |
| `area_very_large` | warning | no | EUIS FAQ, What is a plot of land?; Locanix (largeAreaHa option) |
| `area_very_small` | warning | no | Locanix (smallAreaHa option) |

- `ring_not_closed`: the last point of a boundary differs from the first.
  `fix()` repeats the first point at the end. When the two are equal once cut
  to 6 decimals (less than 11 cm apart), the last point is made identical to
  the first instead.
- `ring_too_few_positions`: fewer than 4 points (3 corners and the closing
  point), or fewer than 3 different corners. `fix()` repairs it when the only
  thing missing is the closing point; a boundary with fewer than 3 corners
  can't be repaired.
- `ring_too_many_positions`: more points than `maxRingPositions` (Locanix
  analysis limit).
- `duplicate_position`: a point equal to the one before it. `fix()` removes it.
- `spike`: the boundary goes out and comes straight back along the same line,
  enclosing no land. `fix()` removes the spike's points when the rest of the
  boundary still has a shape; the plot covers exactly the same land.
- `self_intersection`: the boundary crosses itself (a figure 8 or bow-tie),
  touches itself at a point, or runs back along itself. EUIS does not accept
  this. `fix()` repairs it by default only when it goes away once spikes are
  removed and the coordinates cut to 6 decimals. With
  `splitSelfIntersections`, a boundary that crosses or touches itself is split
  at the crossing points into separate polygons (the shape as drawn on a
  map), when every polygon then encloses at least 0.0001 ha, none overlaps
  another, the polygon has no holes left and the split leaves no more errors
  (a piece overlapping another polygon of the plot, for example). A boundary
  running back along itself is not split.
- `zero_area`: the boundary encloses less than 1 m² (0.0001 ha, the smallest
  area EUIS accepts for a point), or all its points lie on one straight line.
- `ring_orientation`: the outer boundary runs clockwise. RFC 7946 asks for
  counter-clockwise outer boundaries but tells readers not to reject the
  other direction, and EUIS's own Type II example runs clockwise. `fix()`
  reverses the order of the points, keeping the first point first.
- `polygon_has_holes`: EUIS does not accept polygons with holes. Holes that
  enclose nothing (fewer than 3 corners or under 1 m²) are always removed.
  With `fillHoles`, every hole is removed and the plot then also covers the
  land inside them (`fix()` says how many hectares that adds). The workaround
  EUIS suggests, two half-doughnut polygons, changes the geometry in a way that
  needs a person's choice, so it is not automated.
- `crosses_antimeridian`: a side of the boundary spans more than 180° of
  longitude, so it crosses the 180° meridian. RFC 7946 asks for such shapes to
  be cut in two.
- `parts_overlap`: two polygons of the same plot overlap, or one lies inside
  another.
- `parts_share_edge`: two polygons of the same plot share part of their
  border. Some validity rules (OGC Simple Features) reject this; whether EUIS
  does is not documented, so it is a warning.
- `duplicate_after_truncation`: two points of a boundary become the same
  point once cut to 6 decimals (EUIS's own example of common error #7).
  `fix()` cuts the coordinates and removes the repeats.
- `invalid_after_truncation`: the boundary is valid as written but not once
  EUIS has cut it to 6 decimals: it then crosses or touches itself, encloses
  almost nothing or keeps fewer than 3 corners. The EUIS GeoJSON File
  Description warns about exactly this. `fix()` repairs it when its own repair
  (cut, remove repeats and spikes, split with `splitSelfIntersections`) gives a
  valid boundary.
- `area_very_large`: a plot larger than `largeAreaHa` (10,000 ha). A plot of
  land is land within a single property; this size usually means several plots
  or wrong coordinates.
- `area_very_small`: a polygon smaller than `smallAreaHa` (0.01 ha, 100 m²).

### EUIS properties

EUIS reads four properties: `ProducerName`, `ProducerCountry`,
`ProductionPlace` and `Area` (hectares of a point). Others are ignored.

| Code | Severity | fix() | Source |
| --- | --- | --- | --- |
| `property_name_case` | warning | yes | EUIS GeoJSON File Description, Definitions (other properties are ignored); EUIS GeoJSON File Description, Common GeoJSON file errors #9 |
| `property_name_conflict` | warning | no | EUIS GeoJSON File Description, Common GeoJSON file errors #9 |
| `reserved_property_name` | error | no | EUIS GeoJSON File Description, Common GeoJSON file errors #9 |
| `property_not_string` | warning | sometimes | EUIS GeoJSON File Description, Definitions |
| `property_whitespace` | info | yes | Locanix (normalisation) |
| `producer_country_missing` | error | no | EUIS GeoJSON File Description, File Variants (Type II); EUIS API and UI Validation Rules, Production country |
| `producer_country_invalid` | error | sometimes | EUIS GeoJSON File Description, Common GeoJSON file errors #12; EUIS API and UI Validation Rules, Production country |
| `producer_name_missing` | warning | no | EUIS GeoJSON File Description, File Variants (Type II: producers grouped by ProducerName and ProducerCountry) |
| `production_place_missing` | info | no | EUIS GeoJSON File Description, Important notes (ProductionPlace recommended) |
| `area_not_number` | error | sometimes | EUIS GeoJSON File Description, Common GeoJSON file errors #14 |
| `area_invalid` | error | no | EUIS API and UI Validation Rules, Geolocation area for point |
| `point_area_missing` | warning | no | EUIS GeoJSON File Description, Important notes; EUIS API and UI Validation Rules, Geolocation area for point (4 ha by default) |
| `point_area_too_large` | error | no | EUIS API and UI Validation Rules, Geolocation area for point; EUIS FAQ, What is geolocation in EUDR context? |
| `point_area_too_small` | error | no | EUIS API and UI Validation Rules, Geolocation area for point (at least 0.0001 ha) |
| `area_mismatch` | warning | no | Locanix (plausibility) |

- `property_name_case`: one of the four names written another way
  (`productionplace`, `Production Place`, `producer_country`). EUIS property
  names are case-sensitive, so EUIS ignores it. `fix()` renames it, keeping the
  order of the properties.
- `property_name_conflict`: two properties could both be meant as the same
  EUIS name, such as `ProductionPlace` and `productionplace` with different
  values. A person has to choose.
- `reserved_property_name`: a property named `geometry`, which EUIS lists as
  an invalid property name.
- `property_not_string`: `ProducerName` or `ProductionPlace` is not text.
  `fix()` writes a number as text; other values are left alone.
- `property_whitespace`: spaces around, or control characters inside, the text
  of `ProducerName`, `ProductionPlace` or `ProducerCountry`. `fix()` removes
  them.
- `producer_country_missing`: a Type II file needs `ProducerCountry` on every
  feature.
- `producer_country_invalid`: not an ISO 3166-1 two-letter country code.
  `fix()` writes a valid code given in small letters in capitals (`"id"`
  becomes `"ID"`). Other values get a suggestion (`"IDN"`: did you mean
  `"ID"`?; `"UK"`: `"GB"`) that is never applied on its own.
- `producer_name_missing`: a Type II file groups plots by producer, so each
  feature should name one.
- `production_place_missing`: EUIS recommends naming each production place.
- `area_not_number`: `Area` written as text. EUIS reads `"Area": "3"` as 0 ha.
  `fix()` writes a number when the text is one (`"3"`, `"2.5"`, `"2,5"`);
  `"2,500"` could be 2.5 or 2,500 and is left alone.
- `area_invalid`: `Area` is zero, negative or not finite.
- `point_area_missing`: a point without `Area`. EUIS then counts it as 4 ha.
- `point_area_too_large`: a point standing for more than 4 ha. EUIS accepts
  points only for plots of up to 4 ha, except cattle (`commodity: "cattle"`).
  For a MultiPoint, `Area` is shared by its distinct points.
- `point_area_too_small`: `Area` under 0.0001 ha.
- `area_mismatch`: the `Area` of a polygon differs from the measured area by
  more than 10% (and 0.01 ha). When it is about 10,000 times too large, the
  suggestion says it looks like square metres.

## How the geometry is computed

- **Exact decisions.** Whether three points turn left, right or lie on one
  line is decided exactly: a fast floating-point test, and exact arithmetic
  when that test can't be sure. Crossings, touches, overlaps, spikes and
  "inside" are built on it, so nearly straight lines are never misjudged.
- **Self-intersections without comparing every pair of sides.** The sides of
  a boundary are sorted by their westernmost point and swept from west to
  east, so only sides whose extents overlap are compared. A 5,000-point
  boundary takes milliseconds.
- **Areas on the sphere.** Areas are measured on a sphere of radius
  6,371,008.8 m, with the formula of OpenLayers' `getArea`, which the rest of
  Locanix uses. For the EUIS examples the results agree with the `Area`
  properties to within 0.3%.
- **The 6-decimal cut.** EUIS truncates coordinates to 6 decimals. The cut
  here is toward zero and exact with respect to the decimal value of the
  number, the same as cutting its decimal text.
- **Duplicates.** Boundaries are compared by a 64-bit fingerprint of their
  points at 6 decimals that ignores where the boundary starts and which way it
  runs. A million fingerprints take a few tens of megabytes.
- **Tolerances.** The geometry has only two: 1 m² (0.0001 ha) as the
  smallest area that counts, and the 6-decimal cut, within which a boundary
  counts as closed.

## Performance

Measured by `tests/unit/geojson-performance.spec.ts` on a laptop (Node 26),
running alone or with the rest of the unit tests:

- 100,000 plots (5.3 million points): `validate()` 0.8 to 1.1 s. `fix()` of
  100,000 clockwise plots, checking each feature before and after its repair
  and then the whole result: 3.4 to 3.7 s. When every plot needs a repair,
  `validate()` runs the repair too, to settle `fixable`: about 2.3 s for
  100,000 plots.
- 1,000,000 features streamed through `CollectionValidator`: 8.5 to 10.5 s.
  Between features it keeps about 45 MB: the fingerprints that find duplicate
  plots.
- 200 boundaries of 5,000 points: under 0.2 s. A 5,000-point sawtooth whose
  sides all overlap in longitude (the worst case for the sweep): about 0.15 s.

## Limitations and open questions

- **Relations after the cut.** Overlaps and shared borders between polygons
  of one plot are checked on the coordinates as written, not again after the
  6-decimal cut.
- **Holes** are reported as errors; their orientation and position are not
  checked further, because EUIS rejects them anyway.
- **`coordinate_precision_low`** is a guess: JSON drops trailing zeros, so a
  point measured as 101.50000 looks like 101.5.
- **EUIS details that the documentation doesn't settle:** whether EUIS accepts
  polygons of one plot that share a border; what `Area` means for a
  MultiPoint (here: shared by its distinct points); whether GeometryCollections
  are accepted (here: a warning); whether `[[lon, lat]]` points are accepted
  (EUIS's own example uses them; here: a warning); whether EUIS cuts the
  decimal text or the binary number (identical except in rare edge cases); and
  whether positions with altitude are accepted (here: dropped as info).
- **Producers per statement.** EUIS also limits producers to 10,000 per due
  diligence statement; a statement can combine several files, so only the
  1,000 per commodity of one file is checked here.
