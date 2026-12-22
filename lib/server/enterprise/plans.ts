import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { BilledPlot } from "../billingStore";
import { findByEmail } from "../userStore";
import type { AdminPlanView, EnterprisePlanView } from "../../enterpriseShared";
import { EnterpriseError, ensureEnterpriseSchema, errorText, getPool, hasDatabase } from "./store";

/**
 * The Enterprise plan: granted to an account by an administrator after a sales
 * agreement (there is no self-service price). It covers large dataset uploads and
 * the regular workspace analysis, up to its hectare quota (or without a limit).
 * Re-analyzing a plot boundary the plan already counted is free.
 */

export type PlanRow = {
  id: string;
  user_uid: string;
  user_email: string;
  quota_ha: number | null;
  used_ha: number;
  starts_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  note: string | null;
  granted_by: string | null;
  created_at: Date;
};

const ACTIVE = "revoked_at IS NULL AND starts_at <= now() AND (expires_at IS NULL OR expires_at > now())";

export async function activePlan(uid: string, client?: PoolClient, lock = false): Promise<PlanRow | null> {
  if (!hasDatabase()) return null;
  await ensureEnterpriseSchema();
  const r = await (client ?? getPool()).query<PlanRow>(
    `SELECT * FROM enterprise_plans WHERE user_uid = $1 AND ${ACTIVE} ORDER BY created_at DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`,
    [uid],
  );
  return r.rows[0] ?? null;
}

export const planView = (p: PlanRow): EnterprisePlanView => ({
  id: p.id,
  quotaHa: p.quota_ha,
  usedHa: p.used_ha,
  startsAt: p.starts_at.getTime(),
  expiresAt: p.expires_at ? p.expires_at.getTime() : null,
});

/** The account's active Enterprise plan; null without one, without a database, or when it is unreachable. */
export async function enterprisePlanOf(uid: string): Promise<EnterprisePlanView | null> {
  try {
    const p = await activePlan(uid);
    return p ? planView(p) : null;
  } catch (e) {
    console.error("[enterprise] plan lookup failed:", errorText(e));
    return null;
  }
}

/** Administrators: ADMIN_EMAILS, comma-separated addresses or "@domain" entries. */
export function isAdmin(email: string | null | undefined): boolean {
  const e = (email ?? "").trim().toLowerCase();
  if (!e) return false;
  return (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => (entry.startsWith("@") ? e.endsWith(entry) : e === entry));
}

/**
 * Workspace analysis on the Enterprise plan. Returns false (no plan, quota used up,
 * no database) so the regular billing decides instead. With `commit`, new plots
 * are counted against the plan.
 */
export async function enterpriseCovers(uid: string, plots: BilledPlot[], commit: boolean): Promise<boolean> {
  if (!hasDatabase() || !plots.length) return false;
  await ensureEnterpriseSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const plan = await activePlan(uid, client, true);
    if (!plan) {
      await client.query("ROLLBACK");
      return false;
    }
    const known = await client.query<{ plot_key: string }>(
      "SELECT plot_key FROM enterprise_usage WHERE plan_id = $1 AND plot_key = ANY($2::text[])",
      [plan.id, plots.map((p) => p.key)],
    );
    const seen = new Set(known.rows.map((r) => r.plot_key));
    const fresh = plots.filter((p) => !seen.has(p.key));
    const add = fresh.reduce((s, p) => s + p.areaHa, 0);
    if (plan.quota_ha !== null && plan.used_ha + add > plan.quota_ha + 1e-8) {
      await client.query("ROLLBACK");
      return false;
    }
    if (commit && fresh.length) {
      await client.query(
        `INSERT INTO enterprise_usage (plan_id, plot_key, area_ha, source)
         SELECT $1, k, a, 'workspace' FROM unnest($2::text[], $3::float8[]) AS t (k, a)
         ON CONFLICT DO NOTHING`,
        [plan.id, fresh.map((p) => p.key), fresh.map((p) => p.areaHa)],
      );
      await client.query("UPDATE enterprise_plans SET used_ha = used_ha + $2 WHERE id = $1", [plan.id, add]);
    }
    await client.query(commit ? "COMMIT" : "ROLLBACK");
    return true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* -------------------------------------------------------------------------- */
/*  Administration                                                            */
/* -------------------------------------------------------------------------- */


function adminView(p: PlanRow): AdminPlanView {
  const now = Date.now();
  const state = p.revoked_at
    ? "revoked"
    : p.expires_at && p.expires_at.getTime() <= now
      ? "expired"
      : p.starts_at.getTime() > now
        ? "scheduled"
        : "active";
  return {
    ...planView(p),
    email: p.user_email,
    state,
    revokedAt: p.revoked_at ? p.revoked_at.getTime() : null,
    note: p.note ?? "",
    grantedBy: p.granted_by ?? "",
    createdAt: p.created_at.getTime(),
  };
}

export async function listPlans(): Promise<AdminPlanView[]> {
  await ensureEnterpriseSchema();
  const r = await getPool().query<PlanRow>("SELECT * FROM enterprise_plans ORDER BY created_at DESC LIMIT 500");
  return r.rows.map(adminView);
}

export function readQuota(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n <= 0 || n > 100_000_000) throw new EnterpriseError("Enter a hectare quota above 0, or leave it empty for no limit.");
  return n;
}

/** "YYYY-MM-DD" → the end of that day (UTC); empty → no end date. */
function readExpiry(v: unknown): Date | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new EnterpriseError("Enter the end date as YYYY-MM-DD.");
  const d = new Date(`${v}T23:59:59.999Z`);
  if (!Number.isFinite(d.getTime())) throw new EnterpriseError("Enter a valid end date.");
  if (d.getTime() <= Date.now()) throw new EnterpriseError("The end date must be in the future.");
  return d;
}

/**
 * Grants the plan, or updates the quota, end date and note of the account's active
 * plan (usage so far is kept).
 */
export async function grantPlan(input: { email?: unknown; quotaHa?: unknown; expiresOn?: unknown; note?: unknown }, grantedBy: string): Promise<AdminPlanView> {
  await ensureEnterpriseSchema();
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!email) throw new EnterpriseError("Enter the account's email address.");
  const user = await findByEmail(email);
  if (!user) throw new EnterpriseError("No Locanix account uses this email address. The customer must register first.", 404);
  const quota = readQuota(input.quotaHa);
  const expires = readExpiry(input.expiresOn);
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 300) : "";

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const current = await activePlan(user.id, client, true);
    let row: PlanRow;
    if (current) {
      if (quota !== null && quota + 1e-8 < current.used_ha) {
        throw new EnterpriseError(`This account already used ${current.used_ha.toFixed(2)} ha. Set a quota of at least that much.`);
      }
      row = (
        await client.query<PlanRow>(
          "UPDATE enterprise_plans SET quota_ha = $2, expires_at = $3, note = $4, granted_by = $5, user_email = $6 WHERE id = $1 RETURNING *",
          [current.id, quota, expires, note || null, grantedBy, user.email],
        )
      ).rows[0];
    } else {
      row = (
        await client.query<PlanRow>(
          `INSERT INTO enterprise_plans (id, user_uid, user_email, quota_ha, expires_at, note, granted_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [randomUUID(), user.id, user.email, quota, expires, note || null, grantedBy],
        )
      ).rows[0];
    }
    await client.query("COMMIT");
    return adminView(row);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function revokePlan(id: unknown): Promise<AdminPlanView> {
  await ensureEnterpriseSchema();
  if (typeof id !== "string" || !id) throw new EnterpriseError("Plan not found.", 404);
  const r = await getPool().query<PlanRow>("UPDATE enterprise_plans SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING *", [id]);
  if (!r.rows[0]) throw new EnterpriseError("Plan not found or already revoked.", 404);
  return adminView(r.rows[0]);
}
