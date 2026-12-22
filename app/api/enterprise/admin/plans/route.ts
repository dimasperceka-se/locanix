import { grantPlan, listPlans, revokePlan } from "@/lib/server/enterprise/plans";
import { failure, readJson, requireAdmin } from "@/lib/server/enterprise/http";
import { EnterpriseError } from "@/lib/server/enterprise/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* Administrators only (ADMIN_EMAILS): Enterprise plans of all accounts. */

export async function GET(req: Request) {
  try {
    await requireAdmin(req);
    return Response.json({ plans: await listPlans() });
  } catch (e) {
    return failure(e);
  }
}

/** { action: "grant", email, quotaHa?, expiresOn?, note? } | { action: "revoke", id } */
export async function POST(req: Request) {
  try {
    const admin = await requireAdmin(req, true);
    const body = await readJson(req);
    if (body.action === "grant") return Response.json({ plan: await grantPlan(body, admin.email) });
    if (body.action === "revoke") return Response.json({ plan: await revokePlan(body.id) });
    throw new EnterpriseError("Unknown action.");
  } catch (e) {
    return failure(e);
  }
}
