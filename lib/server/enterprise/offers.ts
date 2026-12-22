import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { findByEmail } from "../userStore";
import { QRIS_MIN_AMOUNT, qrisMaxAmount, rupiah } from "../qris";
import type { AdminOfferView, OfferView } from "../../enterpriseShared";
import { activePlan, readQuota } from "./plans";
import { EnterpriseError, ensureEnterpriseSchema, errorText, getPool, hasDatabase } from "./store";

/**
 * Enterprise offers: an administrator prices the plan for one account (rupiah,
 * hectares, months) and the customer pays it in Billing with QRIS. A payment adds the
 * offer's hectares and months to the account's active plan, or starts a plan with
 * them. QRIS takes at most Rp10.000.000 in one payment; a larger contract is granted
 * directly (plans.ts) once the bank transfer has arrived.
 */

type OfferRow = {
  id: string;
  user_uid: string;
  user_email: string;
  price_idr: string;
  quota_ha: number | null;
  months: number;
  note: string | null;
  status: "open" | "paid" | "withdrawn";
  created_by: string | null;
  created_at: Date;
  paid_at: Date | null;
  withdrawn_at: Date | null;
};

const offerView = (o: OfferRow): OfferView => ({
  id: o.id,
  priceIdr: Number(o.price_idr),
  quotaHa: o.quota_ha,
  months: o.months,
  note: o.note ?? "",
  createdAt: o.created_at.getTime(),
});

const adminView = (o: OfferRow): AdminOfferView => ({
  ...offerView(o),
  email: o.user_email,
  status: o.status,
  createdBy: o.created_by ?? "",
  paidAt: o.paid_at ? o.paid_at.getTime() : null,
});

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

function readPrice(v: unknown): number {
  // "9500000", "9.500.000" and "Rp 9.500.000" all mean the same.
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/[^\d]/g, "") || NaN);
  if (!Number.isSafeInteger(n) || n < QRIS_MIN_AMOUNT) throw new EnterpriseError(`Enter a price in rupiah of at least ${rupiah(QRIS_MIN_AMOUNT)}.`);
  if (n > qrisMaxAmount()) {
    throw new EnterpriseError(
      `QRIS takes at most ${rupiah(qrisMaxAmount())} in one payment. For a larger contract, grant the plan directly after the bank transfer.`,
    );
  }
  return n;
}

function readMonths(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 60) throw new EnterpriseError("Enter the plan length in whole months, from 1 to 60.");
  return n;
}

export async function listOffers(): Promise<AdminOfferView[]> {
  await ensureEnterpriseSchema();
  const r = await getPool().query<OfferRow>("SELECT * FROM enterprise_offers ORDER BY created_at DESC LIMIT 500");
  return r.rows.map(adminView);
}

export async function createOffer(
  input: { email?: unknown; priceIdr?: unknown; quotaHa?: unknown; months?: unknown; note?: unknown },
  createdBy: string,
): Promise<AdminOfferView> {
  await ensureEnterpriseSchema();
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!email) throw new EnterpriseError("Enter the account's email address.");
  const user = await findByEmail(email);
  if (!user) throw new EnterpriseError("No Locanix account uses this email address. The customer must register first.", 404);
  const price = readPrice(input.priceIdr);
  const quota = readQuota(input.quotaHa);
  const months = readMonths(input.months);
  const note = typeof input.note === "string" ? input.note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300) : "";
  const r = await getPool().query<OfferRow>(
    `INSERT INTO enterprise_offers (id, user_uid, user_email, price_idr, quota_ha, months, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [randomUUID(), user.id, user.email, price, quota, months, note || null, createdBy],
  );
  return adminView(r.rows[0]);
}

export async function withdrawOffer(id: unknown): Promise<AdminOfferView> {
  await ensureEnterpriseSchema();
  if (typeof id !== "string" || !id) throw new EnterpriseError("Offer not found.", 404);
  const r = await getPool().query<OfferRow>(
    "UPDATE enterprise_offers SET status = 'withdrawn', withdrawn_at = now() WHERE id = $1 AND status = 'open' RETURNING *",
    [id],
  );
  if (!r.rows[0]) throw new EnterpriseError("Only an open offer can be withdrawn.", 409);
  return adminView(r.rows[0]);
}

/** The account's open offers; empty without a database or when it is unreachable. */
export async function openOffersFor(uid: string): Promise<OfferView[]> {
  if (!hasDatabase()) return [];
  try {
    await ensureEnterpriseSchema();
    const r = await getPool().query<OfferRow>("SELECT * FROM enterprise_offers WHERE user_uid = $1 AND status = 'open' ORDER BY created_at DESC", [uid]);
    return r.rows.map(offerView);
  } catch (e) {
    console.error("[enterprise] offer lookup failed:", errorText(e));
    return [];
  }
}

/** An open offer of this account, about to be paid. */
export async function offerForCheckout(uid: string, id: string): Promise<OfferView> {
  if (!hasDatabase()) throw new EnterpriseError("Enterprise offers are not available on this server.", 503);
  await ensureEnterpriseSchema();
  const r = await getPool().query<OfferRow>("SELECT * FROM enterprise_offers WHERE id = $1 AND user_uid = $2", [id, uid]);
  const offer = r.rows[0];
  if (!offer) throw new EnterpriseError("Offer not found.", 404);
  if (offer.status !== "open") throw new EnterpriseError(offer.status === "paid" ? "This offer is already paid." : "This offer was withdrawn.", 409);
  return offerView(offer);
}

/**
 * Applies a paid purchase of an offer, once per purchase: adds the offer's hectares
 * and months to the active plan (a plan without limit or end stays so), or starts a
 * plan with them. A withdrawn offer that was paid anyway is still honoured.
 */
export async function activateOfferPayment(p: { offerId: string; purchaseId: string; amountIdr: number }): Promise<void> {
  await ensureEnterpriseSchema();
  await inTransaction(async (client) => {
    const offer = (await client.query<OfferRow>("SELECT * FROM enterprise_offers WHERE id = $1 FOR UPDATE", [p.offerId])).rows[0];
    if (!offer) throw new Error(`offer ${p.offerId} not found`);
    const applied = await client.query("SELECT 1 FROM enterprise_payments WHERE purchase_id = $1", [p.purchaseId]);
    if (applied.rowCount) return;
    if (offer.status === "paid") console.warn(`[enterprise] offer ${offer.id} was paid again (purchase ${p.purchaseId}); extending the plan again`);
    const current = await activePlan(offer.user_uid, client, true);
    let planId: string;
    if (current) {
      planId = current.id;
      await client.query(
        `UPDATE enterprise_plans
            SET quota_ha = CASE WHEN quota_ha IS NULL OR $2::float8 IS NULL THEN NULL ELSE quota_ha + $2::float8 END,
                expires_at = CASE WHEN expires_at IS NULL THEN NULL ELSE expires_at + make_interval(months => $3::int) END
          WHERE id = $1`,
        [current.id, offer.quota_ha, offer.months],
      );
    } else {
      planId = randomUUID();
      await client.query(
        `INSERT INTO enterprise_plans (id, user_uid, user_email, quota_ha, expires_at, note, granted_by)
         VALUES ($1, $2, $3, $4, now() + make_interval(months => $5::int), $6, 'QRIS payment')`,
        [planId, offer.user_uid, offer.user_email, offer.quota_ha, offer.months, offer.note],
      );
    }
    await client.query("INSERT INTO enterprise_payments (purchase_id, offer_id, plan_id, user_uid, amount_idr) VALUES ($1, $2, $3, $4, $5)", [
      p.purchaseId,
      offer.id,
      planId,
      offer.user_uid,
      p.amountIdr,
    ]);
    await client.query("UPDATE enterprise_offers SET status = 'paid', paid_at = COALESCE(paid_at, now()) WHERE id = $1", [offer.id]);
  });
}
