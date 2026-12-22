import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { hasConsent } from "../../consent";
import { findById } from "../userStore";
import {
  formatBytes,
  type BatchView,
  type DatasetDetail,
  type DatasetStatus,
  type DatasetSummary,
  type QuotaCheck,
  type RecordFilter,
  type RecordPage,
  type RecordStatus,
  type RecordView,
  type SplitLimits,
  type SplitPreview,
  type SplitReason,
  type SplitRule,
} from "../../enterpriseShared";
import { activePlan, type PlanRow } from "./plans";
import { FeatureScanner, ScanError, newChecker, normalizeFeature, type ParsedRecord } from "./parse";
import { automaticRule, batchIndexOf, maxFeatureBytes, planBatches, splitPreviews, splitReason, totalsOf, type PlannedBatch, type Sizes } from "./split";
import { EnterpriseError, datasetDir, ensureEnterpriseSchema, getPool, hasDatabase, isUuid, settings, splitLimits, uploadFile } from "./store";

/**
 * Enterprise datasets, from upload to analysis results. The upload arrives in
 * pieces (resumable), the worker checks every feature and splits the valid plots
 * into parts for EUIS, then analyzes them in the background (see worker.ts).
 */

export type DatasetRow = {
  id: string;
  user_uid: string;
  name: string;
  file_name: string;
  file_bytes: string;
  file_modified: string | null;
  received_bytes: string;
  status: DatasetStatus;
  error: string | null;
  parsed_bytes: string;
  record_count: number;
  valid_count: number;
  euis_bytes: string;
  area_ha: number;
  split_reason: SplitReason | null;
  split_rule: SplitRule | null;
  split_previews: SplitPreview[] | null;
  split_limits: SplitLimits | null;
  plan_id: string | null;
  compliant_count: number;
  non_compliant_count: number;
  failed_count: number;
  repaired_count: number;
  warning_count: number;
  analysis_started_at: Date | null;
  analysis_done_at: Date | null;
  created_at: Date;
  updated_at: Date;
  batch_count?: number;
};

type BatchRow = {
  batch_no: number;
  group_no: number;
  group_parts: number;
  seq_from: number;
  seq_to: number;
  record_count: number;
  bytes: string;
  area_ha: number;
  compliant_count: number;
  non_compliant_count: number;
  failed_count: number;
};

const ms = (d: Date | null) => (d ? d.getTime() : null);
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

export async function requireDatabase() {
  if (!hasDatabase()) throw new EnterpriseError("Enterprise datasets need the database. Ask the administrator to set DATABASE_URL.", 503, "no_database");
  await ensureEnterpriseSchema();
}

async function requirePlan(uid: string): Promise<PlanRow> {
  await requireDatabase();
  const plan = await activePlan(uid);
  if (!plan) throw new EnterpriseError("This needs an active Enterprise plan. See Billing.", 403, "plan_required");
  return plan;
}

async function requireConsent(uid: string) {
  const user = await findById(uid);
  if (!user) throw new EnterpriseError("Please sign in.", 401);
  if (!hasConsent(user)) throw new EnterpriseError("Please agree to the data-use statement first.", 403, "consent_required");
}

export async function ownDataset(uid: string, id: string, client?: PoolClient, lock = false): Promise<DatasetRow> {
  if (!isUuid(id)) throw new EnterpriseError("Dataset not found.", 404);
  const r = await (client ?? getPool()).query<DatasetRow>(
    `SELECT * FROM enterprise_datasets WHERE id = $1 AND user_uid = $2${lock ? " FOR UPDATE" : ""}`,
    [id, uid],
  );
  if (!r.rows[0]) throw new EnterpriseError("Dataset not found.", 404);
  return r.rows[0];
}

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

function summaryOf(d: DatasetRow, batchCount: number): DatasetSummary {
  const counts = { compliant: d.compliant_count, nonCompliant: d.non_compliant_count, failed: d.failed_count };
  return {
    id: d.id,
    name: d.name,
    fileName: d.file_name,
    fileBytes: Number(d.file_bytes),
    fileModified: d.file_modified === null ? null : Number(d.file_modified),
    receivedBytes: Number(d.received_bytes),
    status: d.status,
    error: d.error,
    recordCount: d.record_count,
    validCount: d.valid_count,
    invalidCount: d.record_count - d.valid_count,
    repairedCount: d.repaired_count ?? 0,
    warningCount: d.warning_count ?? 0,
    euisBytes: Number(d.euis_bytes),
    areaHa: d.area_ha,
    splitRule: d.split_rule,
    splitReason: d.split_reason,
    parsedBytes: Number(d.parsed_bytes),
    batchCount,
    counts: { ...counts, pending: Math.max(0, d.valid_count - counts.compliant - counts.nonCompliant - counts.failed) },
    createdAt: d.created_at.getTime(),
    updatedAt: d.updated_at.getTime(),
    analysisStartedAt: ms(d.analysis_started_at),
    analysisDoneAt: ms(d.analysis_done_at),
  };
}

const batchView = (b: BatchRow): BatchView => ({
  no: b.batch_no,
  groupNo: b.group_no,
  groupParts: b.group_parts,
  seqFrom: b.seq_from,
  seqTo: b.seq_to,
  records: b.record_count,
  bytes: Number(b.bytes),
  areaHa: b.area_ha,
  compliant: b.compliant_count,
  nonCompliant: b.non_compliant_count,
  failed: b.failed_count,
});

/* -------------------------------------------------------------------------- */
/*  Upload                                                                    */
/* -------------------------------------------------------------------------- */

export async function createDataset(uid: string, input: { name?: unknown; fileName?: unknown; fileBytes?: unknown; lastModified?: unknown }) {
  await requirePlan(uid);
  await requireConsent(uid);
  const cfg = settings();
  const fileName = typeof input.fileName === "string" ? clean(input.fileName.replace(/[/\\]/g, ""), 200) : "";
  if (!/\.(geo)?json$/i.test(fileName)) throw new EnterpriseError("Upload a GeoJSON file (.geojson or .json).");
  const fileBytes = Number(input.fileBytes);
  if (!Number.isSafeInteger(fileBytes) || fileBytes <= 0) throw new EnterpriseError("The file is empty.");
  if (fileBytes > cfg.maxUploadBytes) {
    throw new EnterpriseError(`The file is larger than ${formatBytes(cfg.maxUploadBytes)}. Split it into smaller files.`, 413);
  }
  const given = typeof input.name === "string" ? clean(input.name, 120) : "";
  const name = given || clean(fileName.replace(/\.(geo)?json$/i, ""), 120) || "Dataset";
  const modified = Number(input.lastModified);
  const open = await getPool().query<{ n: number }>(
    "SELECT count(*)::int AS n FROM enterprise_datasets WHERE user_uid = $1 AND status IN ('uploading', 'queued', 'parsing')",
    [uid],
  );
  if (open.rows[0].n >= cfg.maxOpenDatasets) {
    throw new EnterpriseError(`You already have ${open.rows[0].n} uploads in progress. Let them finish, or delete one, first.`, 409);
  }
  const id = randomUUID();
  await mkdir(datasetDir(id), { recursive: true, mode: 0o700 });
  await writeFile(uploadFile(id), new Uint8Array(0), { mode: 0o600 });
  await getPool().query(
    `INSERT INTO enterprise_datasets (id, user_uid, name, file_name, file_bytes, file_modified, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'uploading')`,
    [id, uid, name, fileName, fileBytes, Number.isSafeInteger(modified) ? modified : null],
  );
  return { id, chunkBytes: cfg.chunkBytes };
}

// One piece at a time per dataset, so two requests can't append at the same position.
const uploadLocks = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (uploadLocks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  uploadLocks.set(key, next);
  next
    .finally(() => {
      if (uploadLocks.get(key) === next) uploadLocks.delete(key);
    })
    .catch(() => undefined);
  return next;
}

/** Appends one piece at `offset`. The last piece queues the file for checking. */
export async function appendChunk(uid: string, id: string, offset: number, chunk: Uint8Array) {
  await requireDatabase();
  return oneAtATime(id, async () => {
    const d = await ownDataset(uid, id);
    const received = Number(d.received_bytes);
    if (d.status !== "uploading") throw new EnterpriseError("This upload is already complete.", 409, "not_uploading");
    if (offset !== received) throw new EnterpriseError(`The server has ${received} bytes of this file. Continue from there.`, 409, "offset_mismatch");
    if (!chunk.length || chunk.length > settings().chunkBytes) throw new EnterpriseError("This piece of the upload has the wrong size.", 413);
    if (received + chunk.length > Number(d.file_bytes)) throw new EnterpriseError("The upload is longer than the file size given at the start.", 413);

    // The database decides how much arrived: anything written after its last update is dropped.
    const file = uploadFile(id);
    const size = await stat(file).then((s) => s.size, () => -1);
    if (size < received) throw new EnterpriseError("Part of this upload is missing on the server. Delete it and upload the file again.", 409, "upload_lost");
    if (size > received) await truncate(file, received);
    await appendFile(file, chunk, { mode: 0o600 });

    const now = received + chunk.length;
    const status: DatasetStatus = now === Number(d.file_bytes) ? "queued" : "uploading";
    await getPool().query(
      "UPDATE enterprise_datasets SET received_bytes = $2, status = $3, updated_at = now() WHERE id = $1 AND status = 'uploading' AND received_bytes = $4",
      [id, now, status, received],
    );
    return { receivedBytes: now, status };
  });
}

/* -------------------------------------------------------------------------- */
/*  Reading                                                                   */
/* -------------------------------------------------------------------------- */

export async function listDatasets(uid: string): Promise<DatasetSummary[]> {
  await requireDatabase();
  const r = await getPool().query<DatasetRow>(
    `SELECT d.*, (SELECT count(*)::int FROM enterprise_batches b WHERE b.dataset_id = d.id) AS batch_count
       FROM enterprise_datasets d WHERE d.user_uid = $1 ORDER BY d.created_at DESC LIMIT 200`,
    [uid],
  );
  return r.rows.map((d) => summaryOf(d, d.batch_count ?? 0));
}

/** Hectares this dataset would add to the plan: distinct boundaries the plan has not counted yet. */
async function quotaCheck(uid: string, id: string): Promise<QuotaCheck | null> {
  const plan = await activePlan(uid);
  if (!plan) return null;
  const r = await getPool().query<{ ha: number }>(
    `SELECT COALESCE(sum(area_ha), 0)::float8 AS ha FROM (
       SELECT DISTINCT ON (r.plot_key) r.area_ha FROM enterprise_records r
        WHERE r.dataset_id = $1 AND r.valid
          AND NOT EXISTS (SELECT 1 FROM enterprise_usage u WHERE u.plan_id = $2 AND u.plot_key = r.plot_key)
        ORDER BY r.plot_key
     ) fresh`,
    [id, plan.id],
  );
  const neededHa = r.rows[0].ha;
  const remainingHa = plan.quota_ha === null ? null : Math.max(0, plan.quota_ha - plan.used_ha);
  return { neededHa, remainingHa, ok: remainingHa === null || neededHa <= remainingHa + 1e-8 };
}

export async function datasetDetail(uid: string, id: string): Promise<DatasetDetail> {
  await requireDatabase();
  const d = await ownDataset(uid, id);
  const batches = await getPool().query<BatchRow>("SELECT * FROM enterprise_batches WHERE dataset_id = $1 ORDER BY batch_no", [id]);
  return {
    ...summaryOf(d, batches.rowCount ?? 0),
    chunkBytes: settings().chunkBytes,
    limits: d.split_limits ?? splitLimits(),
    previews: d.status === "awaiting_choice" || (d.split_reason === "both" && d.status === "ready") ? d.split_previews : null,
    batches: batches.rows.map(batchView),
    quota: d.status === "ready" ? await quotaCheck(uid, id) : null,
  };
}

const PAGE_SIZE = 50;
const FILTERS: Record<Exclude<RecordFilter, "all" | "repaired" | "warnings">, string[]> = {
  invalid: ["invalid"],
  pending: ["pending", "running"],
  running: ["running"],
  compliant: ["compliant"],
  non_compliant: ["non_compliant"],
  failed: ["failed"],
};

export async function listRecords(
  uid: string,
  id: string,
  query: { filter?: string | null; batch?: string | null; q?: string | null; page?: string | null },
): Promise<RecordPage> {
  await requireDatabase();
  await ownDataset(uid, id);
  const where = ["dataset_id = $1"];
  const params: unknown[] = [id];
  const filter = (query.filter ?? "all") as RecordFilter;
  if (filter === "repaired") where.push("jsonb_array_length(repairs) > 0");
  else if (filter === "warnings") where.push("jsonb_array_length(warnings) > 0");
  else if (filter !== "all") {
    const statuses = Object.hasOwn(FILTERS, filter) ? FILTERS[filter] : null;
    if (!statuses) throw new EnterpriseError("Unknown filter.");
    params.push(statuses);
    where.push(`status = ANY($${params.length}::text[])`);
  }
  const batches = (await getPool().query<{ batch_no: number; seq_from: number; seq_to: number }>(
    "SELECT batch_no, seq_from, seq_to FROM enterprise_batches WHERE dataset_id = $1 ORDER BY seq_from",
    [id],
  )).rows.map((b) => ({ no: b.batch_no, seqFrom: b.seq_from, seqTo: b.seq_to }));
  if (query.batch) {
    const b = batches.find((x) => String(x.no) === query.batch);
    if (!b) throw new EnterpriseError("Unknown batch.");
    params.push(b.seqFrom, b.seqTo);
    where.push(`valid AND seq BETWEEN $${params.length - 1} AND $${params.length}`);
  }
  const q = (query.q ?? "").trim().slice(0, 100);
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(name ILIKE $${params.length} OR plot_ref ILIKE $${params.length})`);
  }
  const page = Math.max(1, Math.min(1_000_000, Math.floor(Number(query.page) || 1)));
  const sql = where.join(" AND ");
  const [total, rows] = await Promise.all([
    getPool().query<{ n: number }>(`SELECT count(*)::int AS n FROM enterprise_records WHERE ${sql}`, params),
    getPool().query(
      `SELECT seq, name, plot_ref, geom_type, area_ha, bytes, valid, issues, warnings, repairs, status, deforestation_risk, loss_ha, wdpa_status, result, error
         FROM enterprise_records WHERE ${sql} ORDER BY seq LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      params,
    ),
  ]);
  const records: RecordView[] = rows.rows.map((r) => {
    const at = r.valid ? batchIndexOf(batches, r.seq) : -1;
    return {
      seq: r.seq,
      name: r.name,
      plotRef: r.plot_ref,
      geomType: r.geom_type,
      areaHa: r.area_ha,
      bytes: r.bytes,
      batchNo: at >= 0 ? batches[at].no : null,
      issues: r.issues ?? [],
      warnings: r.warnings ?? [],
      repairs: r.repairs ?? [],
      status: r.status as RecordStatus,
      risk: r.deforestation_risk,
      lossHa: r.loss_ha,
      wdpaStatus: r.wdpa_status,
      wdpaCategories: r.result?.protectedArea?.categories ?? [],
      error: r.error,
    };
  });
  return { records, total: total.rows[0].n, page, pageSize: PAGE_SIZE };
}

/* -------------------------------------------------------------------------- */
/*  Split, analysis, retry, delete                                            */
/* -------------------------------------------------------------------------- */

/** Growable typed arrays: 1,000,000 plots take about 20 MB. */
class SizeAccumulator {
  private seq = new Int32Array(1024);
  private bytes = new Float64Array(1024);
  private area = new Float64Array(1024);
  private n = 0;

  push(seq: number, bytes: number, area: number) {
    if (this.n === this.seq.length) {
      const grow = <T extends Int32Array | Float64Array>(a: T, make: (n: number) => T) => {
        const b = make(a.length * 2);
        b.set(a);
        return b;
      };
      this.seq = grow(this.seq, (n) => new Int32Array(n));
      this.bytes = grow(this.bytes, (n) => new Float64Array(n));
      this.area = grow(this.area, (n) => new Float64Array(n));
    }
    this.seq[this.n] = seq;
    this.bytes[this.n] = bytes;
    this.area[this.n] = area;
    this.n += 1;
  }

  sizes(): Sizes {
    return { seq: this.seq.subarray(0, this.n), bytes: this.bytes.subarray(0, this.n), area: this.area.subarray(0, this.n), n: this.n };
  }
}

async function loadSizes(id: string): Promise<Sizes> {
  const acc = new SizeAccumulator();
  let after = -1;
  for (;;) {
    const r = await getPool().query<{ seq: number; bytes: number; area_ha: number }>(
      "SELECT seq, bytes, area_ha FROM enterprise_records WHERE dataset_id = $1 AND valid AND seq > $2 ORDER BY seq LIMIT 50000",
      [id, after],
    );
    for (const row of r.rows) acc.push(row.seq, row.bytes, row.area_ha);
    if (r.rows.length < 50000) break;
    after = r.rows[r.rows.length - 1].seq;
  }
  return acc.sizes();
}

async function insertBatches(client: PoolClient, id: string, batches: PlannedBatch[]) {
  for (let i = 0; i < batches.length; i += 1000) {
    const rows = batches.slice(i, i + 1000).map((b) => ({
      batch_no: b.no,
      group_no: b.groupNo,
      group_parts: b.groupParts,
      seq_from: b.seqFrom,
      seq_to: b.seqTo,
      record_count: b.records,
      bytes: b.bytes,
      area_ha: b.areaHa,
    }));
    await client.query(
      `INSERT INTO enterprise_batches (dataset_id, batch_no, group_no, group_parts, seq_from, seq_to, record_count, bytes, area_ha)
       SELECT $1, x.batch_no, x.group_no, x.group_parts, x.seq_from, x.seq_to, x.record_count, x.bytes, x.area_ha
         FROM jsonb_to_recordset($2::jsonb) AS x (batch_no int, group_no int, group_parts int, seq_from int, seq_to int,
                                                  record_count int, bytes bigint, area_ha float8)`,
      [id, JSON.stringify(rows)],
    );
  }
}

/** Over both limits, the user picks the split. It can be changed until the analysis starts. */
export async function chooseSplit(uid: string, id: string, rule: unknown): Promise<DatasetDetail> {
  if (rule !== "bytes" && rule !== "records") throw new EnterpriseError("Choose to split by size or by number of plots.");
  await requireDatabase();
  const d = await ownDataset(uid, id);
  if (d.split_reason !== "both" || (d.status !== "awaiting_choice" && d.status !== "ready")) {
    throw new EnterpriseError("The split of this dataset can't be changed now.", 409);
  }
  const batches = planBatches(await loadSizes(id), rule, d.split_limits ?? splitLimits());
  await inTransaction(async (client) => {
    const current = await ownDataset(uid, id, client, true);
    if (current.status !== "awaiting_choice" && current.status !== "ready") throw new EnterpriseError("The split of this dataset can't be changed now.", 409);
    await client.query("DELETE FROM enterprise_batches WHERE dataset_id = $1", [id]);
    await insertBatches(client, id, batches);
    await client.query("UPDATE enterprise_datasets SET split_rule = $2, status = 'ready', updated_at = now() WHERE id = $1", [id, rule]);
  });
  return datasetDetail(uid, id);
}

/** Counts the dataset's new plots against the plan, then queues it for the worker. */
export async function startAnalysis(uid: string, id: string): Promise<DatasetDetail> {
  await requireDatabase();
  await requireConsent(uid);
  await inTransaction(async (client) => {
    const d = await ownDataset(uid, id, client, true);
    if (d.status !== "ready") {
      throw new EnterpriseError(d.status === "awaiting_choice" ? "Choose how to split the dataset first." : "This dataset can't be analyzed now.", 409);
    }
    const plan = await activePlan(uid, client, true);
    if (!plan) throw new EnterpriseError("This needs an active Enterprise plan. See Billing.", 403, "plan_required");
    const fresh = await client.query<{ ha: number }>(
      `WITH added AS (
         INSERT INTO enterprise_usage (plan_id, plot_key, area_ha, source)
         SELECT DISTINCT ON (plot_key) $2, plot_key, area_ha, $1 FROM enterprise_records
          WHERE dataset_id = $1 AND valid ORDER BY plot_key
         ON CONFLICT DO NOTHING
         RETURNING area_ha)
       SELECT COALESCE(sum(area_ha), 0)::float8 AS ha FROM added`,
      [id, plan.id],
    );
    const added = fresh.rows[0].ha;
    if (plan.quota_ha !== null && plan.used_ha + added > plan.quota_ha + 1e-8) {
      const left = Math.max(0, plan.quota_ha - plan.used_ha);
      throw new EnterpriseError(`This dataset needs ${added.toFixed(2)} ha, but the Enterprise plan has ${left.toFixed(2)} ha left.`, 402, "quota");
    }
    await client.query("UPDATE enterprise_plans SET used_ha = used_ha + $2 WHERE id = $1", [plan.id, added]);
    await client.query(
      "UPDATE enterprise_datasets SET status = 'analyzing', plan_id = $2, analysis_started_at = now(), analysis_done_at = NULL, updated_at = now() WHERE id = $1",
      [id, plan.id],
    );
  });
  return datasetDetail(uid, id);
}

/** Plots whose analysis failed go back in the queue. */
export async function retryFailed(uid: string, id: string): Promise<DatasetDetail> {
  await requireDatabase();
  await inTransaction(async (client) => {
    const d = await ownDataset(uid, id, client, true);
    if ((d.status !== "done" && d.status !== "analyzing") || !d.failed_count) throw new EnterpriseError("There are no failed plots to retry.", 409);
    await client.query(
      `UPDATE enterprise_records SET status = 'pending', attempts = 0, error = NULL, next_attempt_at = NULL, claimed_at = NULL, claim_token = NULL, analyzed_at = NULL
        WHERE dataset_id = $1 AND status = 'failed'`,
      [id],
    );
    await client.query("UPDATE enterprise_batches SET failed_count = 0 WHERE dataset_id = $1", [id]);
    await client.query("UPDATE enterprise_datasets SET failed_count = 0, status = 'analyzing', analysis_done_at = NULL, updated_at = now() WHERE id = $1", [id]);
  });
  return datasetDetail(uid, id);
}

/** Removes the dataset, its plots and results. Hectares already counted stay counted. */
export async function deleteDataset(uid: string, id: string) {
  await requireDatabase();
  await ownDataset(uid, id);
  await getPool().query("DELETE FROM enterprise_datasets WHERE id = $1 AND user_uid = $2", [id, uid]);
  await rm(datasetDir(id), { recursive: true, force: true });
}

/* -------------------------------------------------------------------------- */
/*  Checking the file (run by the worker)                                     */
/* -------------------------------------------------------------------------- */

class DatasetGone extends Error {}

async function insertRecords(id: string, records: ParsedRecord[]) {
  if (!records.length) return;
  const rows = records.map((r) => ({
    seq: r.seq,
    name: r.name,
    plot_ref: r.plotRef,
    geom_type: r.geomType,
    feature: r.feature,
    parts: r.parts ? JSON.stringify(r.parts) : null,
    bytes: Math.min(r.bytes, 2_000_000_000),
    area_ha: r.areaHa,
    plot_key: r.plotKey,
    valid: r.valid,
    issues: r.issues,
    warnings: r.warnings,
    repairs: r.repairs,
  }));
  await getPool().query(
    `INSERT INTO enterprise_records (dataset_id, seq, name, plot_ref, geom_type, feature, parts, bytes, area_ha, plot_key, valid, issues, warnings, repairs, status)
     SELECT $1, x.seq, x.name, x.plot_ref, x.geom_type, x.feature, x.parts, x.bytes, x.area_ha, x.plot_key, x.valid, x.issues, x.warnings, x.repairs,
            CASE WHEN x.valid THEN 'pending' ELSE 'invalid' END
       FROM jsonb_to_recordset($2::jsonb) AS x (seq int, name text, plot_ref text, geom_type text, feature text, parts text,
                                                bytes int, area_ha float8, plot_key text, valid boolean, issues jsonb, warnings jsonb, repairs jsonb)`,
    [id, JSON.stringify(rows)],
  );
}

/**
 * Reads the uploaded file piece by piece, stores every feature with its checks,
 * then splits the valid plots. Throws ScanError for a file that isn't a usable
 * FeatureCollection.
 */
export async function parseDataset(id: string): Promise<void> {
  const limits = splitLimits();
  const cfg = settings();
  const perFeature = maxFeatureBytes(limits);
  await getPool().query("DELETE FROM enterprise_batches WHERE dataset_id = $1", [id]);
  await getPool().query("DELETE FROM enterprise_records WHERE dataset_id = $1", [id]);

  const scanner = new FeatureScanner(perFeature * 2);
  const checker = newChecker();
  const sizes = new SizeAccumulator();
  let seq = 0;
  let valid = 0;
  let repaired = 0;
  let warned = 0;
  let read = 0;
  let beat = Date.now();
  let pending: ParsedRecord[] = [];

  const heartbeat = async (force = false) => {
    if (!force && Date.now() - beat < 1000) return;
    beat = Date.now();
    const r = await getPool().query("UPDATE enterprise_datasets SET parsed_bytes = $2, updated_at = now() WHERE id = $1 AND status = 'parsing'", [id, read]);
    if (!r.rowCount) throw new DatasetGone();
  };

  const stream = createReadStream(uploadFile(id), { highWaterMark: 1 << 20 });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      scanner.push(chunk);
      for (const item of scanner.items) {
        if (seq >= cfg.maxRecords) throw new ScanError(`The file has more than ${cfg.maxRecords.toLocaleString("en-US")} plots. Split it into smaller files.`);
        const rec = normalizeFeature(item, seq, perFeature, checker);
        seq += 1;
        if (rec.repairs.length) repaired += 1;
        if (rec.warnings.length) warned += 1;
        // Checking is CPU work: let the server answer requests in between.
        if (seq % 200 === 0) await new Promise((resolve) => setImmediate(resolve));
        if (rec.valid) {
          valid += 1;
          sizes.push(rec.seq, rec.bytes, rec.areaHa);
        }
        pending.push(rec);
        if (pending.length >= 500) {
          await insertRecords(id, pending);
          pending = [];
        }
      }
      scanner.items.length = 0;
      read += chunk.length;
      await heartbeat();
    }
    scanner.finish();
    await insertRecords(id, pending);
    pending = [];
  } finally {
    stream.destroy();
  }
  if (!seq) throw new ScanError("The file has no features.");

  const all = sizes.sizes();
  const totals = totalsOf(all);
  const reason = splitReason(all, limits);
  const rule = automaticRule(reason);
  const batches = rule ? planBatches(all, rule, limits) : [];
  const status: DatasetStatus = !valid ? "failed" : rule ? "ready" : "awaiting_choice";
  await inTransaction(async (client) => {
    const r = await client.query("SELECT status FROM enterprise_datasets WHERE id = $1 FOR UPDATE", [id]);
    if (r.rows[0]?.status !== "parsing") throw new DatasetGone();
    await insertBatches(client, id, batches);
    await client.query(
      `UPDATE enterprise_datasets SET status = $2, error = $3, record_count = $4, valid_count = $5, euis_bytes = $6, area_ha = $7,
              split_reason = $8, split_rule = $9, split_previews = $10::jsonb, split_limits = $11::jsonb, repaired_count = $12, warning_count = $13,
              parsed_bytes = file_bytes, updated_at = now()
        WHERE id = $1`,
      [
        id,
        status,
        valid ? null : `None of the ${seq.toLocaleString("en-US")} features is a valid plot. The list below shows why.`,
        seq,
        valid,
        valid ? totals.bytes : 0,
        totals.areaHa,
        reason,
        rule,
        reason === "both" ? JSON.stringify(splitPreviews(all, limits)) : null,
        JSON.stringify(limits),
        repaired,
        warned,
      ],
    );
  });
  // Every feature is stored now; the raw upload is no longer needed.
  await rm(uploadFile(id), { force: true });
}

export { DatasetGone };
