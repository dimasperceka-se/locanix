"use client";

import { useCallback, useEffect, useState } from "react";
import { ui } from "@/components/workspace/ui";
import { enterpriseApi } from "@/lib/enterpriseClient";
import { formatDate, formatHa, formatPlanEnd, type AdminPlanView } from "@/lib/enterpriseShared";

const COLS = "grid grid-cols-[1.6fr_0.8fr_1.2fr_1.1fr_1.3fr_150px] items-center gap-3";
const input = "min-h-11 rounded-xl border border-line-strong bg-white px-3.5 text-[15px] font-normal text-ink outline-none focus:border-ink";
const label = "flex flex-col gap-1.5 text-[13px] font-semibold text-ink";

const STATE_BADGE: Record<AdminPlanView["state"], string> = {
  active: "bg-clear-bg text-clear-ink",
  scheduled: "bg-[#E6EEF8] text-[#1D3F66]",
  expired: "bg-[#ECEBE5] text-[#3A403C]",
  revoked: "bg-[#FDF1EF] text-[#7A1F14]",
};

/** "YYYY-MM-DD" of a plan's end (stored as the end of that day, UTC). */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Form = { email: string; quotaHa: string; expiresOn: string; note: string };
const EMPTY: Form = { email: "", quotaHa: "", expiresOn: "", note: "" };

export default function AdminPlans() {
  const [plans, setPlans] = useState<AdminPlanView[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const r = await enterpriseApi<{ plans: AdminPlanView[] }>("/api/enterprise/admin/plans");
    if (r.ok) {
      setPlans(r.data.plans);
      setLoadError("");
    } else setLoadError(r.error);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const set = (key: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setSaved("");
  };

  const grant = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    setSaved("");
    const r = await enterpriseApi<{ plan: AdminPlanView }>("/api/enterprise/admin/plans", "POST", {
      action: "grant",
      email: form.email,
      quotaHa: form.quotaHa.trim() || null,
      expiresOn: form.expiresOn || null,
      note: form.note,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setSaved(`Saved the Enterprise plan of ${r.data.plan.email}.`);
    setForm(EMPTY);
    await load();
  };

  const edit = (p: AdminPlanView) => {
    setForm({ email: p.email, quotaHa: p.quotaHa === null ? "" : String(p.quotaHa), expiresOn: p.expiresAt ? dayOf(p.expiresAt) : "", note: p.note });
    setError("");
    setSaved("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const revoke = async (p: AdminPlanView) => {
    if (!window.confirm(`Revoke the Enterprise plan of ${p.email}? Access ends now; datasets and results stay readable.`)) return;
    setBusy(true);
    setError("");
    const r = await enterpriseApi("/api/enterprise/admin/plans", "POST", { action: "revoke", id: p.id });
    setBusy(false);
    if (!r.ok) setError(r.error);
    await load();
  };

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <span className={ui.eyebrow}>Admin</span>
        <h1 className={ui.h1}>Enterprise plans</h1>
      </div>

      <form onSubmit={grant} aria-labelledby="grant-heading" className={`${ui.card} flex flex-col gap-4 p-6`}>
        <div className="flex flex-col gap-1">
          <h2 id="grant-heading" className="m-0 font-display text-[20px] font-semibold">
            Grant or update a plan
          </h2>
          <p className="m-0 max-w-[860px] text-[14px] leading-[1.55] text-ink-soft">
            The customer must have a Locanix account. An account has one active plan: saving for an account that already has one changes its hectare
            quota, end date and note, and keeps the hectares used so far.
          </p>
        </div>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <label className={label}>
            Account email
            <input type="email" required value={form.email} onChange={set("email")} placeholder="customer@company.com" className={input} />
          </label>
          <label className={label}>
            <span>
              Hectare quota <span className="font-normal text-muted">(empty: no limit)</span>
            </span>
            <input type="text" inputMode="decimal" value={form.quotaHa} onChange={set("quotaHa")} placeholder="e.g. 50000" className={input} />
          </label>
          <label className={label}>
            <span>
              End date <span className="font-normal text-muted">(empty: no end)</span>
            </span>
            <input type="date" value={form.expiresOn} onChange={set("expiresOn")} className={input} />
          </label>
          <label className={label}>
            Note
            <input type="text" maxLength={300} value={form.note} onChange={set("note")} placeholder="Contract or invoice reference" className={input} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={ui.btnDark} disabled={busy}>
            {busy ? "Saving…" : "Save plan"}
          </button>
          {form !== EMPTY && (
            <button type="button" className={ui.btnOutline} disabled={busy} onClick={() => setForm(EMPTY)}>
              Clear
            </button>
          )}
          {saved && (
            <span role="status" className="text-[14px] font-semibold text-clear-ink">
              {saved}
            </span>
          )}
        </div>
        {error && (
          <p role="alert" className="m-0 rounded-xl border border-[#F2C9C2] bg-[#FDF1EF] px-4 py-3 text-[14px] text-[#7A1F14]">
            {error}
          </p>
        )}
      </form>

      {loadError && (
        <p role="alert" className="m-0 rounded-xl border border-[#F2C9C2] bg-[#FDF1EF] px-4 py-3 text-[14px] text-[#7A1F14]">
          {loadError}
        </p>
      )}

      <section aria-label="Plans" className={`${ui.card} overflow-hidden`}>
        <div className="border-b border-line-soft px-4.5 py-3.5 text-[13px] text-muted">
          {plans ? `${plans.length} plan${plans.length === 1 ? "" : "s"}` : "Loading plans…"}
        </div>
        <div className="overflow-x-auto">
          <div className="min-w-[980px]">
            <div className={`${COLS} px-4.5 py-3 font-mono text-[11px] tracking-[0.06em] text-muted uppercase`}>
              <span>Account</span>
              <span>State</span>
              <span>Hectares</span>
              <span>Period</span>
              <span>Note</span>
              <span className="sr-only">Actions</span>
            </div>
            {plans?.map((p) => (
              <div key={p.id} className={`${COLS} border-t border-[#F0EFEA] px-4.5 py-3.5 text-[14px]`}>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-semibold" title={p.email}>
                    {p.email}
                  </span>
                  <span className="truncate text-[12px] text-muted">{p.grantedBy ? `by ${p.grantedBy}` : ""}</span>
                </span>
                <span>
                  <span className={`${ui.badge} ${STATE_BADGE[p.state]}`}>{p.state}</span>
                </span>
                <span className="font-mono text-[13px]">
                  {formatHa(p.usedHa)}
                  <span className="text-muted"> / {p.quotaHa === null ? "no limit" : formatHa(p.quotaHa)}</span>
                </span>
                <span className="text-[13px] text-ink-soft">
                  {formatDate(p.startsAt)} – {p.expiresAt ? formatPlanEnd(p.expiresAt) : "no end"}
                </span>
                <span className="truncate text-[13px] text-ink-soft" title={p.note}>
                  {p.note || "—"}
                </span>
                <span className="flex justify-end gap-3 text-[13px] font-semibold">
                  {p.state === "active" && (
                    <>
                      <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-ink hover:text-accent-deep" onClick={() => edit(p)}>
                        Edit
                      </button>
                      <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-[#7A1F14] hover:underline" disabled={busy} onClick={() => revoke(p)}>
                        Revoke
                      </button>
                    </>
                  )}
                </span>
              </div>
            ))}
            {plans && !plans.length && <p className="m-0 border-t border-[#F0EFEA] px-4.5 py-8 text-center text-[14px] text-muted">No Enterprise plans yet.</p>}
          </div>
        </div>
      </section>
    </>
  );
}
