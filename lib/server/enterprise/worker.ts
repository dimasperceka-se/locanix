import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { PoolClient } from "pg";
import { deforestationFrom, protectedAreaFrom } from "../../analysisMapping";
import { ringAreaHa, type DeforestationResult, type EudrResult, type LonLatRing, type ProtectedAreaResult } from "../../geo";
import { DatasetGone, parseDataset } from "./datasets";
import { ScanError } from "./parse";
import { batchIndexOf } from "./split";
import { datasetDir, ensureEnterpriseSchema, errorText, getPool, hasDatabase, settings } from "./store";

/**
 * The background worker inside the Next.js server process (started from
 * instrumentation.ts). One loop checks uploaded files; a few loops send queued
 * plots to the analysis API in small requests. Work is claimed in PostgreSQL with
 * FOR UPDATE SKIP LOCKED and a claim token, so a restart, a second process or a
 * slow request never counts a result twice. Users can close the browser meanwhile.
 */

declare global {
  // eslint-disable-next-line no-var
  var _locanixEnterpriseWorker: { startedAt: number } | undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function startEnterpriseWorker() {
  if (globalThis._locanixEnterpriseWorker) return;
  if (!hasDatabase() || process.env.ENTERPRISE_WORKER === "0" || process.env.NEXT_PHASE === "phase-production-build") return;
  const startedAt = Date.now();
  globalThis._locanixEnterpriseWorker = { startedAt };
  const cfg = settings();
  void run("sweep", () => sweep(startedAt), () => 60_000, true);
  void run("parse", parseOnce, () => settings().idleMs);
  for (let i = 0; i < cfg.concurrency; i++) void run(`analysis-${i + 1}`, analyzeOnce, () => settings().idleMs);
  console.log(`[enterprise] worker started: ${cfg.concurrency} analysis slot(s), ${cfg.analysisChunk} plots per request`);
}

async function run(name: string, step: () => Promise<boolean>, idle: () => number, alwaysWait = false) {
  for (;;) {
    let worked = false;
    try {
      await ensureEnterpriseSchema();
      worked = await step();
    } catch (e) {
      console.error(`[enterprise:${name}]`, errorText(e));
      await sleep(Math.max(idle(), 5000));
      continue;
    }
    if (!worked || alwaysWait) await sleep(idle());
  }
}

/* -------------------------------------------------------------------------- */
/*  Recovery                                                                  */
/* -------------------------------------------------------------------------- */

/** Claims from before this process started, or older than two timeouts, belong to a stopped worker. */
async function sweep(startedAt: number): Promise<boolean> {
  const cfg = settings();
  await getPool().query(
    `UPDATE enterprise_records SET status = 'pending', claimed_at = NULL, claim_token = NULL, attempts = GREATEST(0, attempts - 1)
      WHERE status = 'running' AND (claimed_at < now() - make_interval(secs => $1::float8) OR claimed_at < to_timestamp($2::float8 / 1000))`,
    [(cfg.timeoutMs * 2) / 1000 + 60, startedAt],
  );
  await getPool().query(
    "UPDATE enterprise_datasets SET status = 'queued', updated_at = now() WHERE status = 'parsing' AND updated_at < to_timestamp($1::float8 / 1000)",
    [startedAt],
  );
  return false;
}

/* -------------------------------------------------------------------------- */
/*  Checking uploaded files                                                   */
/* -------------------------------------------------------------------------- */

async function parseOnce(): Promise<boolean> {
  const r = await getPool().query<{ id: string }>(
    `UPDATE enterprise_datasets SET status = 'parsing', parsed_bytes = 0, error = NULL, updated_at = now()
      WHERE id = (SELECT id FROM enterprise_datasets
                   WHERE status = 'queued' OR (status = 'parsing' AND updated_at < now() - interval '2 minutes')
                   ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id`,
  );
  const id = r.rows[0]?.id;
  if (!id) return false;
  try {
    await parseDataset(id);
  } catch (e) {
    if (e instanceof DatasetGone || (e as { code?: string }).code === "23503") return true; // deleted meanwhile
    if (!(e instanceof ScanError)) console.error("[enterprise:parse]", id, errorText(e));
    const message = e instanceof ScanError ? e.message : "Checking the file failed. Upload it again, and contact us if it keeps failing.";
    await getPool().query("DELETE FROM enterprise_records WHERE dataset_id = $1", [id]);
    await getPool().query(
      "UPDATE enterprise_datasets SET status = 'failed', error = $2, record_count = 0, valid_count = 0, updated_at = now() WHERE id = $1 AND status = 'parsing'",
      [id, message],
    );
    await rm(datasetDir(id), { recursive: true, force: true });
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/*  Analysis                                                                  */
/* -------------------------------------------------------------------------- */

type Claimed = { seq: number; parts: LonLatRing[]; attempts: number };
type Outcome = { seq: number; status: "compliant" | "non_compliant"; risk: string; lossHa: number; wdpaStatus: string; result: EudrResult };

class UpstreamError extends Error {
  constructor(
    readonly kind: "unavailable" | "timeout" | "rejected",
    message: string,
  ) {
    super(message);
  }
}

// While the analysis service is down, every loop waits instead of using up attempts.
let pausedUntil = 0;
let unavailableStreak = 0;

async function analyzeOnce(): Promise<boolean> {
  if (Date.now() < pausedUntil) return false;
  const cfg = settings();
  const datasets = await getPool().query<{ id: string }>(
    "SELECT id FROM enterprise_datasets WHERE status = 'analyzing' ORDER BY analysis_started_at, id LIMIT 20",
  );
  for (const { id } of datasets.rows) {
    const token = randomUUID();
    const claimed = await getPool().query<{ seq: number; parts: string; attempts: number }>(
      `WITH next AS (
         SELECT seq FROM enterprise_records
          WHERE dataset_id = $1 AND status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
          ORDER BY seq LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE enterprise_records r SET status = 'running', claimed_at = now(), claim_token = $3, attempts = r.attempts + 1
         FROM next WHERE r.dataset_id = $1 AND r.seq = next.seq
       RETURNING r.seq, r.parts, r.attempts`,
      [id, cfg.analysisChunk, token],
    );
    if (claimed.rows.length) {
      const recs = claimed.rows
        .map((r) => ({ seq: r.seq, parts: JSON.parse(r.parts) as LonLatRing[], attempts: r.attempts }))
        .sort((a, b) => a.seq - b.seq);
      await processChunk(id, token, recs);
      await finishIfDone(id);
      return true;
    }
    await finishIfDone(id);
  }
  return false;
}

async function processChunk(datasetId: string, token: string, recs: Claimed[]): Promise<void> {
  // Plots that failed before go one by one, so one bad plot can't fail the others again.
  if (recs.length > 1 && recs.some((r) => r.attempts > 1)) return oneByOne(datasetId, token, recs);
  try {
    const { outcomes, missing } = await analyze(recs);
    await saveOutcomes(datasetId, token, outcomes);
    if (missing.length) await retryOrFail(datasetId, token, missing, "The analysis service returned no result for this plot.");
    unavailableStreak = 0;
  } catch (e) {
    const err = e instanceof UpstreamError ? e : new UpstreamError("rejected", errorText(e));
    if (err.kind === "unavailable") {
      unavailableStreak += 1;
      const pause = Math.min(600_000, settings().retryDelaySec * 1000 * 2 ** Math.min(10, unavailableStreak - 1));
      pausedUntil = Date.now() + pause;
      console.warn(`[enterprise] analysis service unavailable (${err.message}); waiting ${Math.round(pause / 1000)}s`);
      await requeue(datasetId, token, recs, pause);
      return;
    }
    if (err.kind === "rejected" && recs.length > 1) return oneByOne(datasetId, token, recs);
    await retryOrFail(datasetId, token, recs, err.kind === "timeout" ? "The analysis service took too long to answer." : `The analysis service refused this plot (${err.message}).`);
  }
}

async function oneByOne(datasetId: string, token: string, recs: Claimed[]) {
  for (let i = 0; i < recs.length; i++) {
    if (Date.now() < pausedUntil) return requeue(datasetId, token, recs.slice(i), pausedUntil - Date.now());
    await processChunk(datasetId, token, [recs[i]]);
  }
}

async function callApi(type: "deforestation" | "protected-area", fc: unknown): Promise<Record<string, unknown>> {
  const cfg = settings();
  const form = new FormData();
  form.append("file", new Blob([JSON.stringify(fc)], { type: "application/geo+json" }), "plots.geojson");
  let status = 0;
  let text = "";
  try {
    const res = await fetch(`${cfg.analysisBase}/api/v1/${type}`, { method: "POST", body: form, signal: AbortSignal.timeout(cfg.timeoutMs) });
    status = res.status;
    text = await res.text();
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new UpstreamError("timeout", "timeout");
    throw new UpstreamError("unavailable", errorText((e as { cause?: unknown })?.cause ?? e));
  }
  if ([429, 502, 503, 504].includes(status)) throw new UpstreamError("unavailable", `HTTP ${status}`);
  if (status < 200 || status >= 300) throw new UpstreamError("rejected", `HTTP ${status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError("rejected", "unreadable answer");
  }
}

function resultIndex(json: Record<string, unknown>) {
  const data = json?.data as { features?: { properties?: Record<string, unknown> }[] } | undefined;
  const list = Array.isArray(data?.features) ? data!.features!.map((f) => f?.properties ?? {}) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const p of list) if (p.plot_id !== undefined && p.plot_id !== null) byId.set(String(p.plot_id), p);
  // Match by the plot_id the API echoes back, falling back to the position in the request.
  return (id: string, position: number) => byId.get(id) ?? (byId.size ? undefined : list[position]);
}

async function analyze(recs: Claimed[]) {
  const features = recs.flatMap((r) =>
    r.parts.map((ring, i) => ({
      type: "Feature",
      properties: { plot_id: `${r.seq}.${i}` },
      geometry: { type: "Polygon", coordinates: [[...ring, ring[0]]] },
    })),
  );
  const fc = { type: "FeatureCollection", features };
  const [defo, prot] = await Promise.all([callApi("deforestation", fc), callApi("protected-area", fc)]);
  const defoOf = resultIndex(defo);
  const protOf = resultIndex(prot);
  const outcomes: Outcome[] = [];
  const missing: Claimed[] = [];
  let position = 0;
  for (const r of recs) {
    const d: Record<string, unknown>[] = [];
    const p: Record<string, unknown>[] = [];
    let complete = true;
    r.parts.forEach((_, i) => {
      const dd = defoOf(`${r.seq}.${i}`, position);
      const pp = protOf(`${r.seq}.${i}`, position);
      position += 1;
      if (!dd || !pp) complete = false;
      else {
        d.push(dd);
        p.push(pp);
      }
    });
    if (complete) outcomes.push(combine(r, d, p));
    else missing.push(r);
  }
  return { outcomes, missing };
}

const RISK_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };
const PA_RANK: Record<string, number> = { non_compliant: 3, indicative: 2, compliant: 1 };

/** One verdict per feature: the worst risk of its polygons, their loss added up. */
function combine(r: Claimed, defoProps: Record<string, unknown>[], paProps: Record<string, unknown>[]): Outcome {
  const defs = defoProps.map(deforestationFrom);
  const pas = paProps.map(protectedAreaFrom);
  let deforestation: DeforestationResult = defs[0];
  if (defs.length > 1) {
    const total = r.parts.reduce((s, ring) => s + ringAreaHa(ring), 0) || 1;
    const worst = defs.reduce((w, x) => ((RISK_RANK[x.riskLevel.toLowerCase()] ?? 0) > (RISK_RANK[w.riskLevel.toLowerCase()] ?? 0) ? x : w), defs[0]);
    const sum = (k: "gfw" | "jrc" | "sbtn") => {
      const ha = defs.reduce((s, x) => s + x[k].ha, 0);
      return { ha, pct: (ha / total) * 100 };
    };
    deforestation = { riskLevel: worst.riskLevel, gfw: sum("gfw"), jrc: sum("jrc"), sbtn: sum("sbtn") };
  }
  const worstPa = pas.reduce((w, x) => ((PA_RANK[x.status] ?? 0) > (PA_RANK[w.status] ?? 0) ? x : w), pas[0]);
  const protectedArea: ProtectedAreaResult = { status: worstPa.status, categories: [...new Set(pas.flatMap((x) => x.categories))] };
  // Same rule as the workspace: forest loss risk "High", or a protected-area overlap.
  const nonCompliant = deforestation.riskLevel.toLowerCase() === "high" || protectedArea.status === "non_compliant" || protectedArea.status === "indicative";
  return {
    seq: r.seq,
    status: nonCompliant ? "non_compliant" : "compliant",
    risk: deforestation.riskLevel.toLowerCase(),
    lossHa: Math.max(deforestation.gfw.ha, deforestation.jrc.ha, deforestation.sbtn.ha),
    wdpaStatus: protectedArea.status,
    result: { deforestation, protectedArea },
  };
}

/* -------------------------------------------------------------------------- */
/*  Saving                                                                    */
/* -------------------------------------------------------------------------- */

const rangeCache = new Map<string, { at: number; ranges: { no: number; seqFrom: number; seqTo: number }[] }>();

async function batchRanges(datasetId: string) {
  const hit = rangeCache.get(datasetId);
  if (hit && Date.now() - hit.at < 60_000) return hit.ranges;
  const r = await getPool().query<{ batch_no: number; seq_from: number; seq_to: number }>(
    "SELECT batch_no, seq_from, seq_to FROM enterprise_batches WHERE dataset_id = $1 ORDER BY seq_from",
    [datasetId],
  );
  const ranges = r.rows.map((b) => ({ no: b.batch_no, seqFrom: b.seq_from, seqTo: b.seq_to }));
  rangeCache.set(datasetId, { at: Date.now(), ranges });
  if (rangeCache.size > 200) rangeCache.delete(rangeCache.keys().next().value!);
  return ranges;
}

/** Adds finished plots to the dataset's and batches' counters (in the caller's transaction). */
async function addCounts(client: PoolClient, datasetId: string, rows: { seq: number; status: string }[]) {
  if (!rows.length) return;
  const ranges = await batchRanges(datasetId);
  const total = { compliant: 0, non_compliant: 0, failed: 0 };
  const perBatch = new Map<number, typeof total>();
  for (const r of rows) {
    const k = r.status as keyof typeof total;
    if (!(k in total)) continue;
    total[k] += 1;
    const at = batchIndexOf(ranges, r.seq);
    if (at < 0) continue;
    const no = ranges[at].no;
    const b = perBatch.get(no) ?? { compliant: 0, non_compliant: 0, failed: 0 };
    b[k] += 1;
    perBatch.set(no, b);
  }
  const set = "compliant_count = compliant_count + $2, non_compliant_count = non_compliant_count + $3, failed_count = failed_count + $4";
  await client.query(`UPDATE enterprise_datasets SET ${set}, updated_at = now() WHERE id = $1`, [datasetId, total.compliant, total.non_compliant, total.failed]);
  for (const [no, b] of perBatch) {
    await client.query(`UPDATE enterprise_batches SET ${set} WHERE dataset_id = $1 AND batch_no = $5`, [datasetId, b.compliant, b.non_compliant, b.failed, no]);
  }
}

async function saveOutcomes(datasetId: string, token: string, outcomes: Outcome[]) {
  if (!outcomes.length) return;
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const rows = outcomes.map((o) => ({ seq: o.seq, status: o.status, risk: o.risk, loss_ha: o.lossHa, wdpa_status: o.wdpaStatus, result: o.result }));
    const saved = await client.query<{ seq: number; status: string }>(
      `UPDATE enterprise_records r SET status = x.status, deforestation_risk = x.risk, loss_ha = x.loss_ha, wdpa_status = x.wdpa_status,
              result = x.result, error = NULL, analyzed_at = now(), claimed_at = NULL, claim_token = NULL, next_attempt_at = NULL
         FROM jsonb_to_recordset($3::jsonb) AS x (seq int, status text, risk text, loss_ha float8, wdpa_status text, result jsonb)
        WHERE r.dataset_id = $1 AND r.seq = x.seq AND r.claim_token = $2 AND r.status = 'running'
       RETURNING r.seq, r.status`,
      [datasetId, token, JSON.stringify(rows)],
    );
    await addCounts(client, datasetId, saved.rows);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** A counted attempt: back in the queue after a growing delay, or failed after the last attempt. */
async function retryOrFail(datasetId: string, token: string, recs: Claimed[], message: string) {
  const cfg = settings();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const r = await client.query<{ seq: number; status: string }>(
      `UPDATE enterprise_records SET
              status = CASE WHEN attempts >= $4 THEN 'failed' ELSE 'pending' END,
              error = $5, claimed_at = NULL, claim_token = NULL,
              next_attempt_at = CASE WHEN attempts >= $4 THEN NULL
                                     ELSE now() + make_interval(secs => $6::float8 * power(2, LEAST(attempts, 10) - 1)) END,
              analyzed_at = CASE WHEN attempts >= $4 THEN now() ELSE NULL END
        WHERE dataset_id = $1 AND seq = ANY($2::int[]) AND claim_token = $3 AND status = 'running'
       RETURNING seq, status`,
      [datasetId, recs.map((x) => x.seq), token, cfg.maxAttempts, message.slice(0, 300), cfg.retryDelaySec],
    );
    await addCounts(client, datasetId, r.rows.filter((x) => x.status === "failed"));
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Not the plots' fault (service down): back in the queue without using an attempt. */
async function requeue(datasetId: string, token: string, recs: Claimed[], delayMs: number) {
  await getPool().query(
    `UPDATE enterprise_records SET status = 'pending', attempts = GREATEST(0, attempts - 1), claimed_at = NULL, claim_token = NULL,
            next_attempt_at = now() + make_interval(secs => $4::float8)
      WHERE dataset_id = $1 AND seq = ANY($2::int[]) AND claim_token = $3 AND status = 'running'`,
    [datasetId, recs.map((x) => x.seq), token, Math.max(0, delayMs) / 1000],
  );
}

async function finishIfDone(datasetId: string) {
  await getPool().query(
    `UPDATE enterprise_datasets SET status = 'done', analysis_done_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'analyzing'
        AND NOT EXISTS (SELECT 1 FROM enterprise_records WHERE dataset_id = $1 AND status IN ('pending', 'running'))`,
    [datasetId],
  );
}
