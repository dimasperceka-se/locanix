import { qrisWebhook } from "@/lib/server/billing";
import { BillingError } from "@/lib/server/paypal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A reachability check, for registering this URL with QRIS Interactive. */
export async function GET() {
  return Response.json({ ok: true });
}

/**
 * QRIS Interactive's payment notification: JSON with the invoice number and
 * qris_status "success". It is not signed, so it never unlocks anything by itself:
 * it only makes the server ask QRIS for that invoice's status (at most every 15
 * seconds per code). The answer is the same for every invoice, known or not.
 */
export async function POST(req: Request) {
  const raw = await req.text().catch(() => "");
  if (raw.length > 16_384) return Response.json({ ok: false }, { status: 413 });
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
  } catch {
    body = Object.fromEntries(new URLSearchParams(raw));
  }
  const invoice = String(body.invoice ?? body.qris_invoiceid ?? "").trim();
  const status = String(body.qris_status ?? "").trim().toLowerCase();
  if (!/^\d{1,20}$/.test(invoice)) return Response.json({ ok: true });
  try {
    await qrisWebhook(invoice, status);
    return Response.json({ ok: true });
  } catch (e) {
    console.error("[qris] webhook handling failed:", e instanceof BillingError ? e.message : ((e as Error)?.message ?? String(e)));
    return Response.json({ ok: false }, { status: 503 });
  }
}
