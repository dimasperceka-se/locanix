"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { LogoMark } from "@/components/Logo";
import { ui } from "@/components/workspace/ui";
import { checkoutHref } from "@/lib/checkoutSelection";
import type { QrisView } from "@/lib/qrisView";

const idr = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");
/** How often the page asks for the status (the server itself asks QRIS at most once a minute). */
const POLL_MS = 10_000;
/** E-wallets often cap one payment here; mobile banking apps go up to the QRIS limit. */
const EWALLET_CAP = 2_000_000;

async function request(body: Record<string, unknown>): Promise<QrisView> {
  const response = await fetch("/api/paypal/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(response.status === 401 ? "Please sign in again to see this payment." : data.error || "Something went wrong. Please retry.");
  return data as QrisView;
}

function countdown(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Forgets the checkout's retry key once the purchase is paid, so the next checkout starts fresh. */
function forgetCheckout(id: string) {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith("locanix.checkout.") && sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

export default function QrisPayment({ initial }: { initial: QrisView }) {
  const [view, setView] = useState(initial);
  const [image, setImage] = useState(initial.image ?? "");
  // The countdown follows the server's clock, not the device's.
  const [skew] = useState(() => initial.serverNow - Date.now());
  const [now, setNow] = useState(initial.serverNow);
  const [busy, setBusy] = useState<"" | "check" | "renew">("");
  const [error, setError] = useState("");
  const [back, setBack] = useState("/checkout");
  const imageFor = useRef(initial.image ? initial.invoiceId : null);

  const apply = async (next: QrisView) => {
    setView(next);
    if (next.image) {
      setImage(next.image);
      imageFor.current = next.invoiceId;
    } else if (next.status === "pending" && next.invoiceId !== imageFor.current) {
      // A new code (made in another tab): fetch its picture.
      const withImage = await request({ action: "qris", id: next.id, image: true });
      if (withImage.image) {
        setImage(withImage.image);
        imageFor.current = withImage.invoiceId;
      }
      setView(withImage);
    }
  };

  useEffect(() => {
    setBack(checkoutHref());
    const tick = setInterval(() => setNow(Date.now() + skew), 1000);
    return () => clearInterval(tick);
  }, [skew]);

  const expiresIn = view.expiresAt === null ? 0 : view.expiresAt - now;
  // Just expired: the server looks once more (a payment may have come in at the last
  // second) before a new code is offered.
  const shownStatus = view.status === "pending" && expiresIn <= 0 ? "closing" : view.status;
  const waiting = view.status === "pending" || (view.status === "paid" && !view.activated);

  // Polling: the server checks with QRIS when a check is due. Right at expiry, once more.
  useEffect(() => {
    if (!waiting) return;
    let stop = false;
    const poll = async () => {
      try {
        if (!stop) await apply(await request({ action: "qris", id: view.id, check: "auto" }));
      } catch {
        /* a missed poll is retried */
      }
    };
    const timer = setInterval(poll, POLL_MS);
    const atExpiry = view.status === "pending" && view.expiresAt !== null ? setTimeout(poll, Math.max(0, view.expiresAt - (Date.now() + skew)) + 1500) : undefined;
    return () => {
      stop = true;
      clearInterval(timer);
      if (atExpiry) clearTimeout(atExpiry);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, view.id, view.status, view.expiresAt, view.invoiceId]);

  // Paid: on to the workspace (Enterprise: once the plan is updated).
  useEffect(() => {
    if (view.status !== "paid") return;
    forgetCheckout(view.id);
    if (!view.activated) return;
    const t = setTimeout(() => window.location.assign(view.next), 2500);
    return () => clearTimeout(t);
  }, [view.status, view.activated, view.id, view.next]);

  const checkNow = async () => {
    setBusy("check");
    setError("");
    try {
      const next = await request({ action: "qris", id: view.id, check: "manual" });
      await apply(next);
      if (next.status === "pending") setError("Not paid yet. If you just paid, it can take a minute to arrive; this page keeps checking.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const renew = async () => {
    setBusy("renew");
    setError("");
    try {
      await apply(await request({ action: "qris-renew", id: view.id }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const coolDown = Math.ceil((view.checkAgainAt - now) / 1000);
  const statusText =
    shownStatus === "paid"
      ? view.activated
        ? "Payment received. Taking you to your workspace…"
        : "Payment received. Updating your Enterprise plan…"
      : shownStatus === "expired"
        ? "This QRIS code expired. Don’t pay it anymore; show a new code instead."
        : shownStatus === "closing"
          ? "This QRIS code just expired. Checking whether it was paid…"
          : shownStatus === "creating"
          ? "The QRIS code could not be created yet."
          : "Waiting for your payment. This page updates by itself.";

  return (
    <div className="min-h-screen bg-canvas leading-[normal] text-ink">
      <header className="bg-ink-deep text-[#F7F7F4]">
        <div className="mx-auto flex max-w-[1064px] flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-8">
          <Link href="/dashboard" aria-label="Locanix workspace" className="flex items-center gap-2.5 text-[#F7F7F4] no-underline">
            <LogoMark size={28} tone="light" />
            <span className="font-display text-[19px] font-bold tracking-[-0.01em]">Locanix</span>
          </Link>
          <span className="text-[14px] text-[#C9CCCA]">Secure checkout</span>
        </div>
      </header>

      <main className="mx-auto flex max-w-[1064px] flex-col gap-6 px-5 pt-8 pb-16 sm:px-8">
        <div className="flex flex-col gap-1.5">
          <Link href={view.plan === "enterprise" ? "/checkout#enterprise" : back} className="text-[14px] text-ink-soft no-underline hover:text-ink">
            ← Back to checkout
          </Link>
          <h1 className={ui.h1}>Pay with QRIS</h1>
        </div>

        {view.sandbox && (
          <p className="m-0 rounded-xl border border-amber-200 bg-amber-50 px-5 py-3 text-[14px] text-amber-900">
            Test mode: this code comes from the local QRIS mock and no money moves.
            {view.testPayUrl && shownStatus === "pending" && (
              <>
                {" "}
                <a href={view.testPayUrl} target="_blank" rel="noopener" className="font-semibold text-amber-900 underline">
                  Open the test payment page
                </a>
              </>
            )}
          </p>
        )}

        <div className="flex flex-wrap items-start gap-5">
          <section aria-label="QRIS code" className={`${ui.card} flex min-w-0 flex-[1_1_320px] flex-col items-center gap-4 p-6`}>
            {shownStatus === "pending" && image ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={image} alt={`QRIS code to pay ${idr(view.amount)}`} width={320} height={320} className="h-auto w-full max-w-[320px] rounded-lg border border-line bg-white" />
                <p className="m-0 text-center text-[13px] leading-[1.5] text-muted">
                  {view.merchant && (
                    <>
                      Merchant <span className="font-semibold text-ink">{view.merchant}</span>
                      <br />
                    </>
                  )}
                  {view.nmid && <>NMID {view.nmid} · </>}
                  Invoice {view.invoiceId}
                </p>
                <a href={image} download={`locanix-qris-${view.invoiceId}.png`} className={`${ui.btnOutline} no-underline`}>
                  Download QR code
                </a>
              </>
            ) : (
              <div className="flex aspect-square w-full max-w-[320px] items-center justify-center rounded-lg border border-dashed border-line-strong bg-white p-6 text-center text-[14px] text-ink-soft">
                {shownStatus === "paid" ? "Paid. Thank you!" : shownStatus === "expired" || shownStatus === "closing" ? "This code expired." : "No QRIS code yet."}
              </div>
            )}
          </section>

          <section aria-label="Payment" className={`${ui.card} flex min-w-0 flex-[999_1_420px] flex-col gap-4 p-6`}>
            <div className="flex flex-col gap-1">
              <span className="text-[14px] text-ink-soft">{view.title}</span>
              <span data-testid="qris-amount" className="font-display text-[34px] font-semibold tracking-[-0.02em]">
                {idr(view.amount)}
              </span>
            </div>

            <p
              role="status"
              className={`m-0 rounded-xl p-3 text-[14px] leading-[1.5] ${
                shownStatus === "paid"
                  ? "bg-clear-bg text-clear-ink"
                  : shownStatus === "expired" || shownStatus === "closing"
                    ? "bg-review-bg text-review-ink"
                    : "bg-canvas text-ink-soft"
              }`}
            >
              {statusText}
              {shownStatus === "pending" && view.expiresAt !== null && (
                <>
                  {" "}
                  The code expires in <span className="font-mono font-semibold text-ink">{countdown(expiresIn)}</span>.
                </>
              )}
            </p>

            {shownStatus === "pending" && (
              <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-[14px] leading-[1.6] text-[#3A403C]">
                <li>Open your banking or e-wallet app and choose to scan or pay with QRIS.</li>
                <li>Scan the code. Paying on this phone? Download the code and pick it from your gallery in the app.</li>
                <li>
                  Check that the amount is {idr(view.amount)}
                  {view.merchant ? ` and the merchant is ${view.merchant}` : ""}, then pay.
                </li>
              </ol>
            )}
            {shownStatus === "pending" && view.amount > EWALLET_CAP && (
              <p className="m-0 text-[13px] leading-[1.5] text-muted">E-wallets often limit one payment to {idr(EWALLET_CAP)}. A mobile banking app can pay this amount.</p>
            )}

            {error && (
              <p role="alert" className="m-0 rounded-xl bg-red-50 p-3 text-[14px] text-red-700">
                {error}
              </p>
            )}

            <div className="flex flex-wrap gap-3">
              {shownStatus === "pending" && (
                <button type="button" onClick={checkNow} disabled={!!busy || coolDown > 0} className={`${ui.btnDark} min-h-11`}>
                  {busy === "check" ? "Checking…" : coolDown > 0 ? `Check again in ${coolDown} s` : "I have paid, check now"}
                </button>
              )}
              {(shownStatus === "expired" || shownStatus === "creating") && (
                <button type="button" onClick={renew} disabled={!!busy} className={`${ui.btnDark} min-h-11`}>
                  {busy === "renew" ? "Creating…" : shownStatus === "expired" ? "Show a new code" : "Create the QRIS code"}
                </button>
              )}
              {shownStatus === "paid" && view.activated && (
                <a href={view.next} className={`${ui.btnDark} min-h-11 no-underline`}>
                  Continue →
                </a>
              )}
            </div>

            <p className="m-0 border-t border-line-soft pt-4 text-[13px] leading-[1.6] text-muted">
              Paid, but this page doesn’t change? Payments can take a minute to arrive, and they still count after you close this page. Paid twice by
              mistake? Contact us: QRIS payments are refunded by hand.
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}
