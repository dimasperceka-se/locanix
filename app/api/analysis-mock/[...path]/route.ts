/**
 * A stand-in for the analysis API, for local runs and e2e tests. It exists only
 * with ANALYSIS_MOCK=1 outside production; point the enterprise worker at it with
 * ENTERPRISE_ANALYSIS_API_BASE=http://localhost:<port>/api/analysis-mock.
 *
 * Like the real service it takes a multipart "file" with a GeoJSON FeatureCollection
 * of single-ring polygons. Its answers depend only on where a plot lies:
 * - deforestation: risk "high" (30% loss) north of the equator, otherwise "low";
 * - protected-area: "non_compliant" (IUCN II) at longitude 120 or more;
 * - a plot at longitude -170 or less makes the whole request fail (HTTP 500).
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const enabled = () => process.env.ANALYSIS_MOCK === "1" && process.env.NODE_ENV !== "production";

type Feature = { properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: number[][][] } };

function centroid(ring: number[][]): [number, number] {
  const pts = ring.slice(0, -1);
  const n = pts.length || 1;
  return [pts.reduce((s, p) => s + p[0], 0) / n, pts.reduce((s, p) => s + p[1], 0) / n];
}

function areaHa(ring: number[][]): number {
  // Small plots: planar shoelace on metres around the centroid is close enough for a mock.
  const [, lat0] = centroid(ring);
  const k = 111_320;
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = [ring[i][0] * k * Math.cos((lat0 * Math.PI) / 180), ring[i][1] * k];
    const [x2, y2] = [ring[i + 1][0] * k * Math.cos((lat0 * Math.PI) / 180), ring[i + 1][1] * k];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2 / 10_000;
}

export async function POST(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  if (!enabled()) return new Response("Not found", { status: 404 });
  const type = (await ctx.params).path.join("/");
  if (type !== "api/v1/deforestation" && type !== "api/v1/protected-area") return Response.json({ detail: "Not Found" }, { status: 404 });

  let features: Feature[];
  try {
    const file = (await req.formData()).get("file");
    if (!(file instanceof Blob)) return Response.json({ detail: "file is required" }, { status: 422 });
    const fc = JSON.parse(await file.text());
    if (fc?.type !== "FeatureCollection" || !Array.isArray(fc.features)) throw new Error();
    features = fc.features;
  } catch {
    return Response.json({ detail: "Invalid GeoJSON" }, { status: 422 });
  }
  if (features.some((f) => f.geometry?.type !== "Polygon" || f.geometry.coordinates?.length !== 1)) {
    return Response.json({ detail: "Only single-ring polygons are supported" }, { status: 422 });
  }
  if (features.some((f) => centroid(f.geometry!.coordinates![0])[0] <= -170)) {
    return Response.json({ detail: "Internal Server Error" }, { status: 500 });
  }

  const out = features.map((f) => {
    const ring = f.geometry!.coordinates![0];
    const [lon, lat] = centroid(ring);
    const ha = areaHa(ring);
    const props: Record<string, unknown> = { plot_id: f.properties?.plot_id, total_area_hectares: ha };
    if (type === "api/v1/deforestation") {
      const high = lat > 0;
      const loss = high ? ha * 0.3 : 0;
      const pct = high ? 30 : 0;
      const stat = (prefix: string) => ({ [`${prefix}_loss_area`]: loss, [`${prefix}_loss_percent`]: pct, [`${prefix}_loss_stat`]: high ? "Loss detected" : "No loss" });
      Object.assign(props, {
        gfw_loss: stat("gfw"),
        jrc_loss: stat("jrc"),
        sbtn_loss: stat("sbtn"),
        overall_compliance: { overall_risk: high ? "high" : "low", compliance_status: high ? "non_compliant" : "compliant" },
      });
    } else {
      const hit = lon >= 120;
      Object.assign(props, { wdpa_status: hit ? "non_compliant" : "compliant", wdpa_categories: hit ? ["II"] : [] });
    }
    return { type: "Feature", properties: props, geometry: f.geometry };
  });
  return Response.json({ status: "success", data: { type: "FeatureCollection", features: out } });
}
