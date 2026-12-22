import { featureCollectionFromGeoJson, type FeatureCollection } from "./geo";
import { ISSUE_CATALOG, fix, type GeoJsonOptions } from "./geojson";

/**
 * The check of a GeoJSON file uploaded in the workspace, with lib/geojson
 * (docs/geojson-validation.md): what is wrong with it, what Locanix repaired,
 * and the plots to analyze, taken from the repaired file.
 *
 * The workspace analyzes the outer boundary of each polygon, so here holes are
 * filled and closed lines become polygons; both are listed as repairs. Points
 * are left out.
 */

export type UploadNote = {
  tone: "error" | "repaired" | "warning";
  /** "Feature 3: …", "Features 1, 2 and 5: …", or the message alone for the whole file. */
  text: string;
};

export type UploadCheck = {
  /** The repaired plots to analyze; null when the file has none (see `error`). */
  fc: FeatureCollection | null;
  /** Why the file can't be analyzed, when fc is null. */
  error: string | null;
  /** Plots to analyze (each polygon of a MultiPolygon is one). */
  plots: number;
  errors: number;
  repairs: number;
  warnings: number;
  /** Problems first, then repairs, then warnings; the same message for several features once. */
  notes: UploadNote[];
};

// Coordinates are kept as uploaded: plots already paid for are recognised by
// their exact boundary (lib/server/billingGeometry.ts), so cutting them to 6
// decimals would make them new plots. Problems EUIS's own cut would cause are
// still reported.
const OPTIONS: GeoJsonOptions = { fillHoles: true, closedLinesToPolygons: true, truncateCoordinates: false };

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;

function featureList(indexes: number[]): string {
  const shown = indexes.slice(0, 5).map((i) => count(i + 1));
  if (indexes.length === 1) return `Feature ${shown[0]}`;
  if (indexes.length <= 5) return `Features ${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return `Features ${shown.join(", ")} and ${count(indexes.length - 5)} more`;
}

/** Notes of one tone, one per message, with the features it applies to. */
function grouped(tone: UploadNote["tone"], items: { featureIndex: number | null; message: string }[]): UploadNote[] {
  const byMessage = new Map<string, number[]>();
  for (const item of items) {
    const list = byMessage.get(item.message) ?? [];
    if (item.featureIndex !== null && !list.includes(item.featureIndex)) list.push(item.featureIndex);
    byMessage.set(item.message, list);
  }
  return [...byMessage].map(([message, indexes]) => ({ tone, text: indexes.length ? `${featureList(indexes)}: ${message}` : message }));
}

export function checkUpload(text: string, baseName: string): UploadCheck {
  const { output, fixes, report } = fix(text, OPTIONS);
  // Points are left out here, so what is said about them doesn't matter.
  const pointFeatures = new Set(report.features.filter((f) => f.geometryType === "Point" || f.geometryType === "MultiPoint").map((f) => f.index));
  const used = (i: { featureIndex: number | null }) => i.featureIndex === null || !pointFeatures.has(i.featureIndex);
  const issues = report.issues.filter((i) => i.severity !== "info" && used(i));
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  // The normal tidying (6 decimals, ring direction, altitude…) is not listed.
  const repairs = fixes.filter((f) => ISSUE_CATALOG[f.code].severity !== "info" && used(f));
  const points = pointFeatures.size;

  const notes = [
    ...grouped("error", errors),
    ...(points ? [{ tone: "warning" as const, text: `${plural(points, "point")} left out: the workspace analyzes polygons.` }] : []),
    ...grouped("repaired", repairs),
    ...grouped("warning", warnings),
  ];

  let fc: FeatureCollection | null = null;
  try {
    fc = featureCollectionFromGeoJson(output, baseName);
  } catch {
    fc = null;
  }
  let error: string | null = null;
  if (!fc) {
    const fileError = report.collectionIssues.find((i) => i.severity === "error");
    error =
      fileError?.message ??
      (points
        ? "This file has only points. The workspace analyzes polygons: upload the plot boundaries, or draw them on the map."
        : "This file has no polygon that can be analyzed.");
  }
  return { fc, error, plots: fc?.features.length ?? 0, errors: errors.length, repairs: repairs.length, warnings: warnings.length, notes };
}
