"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ui } from "@/components/workspace/ui";
import { useConsentGate } from "@/components/ConsentGate";
import RecordsTable from "@/components/enterprise/RecordsTable";
import { enterpriseApi, uploads, useUploads, type UploadState } from "@/lib/enterpriseClient";
import {
  DATASET_BADGE,
  DATASET_LABEL,
  analysisPercent,
  formatBytes,
  formatCount,
  formatDateTime,
  formatHa,
  type BatchView,
  type DatasetDetail,
  type SplitPreview,
} from "@/lib/enterpriseShared";

const WORKING = new Set(["queued", "parsing", "analyzing"]);
const PART_COLS = "grid grid-cols-[1.5fr_0.7fr_0.8fr_0.9fr_1.5fr_96px] items-center gap-3";
const PARTS_SHOWN = 50;

const alertBox = "m-0 rounded-xl border border-[#F2C9C2] bg-[#FDF1EF] px-4 py-3 text-[14px] text-[#7A1F14]";
const warnBox = "m-0 rounded-xl border border-[#EBD9A6] bg-review-bg px-4 py-3 text-[14px] leading-[1.55] text-review-ink";

function Bar({ percent, label }: { percent: number; label: string }) {
  const p = Math.max(0, Math.min(100, percent));
  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuenow={p}
      aria-valuemin={0}
      aria-valuemax={100}
      className="block h-2 w-full overflow-hidden rounded-full bg-[#ECEBE5]"
    >
      <span className="block h-full bg-accent transition-[width]" style={{ width: `${p}%` }} />
    </span>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-line-soft bg-canvas px-4 py-3">
      <span className="font-mono text-[11px] tracking-[0.06em] text-muted uppercase">{label}</span>
      <strong className="font-display text-[22px] font-semibold tracking-[-0.01em]">{value}</strong>
      {note && <span className="text-[12px] text-muted">{note}</span>}
    </div>
  );
}

const ruleName = (rule: "bytes" | "records") => (rule === "bytes" ? "size" : "number of plots");
const plural = (n: number, word: string) => `${formatCount(n)} ${word}${n === 1 ? "" : "s"}`;

function splitText(d: DatasetDetail): string {
  const { maxBytes, maxRecords } = d.limits;
  const size = formatBytes(d.euisBytes);
  const parts = plural(d.batchCount, "part");
  switch (d.splitReason) {
    case "none":
      return `All ${formatCount(d.validCount)} valid plots fit in one EUIS statement: ${size} of GeoJSON, within the limits of ${formatBytes(maxBytes)} and ${formatCount(maxRecords)} plots.`;
    case "bytes":
      return `The valid plots make ${size} of GeoJSON, more than the ${formatBytes(maxBytes)} one EUIS statement accepts, so they were split by size into ${parts}.`;
    case "records":
      return `There are ${formatCount(d.validCount)} valid plots, more than ${formatCount(maxRecords)} per statement, so they were split into ${parts} of up to ${formatCount(maxRecords)} plots.`;
    case "both":
      return `The valid plots are over both limits: ${size} of GeoJSON (limit ${formatBytes(maxBytes)}) and ${formatCount(d.validCount)} plots (limit ${formatCount(maxRecords)} per statement). ${
        d.splitRule === "bytes" || d.splitRule === "records" ? `They are split by ${ruleName(d.splitRule)} into ${parts}.` : "Choose how to split them."
      }`;
    default:
      return "";
  }
}

/** The upload of a dataset whose file did not fully arrive: continue it with the same file. */
function UploadPanel({ d, upload, onStarted }: { d: DatasetDetail; upload: UploadState | undefined; onStarted: () => void }) {
  const [error, setError] = useState("");
  const active = upload?.state === "uploading";
  const sent = active ? upload.sent : d.receivedBytes;
  const percent = d.fileBytes ? Math.floor((sent / d.fileBytes) * 100) : 0;

  const resume = (file: File | undefined) => {
    setError("");
    if (!file) return;
    const same = file.name === d.fileName && file.size === d.fileBytes && (d.fileModified === null || file.lastModified === d.fileModified);
    if (!same) {
      setError(`Choose the same file: ${d.fileName} (${formatBytes(d.fileBytes)}), unchanged since the upload started.`);
      return;
    }
    uploads.start(d.id, file, d.receivedBytes, d.chunkBytes);
    onStarted();
  };

  return (
    <section aria-label="Upload" className={`${ui.card} flex flex-col gap-3 p-6`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <strong className="text-[16px]">{active ? "Uploading…" : "The upload stopped before the whole file arrived"}</strong>
        <span className="font-mono text-[13px] text-ink-soft">
          {formatBytes(sent)} of {formatBytes(d.fileBytes)} · {percent}%
        </span>
      </div>
      <Bar percent={percent} label="Upload progress" />
      {active ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-[13px] text-muted">You can open other workspace pages; keep this browser tab open until the upload finishes.</span>
          <button type="button" className={ui.btnOutline} onClick={() => uploads.stop(d.id)}>
            Pause upload
          </button>
        </div>
      ) : (
        <>
          {upload?.state === "error" && <p className={alertBox}>{upload.error}</p>}
          <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
            Choose {d.fileName} again to continue where it stopped
            <input
              type="file"
              accept=".geojson,.json,application/geo+json,application/json"
              onChange={(e) => resume(e.target.files?.[0])}
              className="min-h-11 rounded-xl border border-dashed border-line-strong bg-canvas px-3 py-2 text-[14px] font-normal file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-ink file:px-3.5 file:py-1.5 file:text-[13px] file:font-semibold file:text-paper"
            />
          </label>
          {error && (
            <p role="alert" className={alertBox}>
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function SplitChoice({ d, preview, busy, onChoose }: { d: DatasetDetail; preview: SplitPreview; busy: boolean; onChoose: (rule: "bytes" | "records") => void }) {
  const chosen = d.splitRule === preview.rule;
  const { maxBytes, maxRecords } = d.limits;
  return (
    <div className={`flex flex-col gap-3 rounded-2xl border bg-white p-5 ${chosen ? "border-ink shadow-[0_0_0_1px_var(--color-ink)]" : "border-line"}`}>
      <span className={ui.eyebrow}>{preview.rule === "bytes" ? `By size · up to ${formatBytes(maxBytes)} per part` : `By number of plots · up to ${formatCount(maxRecords)} per part`}</span>
      <strong className="font-display text-[24px] font-semibold tracking-[-0.01em]">{plural(preview.batches, "part")}</strong>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[14px] leading-[1.5] text-ink-soft">
        <li>
          Largest part: {formatBytes(preview.largestBytes)}, {plural(preview.largestRecords, "plot")}
        </li>
        {preview.rule === "records" && (
          <li>
            {preview.resplitGroups
              ? `${plural(preview.resplitGroups, "group")} of ${formatCount(maxRecords)} plots went over ${formatBytes(maxBytes)} and ${preview.resplitGroups === 1 ? "is" : "are"} split again by size, so no part is too large for EUIS.`
              : `Every group of ${formatCount(maxRecords)} plots stays under ${formatBytes(maxBytes)}.`}
          </li>
        )}
        {preview.rule === "bytes" && preview.overRecordLimit > 0 && (
          <li className="text-review-ink">
            {plural(preview.overRecordLimit, "part")} {preview.overRecordLimit === 1 ? "has" : "have"} more than {formatCount(maxRecords)} plots. EUIS accepts at most 1,000
            producers per commodity in one statement: choose this only if those plots belong to fewer producers.
          </li>
        )}
      </ul>
      <button type="button" className={chosen ? ui.btnOutline : ui.btnDark} disabled={busy || chosen} onClick={() => onChoose(preview.rule)}>
        {chosen ? "Chosen" : `Split by ${ruleName(preview.rule)}`}
      </button>
    </div>
  );
}

function PartsTable({ d, analyzed }: { d: DatasetDetail; analyzed: boolean }) {
  const [all, setAll] = useState(false);
  // Pieces of a group of plots that was split again are numbered from 1 within the group.
  const pieces = useMemo(() => {
    const seen = new Map<number, number>();
    return d.batches.map((b) => {
      const n = (seen.get(b.groupNo) ?? 0) + 1;
      seen.set(b.groupNo, n);
      return n;
    });
  }, [d.batches]);
  const shown = all ? d.batches : d.batches.slice(0, PARTS_SHOWN);
  return (
    <section aria-labelledby="parts-heading" className={`${ui.card} overflow-hidden`}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line-soft px-4.5 py-4">
        <div className="flex flex-col gap-1">
          <h2 id="parts-heading" className="m-0 font-display text-[20px] font-semibold">
            Parts for EUIS
          </h2>
          <span className="text-[13px] text-muted">Each part is the geolocation of one Due Diligence Statement.</span>
        </div>
        {d.batches.length > 1 && (
          <a href={`/api/enterprise/datasets/${d.id}/parts`} download className={ui.btnOutline}>
            Download all parts (ZIP)
          </a>
        )}
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-[820px]">
          <div className={`${PART_COLS} px-4.5 py-3 font-mono text-[11px] tracking-[0.06em] text-muted uppercase`}>
            <span>Part</span>
            <span>Plots</span>
            <span>GeoJSON</span>
            <span>Area</span>
            <span>{analyzed ? "Results" : ""}</span>
            <span className="sr-only">Download</span>
          </div>
          {shown.map((b, i) => (
            <div key={b.no} className={`${PART_COLS} border-t border-[#F0EFEA] px-4.5 py-3 text-[14px]`}>
              <span className="flex flex-col gap-0.5">
                <span className="font-semibold">
                  Part {formatCount(b.no)} <span className="font-normal text-muted">of {formatCount(d.batches.length)}</span>
                </span>
                {b.groupParts > 1 && (
                  <span className="text-[12px] text-muted">
                    Group {formatCount(b.groupNo)}, piece {pieces[i]} of {b.groupParts}
                  </span>
                )}
              </span>
              <span className={`font-mono text-[13px] ${b.records > d.limits.maxRecords ? "font-semibold text-review-ink" : ""}`}>{formatCount(b.records)}</span>
              <span className="font-mono text-[13px]">{formatBytes(b.bytes)}</span>
              <span className="font-mono text-[13px]">{formatHa(b.areaHa)}</span>
              <span className="text-[13px] text-ink-soft">
                {analyzed &&
                  `${formatCount(b.compliant)} compliant · ${formatCount(b.nonCompliant)} non-compliant${b.failed ? ` · ${formatCount(b.failed)} failed` : ""}`}
              </span>
              <a
                href={`/api/enterprise/datasets/${d.id}/parts/${b.no}`}
                download
                aria-label={`Download part ${b.no} as GeoJSON`}
                className="justify-self-end text-[13px] font-semibold text-ink no-underline hover:text-accent-deep"
              >
                GeoJSON ↓
              </a>
            </div>
          ))}
        </div>
      </div>
      {d.batches.length > PARTS_SHOWN && (
        <div className="border-t border-line-soft px-4.5 py-3">
          <button type="button" className={ui.btnOutline} onClick={() => setAll((v) => !v)}>
            {all ? `Show the first ${PARTS_SHOWN} parts` : `Show all ${formatCount(d.batches.length)} parts`}
          </button>
        </div>
      )}
    </section>
  );
}

export default function DatasetPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const upload = useUploads().find((u) => u.id === id);
  const { ensureConsent, consentModal } = useConsentGate();
  const [d, setD] = useState<DatasetDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await enterpriseApi<DatasetDetail>(`/api/enterprise/datasets/${id}`);
    if (r.ok) {
      setD(r.data);
      setLoadError("");
    } else setLoadError(r.error);
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const polling = !!d && (WORKING.has(d.status) || (d.status === "uploading" && upload?.state === "uploading"));
  useEffect(() => {
    if (!polling) return;
    const t = window.setInterval(() => void load(), 2500);
    return () => window.clearInterval(t);
  }, [polling, load]);

  useEffect(() => {
    if (upload?.state === "done") void load();
  }, [upload?.state, load]);

  const act = async (name: string, body: Record<string, unknown>) => {
    setBusy(name);
    setActionError("");
    const r = await enterpriseApi<DatasetDetail>(`/api/enterprise/datasets/${id}`, "POST", body);
    if (r.ok) setD(r.data);
    else setActionError(r.error);
    setBusy(null);
  };

  const start = async () => {
    if (!(await ensureConsent())) return;
    await act("start", { action: "start" });
  };

  const remove = async () => {
    if (!d || !window.confirm(`Delete "${d.name}" with its plots and results? Hectares already counted on your plan stay counted.`)) return;
    uploads.stop(id);
    setBusy("delete");
    const r = await enterpriseApi(`/api/enterprise/datasets/${id}`, "DELETE");
    if (r.ok) {
      uploads.clear(id);
      router.push("/dashboard/enterprise");
      return;
    }
    setActionError(r.error);
    setBusy(null);
  };

  if (!d) {
    return (
      <>
        <Link href="/dashboard/enterprise" className="text-[14px] font-semibold text-ink no-underline hover:text-accent-deep">
          ← Enterprise datasets
        </Link>
        {loadError ? (
          <p role="alert" className={alertBox}>
            {loadError}
          </p>
        ) : (
          <p className="m-0 text-[14px] text-muted">Loading…</p>
        )}
      </>
    );
  }

  const checked = !["uploading", "queued", "parsing"].includes(d.status) && d.recordCount > 0;
  const analyzed = d.status === "analyzing" || d.status === "done";
  const percent = analysisPercent(d);
  const version = `${d.status}:${d.splitRule}:${d.counts.compliant}:${d.counts.nonCompliant}:${d.counts.failed}:${d.updatedAt}`;

  return (
    <>
      {consentModal}
      <Link href="/dashboard/enterprise" className="text-[14px] font-semibold text-ink no-underline hover:text-accent-deep">
        ← Enterprise datasets
      </Link>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className={ui.eyebrow}>
            Dataset · {d.fileName} · {formatBytes(d.fileBytes)}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className={`${ui.h1} break-words`}>{d.name}</h1>
            <span className={`${ui.badge} ${DATASET_BADGE[d.status]}`}>{DATASET_LABEL[d.status]}</span>
          </div>
          <span className="text-[13px] text-muted">Uploaded {formatDateTime(d.createdAt)}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {checked && (
            <a href={`/api/enterprise/datasets/${d.id}/results`} download className={ui.btnOutline}>
              Download results (CSV)
            </a>
          )}
          <button type="button" className={ui.btnOutline} disabled={busy !== null} onClick={remove}>
            {busy === "delete" ? "Deleting…" : "Delete"}
          </button>
        </div>
      </div>

      {(actionError || loadError) && (
        <p role="alert" className={alertBox}>
          {actionError || loadError}
        </p>
      )}

      {d.status === "uploading" && <UploadPanel d={d} upload={upload} onStarted={() => void load()} />}

      {(d.status === "queued" || d.status === "parsing") && (
        <section aria-label="Checking" className={`${ui.card} flex flex-col gap-3 p-6`}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <strong className="text-[16px]">{d.status === "queued" ? "Waiting to check the file…" : "Checking every plot…"}</strong>
            {d.status === "parsing" && (
              <span className="font-mono text-[13px] text-ink-soft">{d.fileBytes ? Math.floor((d.parsedBytes / d.fileBytes) * 100) : 0}% of the file read</span>
            )}
          </div>
          <Bar percent={d.status === "parsing" && d.fileBytes ? (d.parsedBytes / d.fileBytes) * 100 : 0} label="Checking progress" />
          <span className="text-[13px] text-muted">
            Locanix reads the file on the server, checks each geometry the way EUIS does, and measures the GeoJSON size of the valid plots. You can leave
            this page.
          </span>
        </section>
      )}

      {d.status === "failed" && (
        <section aria-label="Problem" className={`${ui.card} flex flex-col gap-2 p-6`}>
          <strong className="text-[16px]">This file could not be used</strong>
          <p className="m-0 text-[14px] leading-[1.55] text-ink-soft">{d.error ?? "The file could not be read."}</p>
          <p className="m-0 text-[13px] text-muted">Fix the file and upload it again as a new dataset.</p>
        </section>
      )}

      {checked && (
        <section aria-label="Summary" className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Plots in file" value={formatCount(d.recordCount)} note={d.repairedCount ? `${formatCount(d.repairedCount)} repaired by Locanix` : undefined} />
          <Stat label="Valid" value={formatCount(d.validCount)} />
          <Stat label="Invalid" value={formatCount(d.invalidCount)} note={d.invalidCount ? "Left out of the parts" : undefined} />
          <Stat label="Area" value={formatHa(d.areaHa)} note="Valid plots" />
          <Stat label="GeoJSON" value={formatBytes(d.euisBytes)} note="Valid plots, minified" />
          <Stat label="Parts" value={d.batchCount ? formatCount(d.batchCount) : "—"} />
        </section>
      )}

      {checked && d.validCount > 0 && (
        <section aria-labelledby="split-heading" className={`${ui.card} flex flex-col gap-4 p-6`}>
          <h2 id="split-heading" className="m-0 font-display text-[20px] font-semibold">
            Split for EUIS
          </h2>
          <p className="m-0 max-w-[900px] text-[14px] leading-[1.6] text-ink-soft">{splitText(d)}</p>
          <p className="m-0 max-w-[900px] text-[13px] leading-[1.6] text-muted">
            The parts hold the plots as Locanix checked them: with the repairs listed under Plots, and boundaries running counter-clockwise as
            GeoJSON asks. Coordinates stay as uploaded; EUIS keeps 6 decimals of them.
          </p>
          {d.previews && (d.status === "awaiting_choice" || d.status === "ready") && (
            <div className="grid gap-4 md:grid-cols-2">
              {d.previews.map((p) => (
                <SplitChoice key={p.rule} d={d} preview={p} busy={busy !== null} onChoose={(rule) => void act("split", { action: "split", rule })} />
              ))}
            </div>
          )}
          {d.splitRule === "bytes" && d.batches.some((b) => b.records > d.limits.maxRecords) && (
            <p className={warnBox}>
              Some parts have more than {formatCount(d.limits.maxRecords)} plots. EUIS accepts at most 1,000 producers per commodity in one statement.
            </p>
          )}
        </section>
      )}

      {d.status === "ready" && d.quota && (
        <section aria-labelledby="analysis-heading" className={`${ui.card} flex flex-col gap-4 p-6`}>
          <h2 id="analysis-heading" className="m-0 font-display text-[20px] font-semibold">
            Analysis
          </h2>
          <p className="m-0 max-w-[900px] text-[14px] leading-[1.6] text-ink-soft">
            Analyzing checks every valid plot for forest loss after 31 December 2020 and for overlap with protected areas. It counts{" "}
            <strong className="text-ink">{formatHa(d.quota.neededHa)}</strong> against your Enterprise plan
            {d.quota.remainingHa === null ? " (no hectare limit)" : `, which has ${formatHa(d.quota.remainingHa)} left`}. Plots your plan already
            counted are not counted again.
          </p>
          {!d.quota.ok && <p className={warnBox}>Your plan does not have enough hectares left for this dataset. Ask your Locanix contact to extend it.</p>}
          <div>
            <button type="button" className={ui.btnDark} disabled={busy !== null || !d.quota.ok} onClick={start}>
              {busy === "start" ? "Starting…" : `Analyze ${plural(d.validCount, "plot")}`}
            </button>
          </div>
        </section>
      )}

      {analyzed && (
        <section aria-label="Analysis progress" className={`${ui.card} flex flex-col gap-3 p-6`}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <strong className="text-[16px]">
              {d.status === "done" ? `Analysis finished${d.analysisDoneAt ? ` on ${formatDateTime(d.analysisDoneAt)}` : ""}` : "Analyzing in the background…"}
            </strong>
            <span className="font-mono text-[13px] text-ink-soft">{percent}%</span>
          </div>
          <Bar percent={percent} label="Analysis progress" />
          <div className="flex flex-wrap gap-2 text-[13px]">
            <span className={`${ui.badge} bg-clear-bg text-clear-ink`}>{formatCount(d.counts.compliant)} compliant</span>
            <span className={`${ui.badge} bg-review-bg text-review-ink`}>{formatCount(d.counts.nonCompliant)} non-compliant</span>
            {d.counts.failed > 0 && <span className={`${ui.badge} bg-[#FDF1EF] text-[#7A1F14]`}>{formatCount(d.counts.failed)} failed</span>}
            {d.counts.pending > 0 && <span className={`${ui.badge} bg-[#ECEBE5] text-[#3A403C]`}>{formatCount(d.counts.pending)} waiting</span>}
          </div>
          {d.counts.failed > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[13px] text-muted">The analysis service could not check some plots. Retrying does not count their hectares again.</span>
              <button type="button" className={ui.btnOutline} disabled={busy !== null} onClick={() => void act("retry", { action: "retry" })}>
                {busy === "retry" ? "Retrying…" : `Retry ${plural(d.counts.failed, "failed plot")}`}
              </button>
            </div>
          )}
        </section>
      )}

      {d.batches.length > 0 && <PartsTable d={d} analyzed={analyzed} />}

      {d.recordCount > 0 && checked && (
        <RecordsTable
          datasetId={d.id}
          parts={d.batches.length}
          version={version}
          initialFilter={d.status === "failed" ? "invalid" : "all"}
          counts={{
            all: d.recordCount,
            compliant: d.counts.compliant,
            nonCompliant: d.counts.nonCompliant,
            failed: d.counts.failed,
            pending: d.counts.pending,
            invalid: d.invalidCount,
            repaired: d.repairedCount,
            warnings: d.warningCount,
          }}
        />
      )}
    </>
  );
}
