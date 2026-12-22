import { findById } from "@/lib/server/userStore";
import { enterprisePlanOf, isAdmin } from "@/lib/server/enterprise/plans";
import { ensureEnterpriseSchema, errorText, getPool, hasDatabase, settings, splitLimits } from "@/lib/server/enterprise/store";
import { failure, requireSession } from "@/lib/server/enterprise/http";
import { openOffersFor } from "@/lib/server/enterprise/offers";
import type { EnterpriseMe } from "@/lib/enterpriseShared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function hasDatasets(uid: string): Promise<boolean> {
  try {
    await ensureEnterpriseSchema();
    const r = await getPool().query<{ any: boolean }>("SELECT EXISTS (SELECT 1 FROM enterprise_datasets WHERE user_uid = $1) AS any", [uid]);
    return r.rows[0].any;
  } catch (e) {
    console.error("[enterprise] dataset lookup failed:", errorText(e));
    return false;
  }
}

/** The account's Enterprise plan (if any), whether it may manage plans, and the upload limits. */
export async function GET(req: Request) {
  try {
    const session = await requireSession(req);
    const user = await findById(session.uid);
    const database = hasDatabase();
    const cfg = settings();
    const me: EnterpriseMe = {
      database,
      plan: database ? await enterprisePlanOf(session.uid) : null,
      admin: isAdmin(user?.email),
      hasDatasets: database ? await hasDatasets(session.uid) : false,
      offers: database ? (await openOffersFor(session.uid)).length : 0,
      limits: { maxUploadBytes: cfg.maxUploadBytes, maxRecords: cfg.maxRecords, split: splitLimits() },
    };
    return Response.json(me);
  } catch (e) {
    return failure(e);
  }
}
