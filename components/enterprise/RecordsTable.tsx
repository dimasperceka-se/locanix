"use client";

import { useEffect, useState } from "react";
import { ui } from "@/components/workspace/ui";
import { enterpriseApi } from "@/lib/enterpriseClient";
import { RECORD_BADGE, RECORD_LABEL, formatCount, formatHa, type RecordFilter, type RecordPage, type RecordView } from "@/lib/enterpriseShared";

const COLS = "grid grid-cols-[64px_1.6fr_0.8fr_0.8fr_56px_1fr_2fr] items-start gap-3";

export type FilterCounts = {
  all: number;
  compliant: number;
  nonCompliant: number;
  failed: number;
  pending: number;
  invalid: number;
  repaired: number;
  warnings: number;
};

/** What the analysis found, or why the plot could not be used. */
function details(r: RecordView): string {
  if (r.status === "invalid") return r.issues.join(" · ");
  if (r.status === "failed") return r.error ?? "The analysis service did not answer.";
  if (r.status !== "compliant" && r.status !== "non_compliant") return "";
  const parts: string[] = [];
  if (r.risk) parts.push(`Deforestation risk: ${r.risk}`);
  if (r.lossHa !== null && r.lossHa > 0) parts.push(`forest loss ${formatHa(r.lossHa)}`);
  if (r.wdpaStatus) parts.push(`protected areas: ${r.wdpaStatus.replaceAll("_", " ")}${r.wdpaCategories.length ? ` (${r.wdpaCategories.join(", ")})` : ""}`);
  return parts.join(" · ");
}

export default function RecordsTable({
  datasetId,
  counts,
  parts,
  version,
  initialFilter = "all",
}: {
  datasetId: string;
  counts: FilterCounts;
  /** Number of parts, for the part filter (0: no parts yet). */
  parts: number;
  /** Changes whenever the results change, to reload the page shown. */
  version: string;
  initialFilter?: RecordFilter;
}) {
  const [filter, setFilter] = useState<RecordFilter>(initialFilter);
  const [part, setPart] = useState("");
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<RecordPage | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const t = window.setTimeout(() => {
      setQuery(text.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(t);
  }, [text]);

  useEffect(() => {
    let live = true;
    const params = new URLSearchParams({ filter, page: String(page) });
    if (part) params.set("batch", part);
    if (query) params.set("q", query);
    enterpriseApi<RecordPage>(`/api/enterprise/datasets/${datasetId}/records?${params}`).then((r) => {
      if (!live) return;
      if (r.ok) {
        setData(r.data);
        setError("");
      } else setError(r.error);
    });
    return () => {
      live = false;
    };
  }, [datasetId, filter, part, query, page, version]);

  const chips: { id: RecordFilter; label: string; n: number }[] = [
    { id: "all", label: "All", n: counts.all },
    { id: "compliant", label: "Compliant", n: counts.compliant },
    { id: "non_compliant", label: "Non-Compliant", n: counts.nonCompliant },
    { id: "failed", label: "Analysis failed", n: counts.failed },
    { id: "pending", label: "Not analyzed", n: counts.pending },
    { id: "invalid", label: "Invalid", n: counts.invalid },
    { id: "repaired", label: "Repaired", n: counts.repaired },
    { id: "warnings", label: "Warnings", n: counts.warnings },
  ];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const first = data && data.total ? (data.page - 1) * data.pageSize + 1 : 0;
  const last = data ? Math.min(data.total, data.page * data.pageSize) : 0;

  return (
    <section aria-labelledby="plots-heading" className={`${ui.card} overflow-hidden`}>
      <div className="flex flex-col gap-3.5 border-b border-line-soft px-4.5 py-4">
        <h2 id="plots-heading" className="m-0 font-display text-[20px] font-semibold">
          Plots
        </h2>
        <div role="group" aria-label="Show plots" className="flex flex-wrap gap-2">
          {chips
            .filter((c) => c.id === "all" || c.n > 0 || c.id === filter)
            .map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={filter === c.id}
                className={ui.chip(filter === c.id)}
                onClick={() => {
                  setFilter(c.id);
                  setPage(1);
                }}
              >
                {c.label} · {formatCount(c.n)}
              </button>
            ))}
        </div>
        <div className="flex flex-wrap gap-3">
          <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-[12px] font-semibold text-muted">
            Search
            <input
              type="search"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Plot name or plot ID"
              className="min-h-10 rounded-xl border border-line-strong bg-white px-3 text-[14px] font-normal text-ink outline-none focus:border-ink"
            />
          </label>
          {parts > 1 && (
            <label className="flex flex-col gap-1 text-[12px] font-semibold text-muted">
              Part
              <select
                value={part}
                onChange={(e) => {
                  setPart(e.target.value);
                  setPage(1);
                }}
                className="min-h-10 rounded-xl border border-line-strong bg-white px-3 text-[14px] font-normal text-ink"
              >
                <option value="">All parts</option>
                {Array.from({ length: parts }, (_, i) => (
                  <option key={i + 1} value={String(i + 1)}>
                    Part {i + 1}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>

      {error && (
        <p role="alert" className="m-0 border-b border-line-soft bg-[#FDF1EF] px-4.5 py-3 text-[14px] text-[#7A1F14]">
          {error}
        </p>
      )}

      <div className="overflow-x-auto">
        <div className="min-w-[900px]" role="table" aria-label="Plots in this dataset">
          <div role="row" className={`${COLS} px-4.5 py-3 font-mono text-[11px] tracking-[0.06em] text-muted uppercase`}>
            <span role="columnheader">#</span>
            <span role="columnheader">Plot</span>
            <span role="columnheader">Type</span>
            <span role="columnheader">Area</span>
            <span role="columnheader">Part</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">Details</span>
          </div>
          {data?.records.map((r) => (
            <div role="row" key={r.seq} className={`${COLS} border-t border-[#F0EFEA] px-4.5 py-3 text-[14px]`}>
              <span role="cell" className="font-mono text-[12px] text-muted">
                {formatCount(r.seq + 1)}
              </span>
              <span role="cell" className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate font-semibold" title={r.name}>
                  {r.name}
                </span>
                {r.plotRef && <span className="truncate font-mono text-[12px] text-muted">{r.plotRef}</span>}
              </span>
              <span role="cell" className="text-[13px] text-ink-soft">
                {r.geomType ?? "—"}
              </span>
              <span role="cell" className="font-mono text-[13px]">
                {r.status === "invalid" ? "—" : formatHa(r.areaHa)}
              </span>
              <span role="cell" className="text-[13px] text-ink-soft">
                {r.batchNo ?? "—"}
              </span>
              <span role="cell">
                <span className={`${ui.badge} ${RECORD_BADGE[r.status]}`}>{RECORD_LABEL[r.status]}</span>
              </span>
              <span role="cell" className="flex flex-col gap-1 text-[13px] leading-[1.5] text-ink-soft">
                {details(r) && <span>{details(r)}</span>}
                {r.repairs.length > 0 && (
                  <span className="text-[12px] text-clear-ink">
                    <strong className="font-semibold">Repaired:</strong> {r.repairs.join(" · ")}
                  </span>
                )}
                {r.warnings.length > 0 && (
                  <span className="text-[12px] text-review-ink">
                    <strong className="font-semibold">Check:</strong> {r.warnings.join(" · ")}
                  </span>
                )}
              </span>
            </div>
          ))}
          {data && !data.records.length && (
            <p className="m-0 border-t border-[#F0EFEA] px-4.5 py-8 text-center text-[14px] text-muted">No plots match.</p>
          )}
          {!data && !error && <p className="m-0 border-t border-[#F0EFEA] px-4.5 py-8 text-center text-[14px] text-muted">Loading plots…</p>}
        </div>
      </div>

      {data && data.total > data.pageSize && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-soft px-4.5 py-3 text-[13px] text-ink-soft">
          <span>
            {formatCount(first)}–{formatCount(last)} of {formatCount(data.total)}
          </span>
          <span className="flex gap-2">
            <button type="button" className={ui.btnOutline} disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              ← Previous
            </button>
            <button type="button" className={ui.btnOutline} disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))}>
              Next →
            </button>
          </span>
        </div>
      )}
    </section>
  );
}
