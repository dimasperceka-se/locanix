import type { SplitLimits, SplitPreview, SplitReason, SplitRule } from "../../enterpriseShared";

/**
 * Splitting a dataset's valid plots into parts that each fit one EUIS Due
 * Diligence Statement. Pure functions over the plots' sizes, in file order.
 *
 * EUIS limits a statement's geolocation to 25 MB, and the user asked for parts
 * of at most 1,000 plots. Over one limit, the split follows that limit. Over
 * both, the user chooses: by size (parts may hold more than 1,000 plots), or by
 * count (groups of 1,000, and any group over 25 MB is split again by size).
 */

/** An empty FeatureCollection; each plot adds its own bytes plus a comma between plots. */
export const FC_OVERHEAD = Buffer.byteLength('{"type":"FeatureCollection","features":[]}');

/** Valid plots in file order: position in the file, minified GeoJSON bytes, hectares. */
export type Sizes = { seq: Int32Array; bytes: Float64Array; area: Float64Array; n: number };

export type PlannedBatch = {
  no: number;
  groupNo: number;
  groupParts: number;
  seqFrom: number;
  seqTo: number;
  records: number;
  bytes: number;
  areaHa: number;
};

type Part = Omit<PlannedBatch, "no" | "groupNo" | "groupParts">;

export function collectionBytes(sumOfFeatures: number, count: number): number {
  return FC_OVERHEAD + sumOfFeatures + Math.max(0, count - 1);
}

/** The largest single plot that still fits a part on its own. */
export const maxFeatureBytes = (limits: SplitLimits) => limits.maxBytes - FC_OVERHEAD;

export function totalsOf(s: Sizes) {
  let bytes = 0;
  let area = 0;
  for (let i = 0; i < s.n; i++) {
    bytes += s.bytes[i];
    area += s.area[i];
  }
  return { records: s.n, bytes: collectionBytes(bytes, s.n), areaHa: area };
}

export function splitReason(s: Sizes, limits: SplitLimits): SplitReason {
  const t = totalsOf(s);
  const overBytes = t.records > 0 && t.bytes > limits.maxBytes;
  const overRecords = t.records > limits.maxRecords;
  if (overBytes && overRecords) return "both";
  if (overBytes) return "bytes";
  if (overRecords) return "records";
  return "none";
}

/** The rule applied without asking; null when both limits are exceeded and the user decides. */
export function automaticRule(reason: SplitReason): SplitRule | null {
  if (reason === "none") return "single";
  if (reason === "both") return null;
  return reason;
}

/** Greedy in file order: a part closes when the next plot would take it over maxBytes. */
function packBySize(s: Sizes, from: number, to: number, maxBytes: number, out: Part[]) {
  let start = from;
  let sum = 0;
  let count = 0;
  let area = 0;
  for (let i = from; i < to; i++) {
    const b = s.bytes[i];
    if (count > 0 && collectionBytes(sum + b, count + 1) > maxBytes) {
      out.push({ seqFrom: s.seq[start], seqTo: s.seq[i - 1], records: count, bytes: collectionBytes(sum, count), areaHa: area });
      start = i;
      sum = 0;
      count = 0;
      area = 0;
    }
    sum += b;
    count += 1;
    area += s.area[i];
  }
  if (count) out.push({ seqFrom: s.seq[start], seqTo: s.seq[to - 1], records: count, bytes: collectionBytes(sum, count), areaHa: area });
}

export function planBatches(s: Sizes, rule: SplitRule, limits: SplitLimits): PlannedBatch[] {
  if (!s.n) return [];
  if (rule === "single") {
    const t = totalsOf(s);
    return [{ no: 1, groupNo: 1, groupParts: 1, seqFrom: s.seq[0], seqTo: s.seq[s.n - 1], records: t.records, bytes: t.bytes, areaHa: t.areaHa }];
  }
  if (rule === "bytes") {
    const parts: Part[] = [];
    packBySize(s, 0, s.n, limits.maxBytes, parts);
    return parts.map((p, i) => ({ ...p, no: i + 1, groupNo: i + 1, groupParts: 1 }));
  }
  const out: PlannedBatch[] = [];
  let group = 0;
  for (let from = 0; from < s.n; from += limits.maxRecords) {
    group += 1;
    const parts: Part[] = [];
    // A group within 25 MB stays one part; a larger one is split again by size.
    packBySize(s, from, Math.min(s.n, from + limits.maxRecords), limits.maxBytes, parts);
    for (const p of parts) out.push({ ...p, no: out.length + 1, groupNo: group, groupParts: parts.length });
  }
  return out;
}

/** Both options side by side, for the user to choose when both limits are exceeded. */
export function splitPreviews(s: Sizes, limits: SplitLimits): SplitPreview[] {
  return (["bytes", "records"] as const).map((rule) => {
    const batches = planBatches(s, rule, limits);
    const groups = new Set(batches.filter((b) => b.groupParts > 1).map((b) => b.groupNo));
    return {
      rule,
      batches: batches.length,
      largestBytes: batches.reduce((m, b) => Math.max(m, b.bytes), 0),
      largestRecords: batches.reduce((m, b) => Math.max(m, b.records), 0),
      resplitGroups: rule === "records" ? groups.size : 0,
      overRecordLimit: rule === "bytes" ? batches.filter((b) => b.records > limits.maxRecords).length : 0,
    };
  });
}

/** Index of the batch whose seq range holds `seq` (batches sorted by seqFrom), or -1. */
export function batchIndexOf(ranges: { seqFrom: number; seqTo: number }[], seq: number): number {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (seq < ranges[mid].seqFrom) hi = mid - 1;
    else if (seq > ranges[mid].seqTo) lo = mid + 1;
    else return mid;
  }
  return -1;
}
