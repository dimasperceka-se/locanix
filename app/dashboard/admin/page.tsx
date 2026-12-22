import { notFound } from "next/navigation";
import AdminPlans from "@/components/enterprise/AdminPlans";
import AdminOffers from "@/components/enterprise/AdminOffers";
import { getSession } from "@/lib/server/session";
import { findById } from "@/lib/server/userStore";
import { isAdmin } from "@/lib/server/enterprise/plans";

export const dynamic = "force-dynamic";

/** Administrators only (ADMIN_EMAILS); everyone else gets a plain 404. */
export default async function AdminPage() {
  const session = await getSession();
  const user = session ? await findById(session.uid) : null;
  if (!user || !isAdmin(user.email)) notFound();
  return (
    <>
      <AdminPlans />
      <AdminOffers />
    </>
  );
}
