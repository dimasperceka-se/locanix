import { listRecords } from "@/lib/server/enterprise/datasets";
import { failure, requireSession } from "@/lib/server/enterprise/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** ?filter=all|compliant|non_compliant|failed|pending|invalid|repaired|warnings&batch=<no>&q=<name or plot id>&page=<n> */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const p = new URL(req.url).searchParams;
    return Response.json(await listRecords(session.uid, (await ctx.params).id, { filter: p.get("filter"), batch: p.get("batch"), q: p.get("q"), page: p.get("page") }));
  } catch (e) {
    return failure(e);
  }
}
