import { downloadResponse, partsZipDownload } from "@/lib/server/enterprise/exports";
import { failure, requireSession } from "@/lib/server/enterprise/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every part in one ZIP file, one GeoJSON file per part. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    return downloadResponse(await partsZipDownload(session.uid, (await ctx.params).id));
  } catch (e) {
    return failure(e);
  }
}
