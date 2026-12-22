"use client";

import { useCallback, useEffect, useState } from "react";
import { ui } from "@/components/workspace/ui";
import { enterpriseApi } from "@/lib/enterpriseClient";
import { formatDate, formatHa, type AdminOfferView } from "@/lib/enterpriseShared";

const COLS = "grid grid-cols-[1.6fr_1fr_1.3fr_0.8fr_1.2fr_110px] items-center gap-3";
const input = "min-h-11 rounded-xl border border-line-strong bg-white px-3.5 text-[15px] font-normal text-ink outline-none focus:border-ink";
const label = "flex flex-col gap-1.5 text-[13px] font-semibold text-ink";
const idr = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");

const STATUS_BADGE: Record<AdminOfferView["status"], string> = {
  open: "bg-[#E6EEF8] text-[#1D3F66]",
  paid: "bg-clear-bg text-clear-ink",
  withdrawn: "bg-[#ECEBE5] text-[#3A403C]",
};

type Form = { email: string; priceIdr: string; quotaHa: string; months: string; note: string };
const EMPTY: Form = { email: "", priceIdr: "", quotaHa: "", months: "12", note: "" };
type Listing = { offers: AdminOfferView[]; maxIdr: number; qris: boolean };

/** Offers: a price for one account's Enterprise plan, which the customer pays with QRIS in Billing. */
export default function AdminOffers() {
  const [list, setList] = useState<Listing | null>(null);
  const [loadError, setLoadError] = useState("");
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const r = await enterpriseApi<Listing>("/api/enterprise/admin/offers");
    if (r.ok) {
      setList(r.data);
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

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    setSaved("");
    const r = await enterpriseApi<{ offer: AdminOfferView }>("/api/enterprise/admin/offers", "POST", {
      action: "create",
      email: form.email,
      priceIdr: form.priceIdr,
      quotaHa: form.quotaHa.trim() || null,
      months: Number(form.months),
      note: form.note,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setSaved(`Offered ${idr(r.data.offer.priceIdr)} to ${r.data.offer.email}. They pay it in Billing.`);
    setForm(EMPTY);
    await load();
  };

  const withdraw = async (o: AdminOfferView) => {
    if (!window.confirm(`Withdraw the offer of ${idr(o.priceIdr)} to ${o.email}? A QRIS code already shown can still be paid for up to 30 minutes, and such a payment is honoured.`)) return;
    setBusy(true);
    setError("");
    const r = await enterpriseApi("/api/enterprise/admin/offers", "POST", { action: "withdraw", id: o.id });
    setBusy(false);
    if (!r.ok) setError(r.error);
    await load();
  };

  const max = list?.maxIdr ?? 10_000_000;

  return (
    <>
      <form onSubmit={create} aria-labelledby="offer-heading" className={`${ui.card} flex flex-col gap-4 p-6`}>
        <div className="flex flex-col gap-1">
          <h2 id="offer-heading" className="m-0 font-display text-[20px] font-semibold">
            Offer a plan, paid with QRIS
          </h2>
          <p className="m-0 max-w-[860px] text-[14px] leading-[1.55] text-ink-soft">
            The customer sees the offer in Billing and pays it with QRIS; the plan then starts, or grows by these hectares and months, automatically.
            One QRIS payment can be at most {idr(max)}: for a larger contract, grant the plan above once the bank transfer has arrived.
          </p>
          {list && !list.qris && (
            <p className="m-0 text-[14px] font-semibold text-review-ink">QRIS is not configured on this server yet, so offers can’t be paid.</p>
          )}
        </div>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          <label className={label}>
            Customer email
            <input type="email" required value={form.email} onChange={set("email")} placeholder="customer@company.com" className={input} />
          </label>
          <label className={label}>
            Price (Rp)
            <input type="text" inputMode="numeric" required value={form.priceIdr} onChange={set("priceIdr")} placeholder="e.g. 9500000" className={input} />
          </label>
          <label className={label}>
            <span>
              Hectares <span className="font-normal text-muted">(empty: no limit)</span>
            </span>
            <input type="text" inputMode="decimal" value={form.quotaHa} onChange={set("quotaHa")} placeholder="e.g. 50000" className={input} />
          </label>
          <label className={label}>
            Months
            <input type="number" min={1} max={60} step={1} required value={form.months} onChange={set("months")} className={input} />
          </label>
          <label className={label}>
            <span>
              Message <span className="font-normal text-muted">(shown to the customer)</span>
            </span>
            <input type="text" maxLength={300} value={form.note} onChange={set("note")} placeholder="e.g. Contract 2027" className={input} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={ui.btnDark} disabled={busy}>
            {busy ? "Saving…" : "Create offer"}
          </button>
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

      <section aria-label="Offers" className={`${ui.card} overflow-hidden`}>
        <div className="border-b border-line-soft px-4.5 py-3.5 text-[13px] text-muted">
          {list ? `${list.offers.length} offer${list.offers.length === 1 ? "" : "s"}` : "Loading offers…"}
        </div>
        <div className="overflow-x-auto">
          <div className="min-w-[940px]">
            <div className={`${COLS} px-4.5 py-3 font-mono text-[11px] tracking-[0.06em] text-muted uppercase`}>
              <span>Account</span>
              <span>Price</span>
              <span>Plan</span>
              <span>Status</span>
              <span>Dates</span>
              <span className="sr-only">Actions</span>
            </div>
            {list?.offers.map((o) => (
              <div key={o.id} className={`${COLS} border-t border-[#F0EFEA] px-4.5 py-3.5 text-[14px]`}>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-semibold" title={o.email}>
                    {o.email}
                  </span>
                  <span className="truncate text-[12px] text-muted" title={o.note}>
                    {o.note}
                  </span>
                </span>
                <span className="font-mono text-[13px]">{idr(o.priceIdr)}</span>
                <span className="text-[13px] text-ink-soft">
                  {o.quotaHa === null ? "no hectare limit" : formatHa(o.quotaHa)} · {o.months} month{o.months === 1 ? "" : "s"}
                </span>
                <span>
                  <span className={`${ui.badge} ${STATUS_BADGE[o.status]}`}>{o.status}</span>
                </span>
                <span className="text-[13px] text-ink-soft">
                  {formatDate(o.createdAt)}
                  {o.paidAt ? ` · paid ${formatDate(o.paidAt)}` : ""}
                </span>
                <span className="flex justify-end text-[13px] font-semibold">
                  {o.status === "open" && (
                    <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-[#7A1F14] hover:underline" disabled={busy} onClick={() => withdraw(o)}>
                      Withdraw
                    </button>
                  )}
                </span>
              </div>
            ))}
            {list && !list.offers.length && <p className="m-0 border-t border-[#F0EFEA] px-4.5 py-8 text-center text-[14px] text-muted">No offers yet.</p>}
          </div>
        </div>
      </section>
    </>
  );
}
