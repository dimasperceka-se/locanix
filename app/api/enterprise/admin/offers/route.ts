import { createOffer, listOffers, withdrawOffer } from "@/lib/server/enterprise/offers";
import { failure, readJson, requireAdmin } from "@/lib/server/enterprise/http";
import { EnterpriseError } from "@/lib/server/enterprise/store";
import { qrisConfigured, qrisMaxAmount } from "@/lib/server/qris";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* Administrators only (ADMIN_EMAILS): Enterprise offers, which customers pay with QRIS in Billing. */

export async function GET(req: Request) {
  try {
    await requireAdmin(req);
    return Response.json({ offers: await listOffers(), maxIdr: qrisMaxAmount(), qris: qrisConfigured() });
  } catch (e) {
    return failure(e);
  }
}

/** { action: "create", email, priceIdr, quotaHa?, months, note? } | { action: "withdraw", id } */
export async function POST(req: Request) {
  try {
    const admin = await requireAdmin(req, true);
    const body = await readJson(req);
    if (body.action === "create") return Response.json({ offer: await createOffer(body, admin.email) });
    if (body.action === "withdraw") return Response.json({ offer: await withdrawOffer(body.id) });
    throw new EnterpriseError("Unknown action.");
  } catch (e) {
    return failure(e);
  }
}
