import { appendChunk } from "@/lib/server/enterprise/datasets";
import { failure, readLimited, requireSession } from "@/lib/server/enterprise/http";
import { EnterpriseError, settings } from "@/lib/server/enterprise/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One piece of the file: PUT ?offset=<bytes the server has> with the raw bytes.
 * A 409 with code "offset_mismatch" means: ask GET /api/enterprise/datasets/<id>
 * for receivedBytes and continue from there.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req, true);
    const offset = Number(new URL(req.url).searchParams.get("offset"));
    if (!Number.isSafeInteger(offset) || offset < 0) throw new EnterpriseError("Invalid upload position.");
    const body = await readLimited(req, settings().chunkBytes);
    return Response.json(await appendChunk(session.uid, (await ctx.params).id, offset, body));
  } catch (e) {
    return failure(e);
  }
}
