"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ui } from "@/components/workspace/ui";
import { useConsentGate } from "@/components/ConsentGate";
import { enterpriseApi, uploads, useEnterpriseMe, useUploads, type UploadState } from "@/lib/enterpriseClient";
import {
  DATASET_BADGE,
  DATASET_LABEL,
  analysisPercent,
  formatBytes,
  formatCount,
  formatDateTime,
  planLine,
  type DatasetSummary,
} from "@/lib/enterpriseShared";

const COLS = "grid grid-cols-[1.7fr_0.8fr_0.9fr_1.3fr_0.9fr_70px] items-center gap-3";
const WORKING = new Set(["queued", "parsing", "analyzing"]);

function Bar({ percent }: { percent: number }) {
  return (
    <span className="block h-1.5 w-full overflow-hidden rounded-full bg-[#ECEBE5]">
      <span className="block h-full bg-accent transition-[width]" style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
    </span>
  );
}

/** What the server (or this tab's upload) is doing with the dataset, in a few words. */
function progressOf(d: DatasetSummary, upload: UploadState | undefined): { text: string; percent: number | null } {
  switch (d.status) {
    case "uploading": {
      if (upload?.state === "uploading") {
        const p = upload.total ? Math.floor((upload.sent / upload.total) * 100) : 0;
        return { text: `Uploading ${p}%`, percent: p };
      }
      const p = d.fileBytes ? Math.floor((d.receivedBytes / d.fileBytes) * 100) : 0;
      return { text: `Upload stopped at ${p}%`, percent: p };
    }
    case "queued":
      return { text: "Waiting to be checked", percent: null };
    case "parsing": {
      const p = d.fileBytes ? Math.floor((d.parsedBytes / d.fileBytes) * 100) : 0;
      return { text: `Checking ${p}%`, percent: p };
    }
    case "awaiting_choice":
      return { text: "Over both EUIS limits: choose a split", percent: null };
    case "ready":
      return { text: `${formatCount(d.batchCount)} part${d.batchCount === 1 ? "" : "s"}, ready to analyze`, percent: null };
    case "analyzing": {
      const p = analysisPercent(d);
      return { text: `Analyzing ${p}%`, percent: p };
    }
    case "done":
      return {
        text: `${formatCount(d.counts.compliant)} compliant · ${formatCount(d.counts.nonCompliant)} non-compliant${d.counts.failed ? ` · ${formatCount(d.counts.failed)} failed` : ""}`,
        percent: null,
      };
    case "failed":
      return { text: d.error ?? "The file could not be read.", percent: null };
  }
}

export default function EnterpriseDatasetsPage() {
  const router = useRouter();
  const me = useEnterpriseMe();
  const running = useUploads();
  const { ensureConsent, consentModal } = useConsentGate();
  const [datasets, setDatasets] = useState<DatasetSummary[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const r = await enterpriseApi<{ datasets: DatasetSummary[] }>("/api/enterprise/datasets");
    if (r.ok) {
      setDatasets(r.data.datasets);
      setLoadError("");
    } else setLoadError(r.error);
  }, []);

  useEffect(() => {
    if (me?.database) void load();
  }, [me?.database, load]);

  const uploadingHere = running.some((u) => u.state === "uploading");
  const working = !!datasets?.some((d) => WORKING.has(d.status)) || uploadingHere;
  useEffect(() => {
    if (!working) return;
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [working, load]);

  // An upload that just finished: show the server's new status.
  const finished = running.filter((u) => u.state === "done").map((u) => u.id).join(",");
  useEffect(() => {
    if (finished) void load();
  }, [finished, load]);

  const limits = me?.limits;

  const start = async () => {
    if (!file || busy) return;
    setError("");
    if (limits && file.size > limits.maxUploadBytes) {
      setError(`The file is larger than ${formatBytes(limits.maxUploadBytes)}. Split it into smaller files.`);
      return;
    }
    if (!(await ensureConsent())) return;
    setBusy(true);
    const r = await enterpriseApi<{ id: string; chunkBytes: number }>("/api/enterprise/datasets", "POST", {
      name: name.trim() || undefined,
      fileName: file.name,
      fileBytes: file.size,
      lastModified: file.lastModified,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    uploads.start(r.data.id, file, 0, r.data.chunkBytes);
    setFile(null);
    setName("");
    if (input.current) input.current.value = "";
    await load();
    router.push(`/dashboard/enterprise/${r.data.id}`);
  };

  if (me === null) {
    return (
      <>
        <Header />
        <p className="m-0 text-[14px] text-muted">Loading…</p>
      </>
    );
  }

  if (!me.database) {
    return (
      <>
        <Header />
        <section className={`${ui.card} flex flex-col gap-2 p-6`}>
          <strong className="text-[16px]">Enterprise datasets are not available on this server yet</strong>
          <p className="m-0 text-[14px] text-ink-soft">They need the PostgreSQL database. Ask the administrator to set DATABASE_URL.</p>
        </section>
      </>
    );
  }

  return (
    <>
      {consentModal}
      <Header planText={me.plan ? `Enterprise plan · ${planLine(me.plan)}` : undefined} />

      <p className="m-0 max-w-[900px] text-[14px] leading-[1.6] text-ink-soft">
        Upload one GeoJSON file with up to {formatCount(me.limits.maxRecords)} plots. Locanix checks every plot against the GeoJSON and EUIS
        rules on the server and repairs what it safely can (an unclosed boundary, repeated points, numbers written as text), then splits the
        valid plots into parts that each fit one EUIS Due Diligence Statement — at most {formatBytes(me.limits.split.maxBytes)} of GeoJSON and{" "}
        {formatCount(me.limits.split.maxRecords)} plots — and analyzes them in the background. You can leave this page while that runs.
      </p>

      {!me.plan ? (
        <section aria-label="Enterprise plan" className={`${ui.card} flex flex-wrap items-center justify-between gap-4 p-6`}>
          <div className="flex max-w-[640px] flex-col gap-1.5">
            <strong className="text-[16px]">{me.offers ? "Your Enterprise offer is ready" : "Large datasets need an Enterprise plan"}</strong>
            <span className="text-[14px] leading-[1.55] text-ink-soft">
              {me.offers
                ? "Pay it with QRIS in Billing: the plan starts as soon as the payment arrives."
                : "The Enterprise plan is set up per company, with a hectare allowance and a period. Contact us and we’ll prepare an offer."}
              {me.hasDatasets && " Datasets you uploaded earlier stay available below."}
            </span>
          </div>
          {me.offers ? (
            <Link href="/checkout#enterprise" className={ui.btnDark}>
              View offer in Billing
            </Link>
          ) : (
            <Link href="/contact" className={ui.btnDark}>
              Contact us
            </Link>
          )}
        </section>
      ) : (
        <section aria-labelledby="new-dataset" className={`${ui.card} flex flex-col gap-4 p-6`}>
          <h2 id="new-dataset" className="m-0 font-display text-[20px] font-semibold">
            New dataset
          </h2>
          <div className="grid gap-4 md:grid-cols-[1fr_1.4fr]">
            <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
              Name <span className="font-normal text-muted">(optional)</span>
              <input
                type="text"
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Suppliers 2026 Q4"
                className="min-h-11 rounded-xl border border-line-strong bg-white px-3.5 text-[15px] font-normal outline-none focus:border-ink"
              />
            </label>
            <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
              GeoJSON file
              <input
                ref={input}
                type="file"
                accept=".geojson,.json,application/geo+json,application/json"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError("");
                }}
                className="min-h-11 rounded-xl border border-dashed border-line-strong bg-canvas px-3 py-2 text-[14px] font-normal file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-ink file:px-3.5 file:py-1.5 file:text-[13px] file:font-semibold file:text-paper"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[13px] text-muted">
              {file ? `${file.name} · ${formatBytes(file.size)}` : `A FeatureCollection, up to ${formatBytes(me.limits.maxUploadBytes)}. Points without "Area" count as 4 ha, as in EUIS.`}
            </span>
            <button type="button" className={ui.btnDark} disabled={!file || busy} onClick={start}>
              {busy ? "Starting…" : "Upload and check"}
            </button>
          </div>
          {error && (
            <p role="alert" className="m-0 rounded-xl border border-[#F2C9C2] bg-[#FDF1EF] px-4 py-3 text-[14px] text-[#7A1F14]">
              {error}
            </p>
          )}
        </section>
      )}

      {loadError && (
        <p role="alert" className="m-0 rounded-xl border border-[#F2C9C2] bg-[#FDF1EF] px-4 py-3 text-[14px] text-[#7A1F14]">
          {loadError}
        </p>
      )}

      <section aria-label="Datasets" className={`${ui.card} overflow-hidden`}>
        <div className="border-b border-line-soft px-4.5 py-3.5 text-[13px] text-muted">
          {datasets ? `${datasets.length} dataset${datasets.length === 1 ? "" : "s"}` : "Loading datasets…"}
        </div>
        <div className="overflow-x-auto">
          <div className="min-w-[860px]">
            <div className={`${COLS} px-4.5 py-3 font-mono text-[11px] tracking-[0.06em] text-muted uppercase`}>
              <span>Dataset</span>
              <span>Plots</span>
              <span>Status</span>
              <span>Progress</span>
              <span>Updated</span>
              <span className="sr-only">Open</span>
            </div>
            {datasets?.map((d) => {
              const upload = running.find((u) => u.id === d.id);
              const progress = progressOf(d, upload);
              return (
                <div key={d.id} className={`${COLS} border-t border-[#F0EFEA] px-4.5 py-3.5 text-[14px]`}>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-semibold">{d.name}</span>
                    <span className="truncate text-[12px] text-muted">
                      {d.fileName} · {formatBytes(d.fileBytes)}
                    </span>
                  </span>
                  <span className="text-[13px]">
                    {d.recordCount ? (
                      <>
                        {formatCount(d.validCount)}
                        <span className="text-muted"> valid of {formatCount(d.recordCount)}</span>
                      </>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </span>
                  <span>
                    <span className={`${ui.badge} ${DATASET_BADGE[d.status]}`}>{DATASET_LABEL[d.status]}</span>
                  </span>
                  <span className="flex min-w-0 flex-col gap-1.5 text-[13px] text-ink-soft">
                    <span className="truncate" title={progress.text}>
                      {progress.text}
                    </span>
                    {progress.percent !== null && <Bar percent={progress.percent} />}
                  </span>
                  <span className="text-[13px] text-ink-soft">{formatDateTime(d.updatedAt)}</span>
                  <Link
                    href={`/dashboard/enterprise/${d.id}`}
                    aria-label={`Open dataset ${d.name}`}
                    className="justify-self-end text-[13px] font-semibold text-ink no-underline hover:text-accent-deep"
                  >
                    Open →
                  </Link>
                </div>
              );
            })}
            {datasets && !datasets.length && (
              <p className="m-0 border-t border-[#F0EFEA] px-4.5 py-8 text-center text-[14px] text-muted">No datasets yet.</p>
            )}
          </div>
        </div>
      </section>
    </>
  );
}

function Header({ planText }: { planText?: string }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="flex flex-col gap-1.5">
        <span className={ui.eyebrow}>Enterprise · Large datasets</span>
        <h1 className={ui.h1}>Enterprise datasets</h1>
      </div>
      {planText && <p className="m-0 text-[14px] text-ink-soft">{planText}</p>}
    </div>
  );
}
