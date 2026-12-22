import { downloadResponse, resultsCsvDownload } from "@/lib/server/enterprise/exports";
import { failure, requireSession } from "@/lib/server/enterprise/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every plot of the dataset with its checks and analysis result, as CSV. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    return downloadResponse(await resultsCsvDownload(session.uid, (await ctx.params).id));
  } catch (e) {
    return failure(e);
  }
}
