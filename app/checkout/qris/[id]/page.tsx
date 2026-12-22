import { notFound, redirect } from "next/navigation";
import QrisPayment from "@/components/QrisPayment";
import { getSession } from "@/lib/server/session";
import { qrisPaymentView } from "@/lib/server/billing";
import { BillingError } from "@/lib/server/paypal";

export const dynamic = "force-dynamic";

/** The QRIS code of one purchase (only its owner sees it), and whether it is paid. */
export default async function QrisPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  if (!session) redirect(`/login?next=${encodeURIComponent(`/checkout/qris/${id}`)}`);
  let view;
  try {
    view = await qrisPaymentView(session.uid, id, { image: true });
  } catch (e) {
    if (e instanceof BillingError && e.status === 404) notFound();
    throw e;
  }
  return <QrisPayment initial={view} />;
}
