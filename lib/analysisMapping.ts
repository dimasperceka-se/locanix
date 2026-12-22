import type { DeforestationResult, ProtectedAreaResult } from "./geo";

/**
 * Reading one feature's properties from the analysis API (deforestation and
 * protected-area endpoints). Used by the workspace in the browser and by the
 * enterprise worker on the server, so both show the same numbers.
 */

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function deforestationFrom(d: Record<string, unknown>): DeforestationResult {
  const oc = obj(d.overall_compliance);
  const gfw = obj(d.gfw_loss);
  const jrc = obj(d.jrc_loss);
  const sbtn = obj(d.sbtn_loss);
  return {
    riskLevel: cap(String(oc.overall_risk ?? d.risk_level ?? "Unknown")),
    gfw: { ha: num(gfw.gfw_loss_area ?? d.gfw_loss_area_ha), pct: num(gfw.gfw_loss_percent ?? d.gfw_loss_percent) },
    jrc: { ha: num(jrc.jrc_loss_area ?? d.jrc_loss_area_ha), pct: num(jrc.jrc_loss_percent ?? d.jrc_loss_percent) },
    sbtn: { ha: num(sbtn.sbtn_loss_area ?? d.sbtn_loss_area_ha), pct: num(sbtn.sbtn_loss_percent ?? d.sbtn_loss_percent) },
  };
}

export function protectedAreaFrom(pa: Record<string, unknown>): ProtectedAreaResult {
  return {
    status: String(pa.wdpa_status ?? "unknown"),
    categories: Array.isArray(pa.wdpa_categories) ? (pa.wdpa_categories as unknown[]).map(String) : [],
  };
}
