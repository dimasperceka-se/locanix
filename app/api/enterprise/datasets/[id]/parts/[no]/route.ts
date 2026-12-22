import { downloadResponse, partDownload } from "@/lib/server/enterprise/exports";
import { failure, requireSession } from "@/lib/server/enterprise/http";
import { EnterpriseError } from "@/lib/server/enterprise/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One part as a GeoJSON FeatureCollection: the geolocation of one EUIS statement. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string; no: string }> }) {
  try {
    const session = await requireSession(req);
    const { id, no } = await ctx.params;
    const n = Number(no);
    if (!Number.isSafeInteger(n) || n < 1) throw new EnterpriseError("Part not found.", 404);
    return downloadResponse(await partDownload(session.uid, id, n));
  } catch (e) {
    return failure(e);
  }
}
