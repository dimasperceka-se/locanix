/**
 * Enterprise datasets: large GeoJSON uploads checked on the server, split into
 * parts that fit one EUIS Due Diligence Statement each, and analyzed in the
 * background. Types and labels shared by the API routes and the pages.
 */

/**
 * uploading → queued → parsing → ready | awaiting_choice | failed;
 * awaiting_choice → ready (the user picks a split); ready → analyzing → done.
 */
export type DatasetStatus = "uploading" | "queued" | "parsing" | "awaiting_choice" | "ready" | "analyzing" | "done" | "failed";

/** How the valid plots were split: one part, by GeoJSON size, or by plot count. */
export type SplitRule = "single" | "bytes" | "records";
/** Which EUIS limit the dataset goes over: none, size only, count only, or both. */
export type SplitReason = "none" | "bytes" | "records" | "both";

export type RecordStatus = "invalid" | "pending" | "running" | "compliant" | "non_compliant" | "failed";

export type EnterprisePlanView = {
  id: string;
  /** null: no hectare limit. */
  quotaHa: number | null;
  usedHa: number;
  startsAt: number;
  /** null: no end date. */
  expiresAt: number | null;
};

/** A plan as administrators see it. */
export type AdminPlanView = EnterprisePlanView & {
  email: string;
  state: "active" | "scheduled" | "expired" | "revoked";
  revokedAt: number | null;
  note: string;
  grantedBy: string;
  createdAt: number;
};

/** An Enterprise offer as the customer sees it in Billing. */
export type OfferView = {
  id: string;
  priceIdr: number;
  /** null: no hectare limit. */
  quotaHa: number | null;
  months: number;
  note: string;
  createdAt: number;
};

/** An offer in Billing: the QRIS code waiting for payment (if any), or a payment received and being applied. */
export type BillingOffer = OfferView & { pendingUrl: string | null; received: boolean };

export type AdminOfferView = OfferView & {
  email: string;
  status: "open" | "paid" | "withdrawn";
  createdBy: string;
  paidAt: number | null;
};

/** What the server accepts: the upload size and plot count, and the EUIS split limits. */
export type EnterpriseLimits = { maxUploadBytes: number; maxRecords: number; split: SplitLimits };

export type EnterpriseMe = {
  database: boolean;
  plan: EnterprisePlanView | null;
  admin: boolean;
  /** The account has uploaded datasets (they stay readable after the plan ends). */
  hasDatasets: boolean;
  /** Open Enterprise offers for this account, to pay with QRIS in Billing. */
  offers: number;
  limits: EnterpriseLimits;
};

export type SplitLimits = { maxBytes: number; maxRecords: number };

/** What each split option would produce, shown when the user has to choose. */
export type SplitPreview = {
  rule: "bytes" | "records";
  batches: number;
  largestBytes: number;
  largestRecords: number;
  /** "records": groups of maxRecords that were split again because they went over maxBytes. */
  resplitGroups: number;
  /** "bytes": parts holding more than maxRecords plots. */
  overRecordLimit: number;
};

export type StatusCounts = { compliant: number; nonCompliant: number; failed: number; pending: number };

export type DatasetSummary = {
  id: string;
  name: string;
  fileName: string;
  fileBytes: number;
  /** The file's last-modified time (ms) given at the start, to recognise it when resuming. */
  fileModified: number | null;
  receivedBytes: number;
  status: DatasetStatus;
  error: string | null;
  recordCount: number;
  validCount: number;
  invalidCount: number;
  /** Plots Locanix repaired (lib/geojson), valid or not. */
  repairedCount: number;
  /** Plots with something worth a look, valid or not. */
  warningCount: number;
  /** Size of the valid plots as one minified GeoJSON FeatureCollection. */
  euisBytes: number;
  areaHa: number;
  splitRule: SplitRule | null;
  splitReason: SplitReason | null;
  parsedBytes: number;
  batchCount: number;
  counts: StatusCounts;
  createdAt: number;
  updatedAt: number;
  analysisStartedAt: number | null;
  analysisDoneAt: number | null;
};

export type BatchView = {
  no: number;
  /** "records" split: the group of maxRecords plots this part came from. */
  groupNo: number;
  groupParts: number;
  seqFrom: number;
  seqTo: number;
  records: number;
  bytes: number;
  areaHa: number;
  compliant: number;
  nonCompliant: number;
  failed: number;
};

export type QuotaCheck = {
  /** Hectares this dataset adds to the plan (plots the plan already counted are free). */
  neededHa: number;
  remainingHa: number | null;
  ok: boolean;
};

export type DatasetDetail = DatasetSummary & {
  /** Upload in pieces of this size (resuming an interrupted upload). */
  chunkBytes: number;
  limits: SplitLimits;
  previews: SplitPreview[] | null;
  batches: BatchView[];
  quota: QuotaCheck | null;
};

export type RecordView = {
  seq: number;
  name: string;
  plotRef: string | null;
  geomType: string | null;
  areaHa: number;
  bytes: number;
  batchNo: number | null;
  /** Why the plot can't be used. */
  issues: string[];
  /** Accepted, but worth a look. */
  warnings: string[];
  /** What Locanix repaired. */
  repairs: string[];
  status: RecordStatus;
  risk: string | null;
  lossHa: number | null;
  wdpaStatus: string | null;
  wdpaCategories: string[];
  error: string | null;
};

export type RecordPage = { records: RecordView[]; total: number; page: number; pageSize: number };

export type RecordFilter = "all" | RecordStatus | "repaired" | "warnings";

export const RECORD_LABEL: Record<RecordStatus, string> = {
  invalid: "Invalid",
  pending: "Not analyzed",
  running: "Analyzing",
  compliant: "Compliant",
  non_compliant: "Non-Compliant",
  failed: "Analysis failed",
};

export const RECORD_BADGE: Record<RecordStatus, string> = {
  invalid: "bg-[#FDF1EF] text-[#7A1F14]",
  pending: "bg-[#ECEBE5] text-[#3A403C]",
  running: "bg-[#E6EEF8] text-[#1D3F66]",
  compliant: "bg-clear-bg text-clear-ink",
  non_compliant: "bg-review-bg text-review-ink",
  failed: "bg-[#FDF1EF] text-[#7A1F14]",
};

export const DATASET_LABEL: Record<DatasetStatus, string> = {
  uploading: "Uploading",
  queued: "Waiting to check",
  parsing: "Checking plots",
  awaiting_choice: "Choose a split",
  ready: "Ready to analyze",
  analyzing: "Analyzing",
  done: "Done",
  failed: "Failed",
};

export const DATASET_BADGE: Record<DatasetStatus, string> = {
  uploading: "bg-[#E6EEF8] text-[#1D3F66]",
  queued: "bg-[#E6EEF8] text-[#1D3F66]",
  parsing: "bg-[#E6EEF8] text-[#1D3F66]",
  awaiting_choice: "bg-review-bg text-review-ink",
  ready: "bg-[#ECEBE5] text-[#3A403C]",
  analyzing: "bg-[#E6EEF8] text-[#1D3F66]",
  done: "bg-clear-bg text-clear-ink",
  failed: "bg-[#FDF1EF] text-[#7A1F14]",
};

/** Sizes in decimal megabytes, as EUIS states its 25 MB limit. */
export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

export const formatCount = (n: number) => n.toLocaleString("en-US");
export const formatHa = (n: number) => `${n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ha`;

/** Analysis progress over the valid plots, 0–100. */
export function analysisPercent(d: Pick<DatasetSummary, "validCount" | "counts">): number {
  if (!d.validCount) return 0;
  const done = d.counts.compliant + d.counts.nonCompliant + d.counts.failed;
  return Math.min(100, Math.floor((done / d.validCount) * 100));
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** A plan ends at the end of a day in UTC, so its date is shown in UTC (not the next day east of it). */
export function formatPlanEnd(ms: number): string {
  return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** "1,234.56 of 5,000.00 ha used · until 31 Dec 2027" */
export function planLine(p: EnterprisePlanView): string {
  const used = p.quotaHa === null ? `${formatHa(p.usedHa)} used · no hectare limit` : `${formatHa(p.usedHa).replace(" ha", "")} of ${formatHa(p.quotaHa)} used`;
  return p.expiresAt ? `${used} · until ${formatPlanEnd(p.expiresAt)}` : used;
}
