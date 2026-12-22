import path from "node:path";
import { getPool, hasDatabase } from "../db";
import { dataDir } from "../dataDir";
import type { SplitLimits } from "../../enterpriseShared";

/**
 * PostgreSQL tables for enterprise plans and datasets (created on first use).
 *
 * - enterprise_plans: one row per plan granted to an account; quota_ha null = no limit.
 * - enterprise_usage: hectares counted per plan, one row per distinct plot boundary.
 * - enterprise_datasets: one upload, its progress and its split.
 * - enterprise_batches: the parts of a dataset, each a range of file positions (seq).
 * - enterprise_records: one row per feature of the file, with its analysis result.
 * - enterprise_offers: a price for one account's plan, paid with QRIS in Billing.
 * - enterprise_payments: one row per paid offer purchase, so a payment is applied once.
 */

export { getPool, hasDatabase };

let ready: Promise<void> | null = null;

export function ensureEnterpriseSchema(): Promise<void> {
  if (!ready) {
    ready = createSchema().catch((e) => {
      ready = null; // allow a later retry
      throw e;
    });
  }
  return ready;
}

/** Concurrent CREATE TABLE IF NOT EXISTS can collide in PostgreSQL, so creation holds an advisory lock. */
async function createSchema(): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('locanix_enterprise_schema'))");
    await client.query(SCHEMA);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const SCHEMA = `
        CREATE TABLE IF NOT EXISTS enterprise_plans (
          id          TEXT PRIMARY KEY,
          user_uid    TEXT NOT NULL,
          user_email  TEXT NOT NULL,
          quota_ha    DOUBLE PRECISION,
          used_ha     DOUBLE PRECISION NOT NULL DEFAULT 0,
          starts_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          expires_at  TIMESTAMPTZ,
          revoked_at  TIMESTAMPTZ,
          note        TEXT,
          granted_by  TEXT,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS enterprise_plans_user_idx ON enterprise_plans (user_uid);

        CREATE TABLE IF NOT EXISTS enterprise_usage (
          plan_id     TEXT NOT NULL REFERENCES enterprise_plans (id) ON DELETE CASCADE,
          plot_key    TEXT NOT NULL,
          area_ha     DOUBLE PRECISION NOT NULL,
          source      TEXT,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (plan_id, plot_key)
        );

        CREATE TABLE IF NOT EXISTS enterprise_datasets (
          id                   TEXT PRIMARY KEY,
          user_uid             TEXT NOT NULL,
          name                 TEXT NOT NULL,
          file_name            TEXT NOT NULL,
          file_bytes           BIGINT NOT NULL,
          file_modified        BIGINT,
          received_bytes       BIGINT NOT NULL DEFAULT 0,
          status               TEXT NOT NULL,
          error                TEXT,
          parsed_bytes         BIGINT NOT NULL DEFAULT 0,
          record_count         INTEGER NOT NULL DEFAULT 0,
          valid_count          INTEGER NOT NULL DEFAULT 0,
          euis_bytes           BIGINT NOT NULL DEFAULT 0,
          area_ha              DOUBLE PRECISION NOT NULL DEFAULT 0,
          split_reason         TEXT,
          split_rule           TEXT,
          split_previews       JSONB,
          split_limits         JSONB,
          plan_id              TEXT,
          compliant_count      INTEGER NOT NULL DEFAULT 0,
          non_compliant_count  INTEGER NOT NULL DEFAULT 0,
          failed_count         INTEGER NOT NULL DEFAULT 0,
          repaired_count       INTEGER NOT NULL DEFAULT 0,
          warning_count        INTEGER NOT NULL DEFAULT 0,
          analysis_started_at  TIMESTAMPTZ,
          analysis_done_at     TIMESTAMPTZ,
          created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS enterprise_datasets_user_idx ON enterprise_datasets (user_uid, created_at DESC);
        CREATE INDEX IF NOT EXISTS enterprise_datasets_status_idx ON enterprise_datasets (status);

        CREATE TABLE IF NOT EXISTS enterprise_batches (
          dataset_id           TEXT NOT NULL REFERENCES enterprise_datasets (id) ON DELETE CASCADE,
          batch_no             INTEGER NOT NULL,
          group_no             INTEGER NOT NULL,
          group_parts          INTEGER NOT NULL,
          seq_from             INTEGER NOT NULL,
          seq_to               INTEGER NOT NULL,
          record_count         INTEGER NOT NULL,
          bytes                BIGINT NOT NULL,
          area_ha              DOUBLE PRECISION NOT NULL,
          compliant_count      INTEGER NOT NULL DEFAULT 0,
          non_compliant_count  INTEGER NOT NULL DEFAULT 0,
          failed_count         INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (dataset_id, batch_no)
        );

        CREATE TABLE IF NOT EXISTS enterprise_records (
          dataset_id          TEXT NOT NULL REFERENCES enterprise_datasets (id) ON DELETE CASCADE,
          seq                 INTEGER NOT NULL,
          name                TEXT NOT NULL,
          plot_ref            TEXT,
          geom_type           TEXT,
          feature             TEXT,
          parts               TEXT,
          bytes               INTEGER NOT NULL,
          area_ha             DOUBLE PRECISION NOT NULL DEFAULT 0,
          plot_key            TEXT,
          valid               BOOLEAN NOT NULL,
          issues              JSONB NOT NULL DEFAULT '[]'::jsonb,
          warnings            JSONB NOT NULL DEFAULT '[]'::jsonb,
          repairs             JSONB NOT NULL DEFAULT '[]'::jsonb,
          status              TEXT NOT NULL,
          attempts            INTEGER NOT NULL DEFAULT 0,
          claimed_at          TIMESTAMPTZ,
          claim_token         TEXT,
          next_attempt_at     TIMESTAMPTZ,
          deforestation_risk  TEXT,
          loss_ha             DOUBLE PRECISION,
          wdpa_status         TEXT,
          result              JSONB,
          error               TEXT,
          analyzed_at         TIMESTAMPTZ,
          PRIMARY KEY (dataset_id, seq)
        );
        CREATE INDEX IF NOT EXISTS enterprise_records_status_idx ON enterprise_records (dataset_id, status, seq);
        CREATE INDEX IF NOT EXISTS enterprise_records_running_idx ON enterprise_records (claimed_at) WHERE status = 'running';

        CREATE TABLE IF NOT EXISTS enterprise_offers (
          id            TEXT PRIMARY KEY,
          user_uid      TEXT NOT NULL,
          user_email    TEXT NOT NULL,
          price_idr     BIGINT NOT NULL,
          quota_ha      DOUBLE PRECISION,
          months        INTEGER NOT NULL,
          note          TEXT,
          status        TEXT NOT NULL DEFAULT 'open',
          created_by    TEXT,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          paid_at       TIMESTAMPTZ,
          withdrawn_at  TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS enterprise_offers_user_idx ON enterprise_offers (user_uid, status);

        CREATE TABLE IF NOT EXISTS enterprise_payments (
          purchase_id  TEXT PRIMARY KEY,
          offer_id     TEXT NOT NULL REFERENCES enterprise_offers (id),
          plan_id      TEXT NOT NULL,
          user_uid     TEXT NOT NULL,
          amount_idr   BIGINT NOT NULL,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        -- Added with the GeoJSON checks and repairs (lib/geojson), for tables made before.
        ALTER TABLE enterprise_datasets ADD COLUMN IF NOT EXISTS repaired_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE enterprise_datasets ADD COLUMN IF NOT EXISTS warning_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE enterprise_records ADD COLUMN IF NOT EXISTS warnings JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE enterprise_records ADD COLUMN IF NOT EXISTS repairs JSONB NOT NULL DEFAULT '[]'::jsonb;
`;

/* -------------------------------------------------------------------------- */
/*  Settings                                                                  */
/* -------------------------------------------------------------------------- */

const int = (name: string, fallback: number, min: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
};

/** EUIS: 25 MB of geolocation GeoJSON per statement; and parts of at most 1,000 plots. */
export const splitLimits = (): SplitLimits => ({
  maxBytes: int("ENTERPRISE_SPLIT_MAX_BYTES", 25_000_000, 1_000, 1_000_000_000),
  maxRecords: int("ENTERPRISE_SPLIT_MAX_RECORDS", 1000, 1, 1_000_000),
});

export const settings = () => ({
  maxUploadBytes: int("ENTERPRISE_MAX_UPLOAD_MB", 1024, 1, 100_000) * 1_000_000,
  chunkBytes: int("ENTERPRISE_UPLOAD_CHUNK_BYTES", 4 * 1024 * 1024, 1024, 64 * 1024 * 1024),
  maxRecords: int("ENTERPRISE_MAX_RECORDS", 1_000_000, 1, 10_000_000),
  analysisChunk: int("ENTERPRISE_ANALYSIS_CHUNK", 20, 1, 500),
  concurrency: int("ENTERPRISE_ANALYSIS_CONCURRENCY", 2, 1, 16),
  timeoutMs: int("ENTERPRISE_ANALYSIS_TIMEOUT_SEC", 300, 5, 3600) * 1000,
  retryDelaySec: int("ENTERPRISE_RETRY_DELAY_SEC", 30, 0, 86_400),
  maxAttempts: int("ENTERPRISE_MAX_ATTEMPTS", 5, 1, 50),
  idleMs: int("ENTERPRISE_WORKER_IDLE_MS", 3000, 100, 600_000),
  /** Datasets a user may have uploading or being checked at the same time. */
  maxOpenDatasets: int("ENTERPRISE_MAX_OPEN_DATASETS", 3, 1, 100),
  analysisBase: (process.env.ENTERPRISE_ANALYSIS_API_BASE || process.env.ANALYSIS_API_BASE || "https://global-compliance-system.com").replace(/\/+$/, ""),
});

export const datasetDir = (id: string) => dataDir("enterprise", id.replace(/[^a-f0-9-]/g, ""));
export const uploadFile = (id: string) => path.join(datasetDir(id), "upload.geojson");

export const isUuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);

/** pg errors (e.g. ECONNREFUSED) often have an empty message. */
export const errorText = (e: unknown) => (e as { code?: string })?.code || (e as Error)?.message || String(e);

export class EnterpriseError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}
