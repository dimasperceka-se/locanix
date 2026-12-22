import { chooseSplit, datasetDetail, deleteDataset, retryFailed, startAnalysis } from "@/lib/server/enterprise/datasets";
import { failure, readJson, requireSession } from "@/lib/server/enterprise/http";
import { EnterpriseError } from "@/lib/server/enterprise/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Ctx) {
  try {
    const session = await requireSession(req);
    return Response.json(await datasetDetail(session.uid, (await ctx.params).id));
  } catch (e) {
    return failure(e);
  }
}

/** { action: "split", rule: "bytes" | "records" } | { action: "start" } | { action: "retry" } */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const session = await requireSession(req, true);
    const { id } = await ctx.params;
    const body = await readJson(req);
    if (body.action === "split") return Response.json(await chooseSplit(session.uid, id, body.rule));
    if (body.action === "start") return Response.json(await startAnalysis(session.uid, id));
    if (body.action === "retry") return Response.json(await retryFailed(session.uid, id));
    throw new EnterpriseError("Unknown action.");
  } catch (e) {
    return failure(e);
  }
}

export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const session = await requireSession(req, true);
    await deleteDataset(session.uid, (await ctx.params).id);
    return Response.json({ deleted: true });
  } catch (e) {
    return failure(e);
  }
}
