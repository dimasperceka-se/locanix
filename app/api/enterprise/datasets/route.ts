import { createDataset, listDatasets } from "@/lib/server/enterprise/datasets";
import { failure, readJson, requireSession } from "@/lib/server/enterprise/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const session = await requireSession(req);
    return Response.json({ datasets: await listDatasets(session.uid) });
  } catch (e) {
    return failure(e);
  }
}

/** Starts an upload: { name?, fileName, fileBytes, lastModified? } → { id, chunkBytes }. */
export async function POST(req: Request) {
  try {
    const session = await requireSession(req, true);
    return Response.json(await createDataset(session.uid, await readJson(req)), { status: 201 });
  } catch (e) {
    return failure(e);
  }
}
