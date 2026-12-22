import { billedPlots } from "./billingGeometry";
import { billingEnvironment, billingTransaction, readBillingState, type BillingState, type Purchase, type BilledPlot, type PayMethod, type QrisPayment } from "./billingStore";
import { BillingError, paypal, paypalConfigured, paypalEnvironment } from "./paypal";
import { QRIS_MIN_AMOUNT, checkQrisStatus, createQrisInvoice, qrisConfigured, qrisEnvironment, qrisImage, qrisMaxAmount, qrisMock, rupiah, type QrisInvoice } from "./qris";
import { enterprisePlanOf } from "./enterprise/plans";
import { activateOfferPayment, offerForCheckout, openOffersFor } from "./enterprise/offers";
import { EnterpriseError, errorText } from "./enterprise/store";
import type { BillingOffer } from "../enterpriseShared";
import type { QrisView } from "../qrisView";
import { FREE_QUOTA_HA } from "../quota";

// Regular/Professional must match the PayPal plans (scripts/setup-paypal.mjs).
export const PRICES = { payg: 4.9, regular: 29, pro: 99 };
// Rupiah prices (QRIS). Must match the IDR tiers shown in lib/data.ts.
export const PRICES_IDR = { payg: 88200, regular: 522000, pro: 1782000 };
// The smallest QRIS payment every app accepts (OVO starts at Rp1.000).
export const IDR_MINIMUM = QRIS_MIN_AMOUNT;
// Ledger records from the retired Hasbi Foundation free programme (Oct 2026):
// never active, never block a PayPal subscription.
const RETIRED_PROMO = "PROMO";
export const QUOTAS = { regular: 100, pro: 500 };
type Money = { value: string; currency_code: string };
type Capture = { id: string; status: string; amount: Money };
type Order = { id: string; status: string; purchase_units?: { custom_id?: string; amount: Money; payments?: { captures?: Capture[] } }[]; links?: { rel: string; href: string }[] };
type Subscription = { id: string; status: string; custom_id?: string; plan_id: string; links?: { rel: string; href: string }[]; billing_info?: { next_billing_time?: string } };
type Sale = { id: string; status: string; time: string; amount_with_breakdown: { gross_amount: Money } };

function isPlan(plan: unknown): plan is "payg" | "regular" | "pro" { return plan === "payg" || plan === "regular" || plan === "pro"; }
/** Rupiah payments are paid once (QRIS now, Duitku before it): nothing renews or can be cancelled. */
const paidOnce = (p: Purchase) => p.provider === "qris" || p.provider === "duitku";

/**
 * Plots the account may analyze again without paying: bought per hectare, analyzed
 * on the free allowance, or already counted in an active monthly plan.
 */
function coveredKeys(state: BillingState, uid: string) {
  const keys = new Set(Object.keys(state.free[uid] || {}));
  for (const p of Object.values(state.purchases)) {
    if (p.uid !== uid || !purchaseActive(p)) continue;
    if (p.plan === "payg") for (const plot of p.plots) keys.add(plot.key);
    else for (const key of Object.keys(p.used)) keys.add(key);
  }
  return keys;
}

/** With a user, plots they are already covered for are left out (and counted in `skipped`). */
export async function quote(plan: unknown, input: unknown, currency: unknown = "USD", uid?: string) {
  if (!isPlan(plan)) throw new BillingError("Choose a valid plan.");
  if (currency !== "USD" && currency !== "IDR") throw new BillingError("Choose USD or IDR.");
  if (currency === "USD" && (process.env.PAYPAL_CURRENCY || "USD") !== "USD") throw new BillingError("Only USD pricing is configured.", 503);
  let plots = Array.isArray(input) && input.length ? billedPlots(input) : [];
  let skipped = 0;
  if (uid && plots.length) {
    const covered = coveredKeys(await readBillingState(), uid);
    const billable = plots.filter(p => !covered.has(p.key));
    skipped = plots.length - billable.length;
    plots = billable;
  }
  const areaHa = plots.reduce((sum, p) => sum + p.areaHa, 0);
  if (plan === "payg" && !plots.length) {
    throw new BillingError(skipped ? "The selected plots are already paid for or covered by your free allowance. Run the analysis from Plots." : "Add valid plots before paying per hectare.");
  }
  // A subscription is a monthly allowance, not a purchase of these plots: selecting more
  // than the quota only warns; analysis enforces the quota per plot later.
  const quotaHa = plan === "payg" ? null : QUOTAS[plan];
  let amount: string;
  let minimumApplied = false;
  if (currency === "USD") amount = (plan === "payg" ? Math.max(0.01, Math.round(areaHa * PRICES.payg * 100) / 100) : PRICES[plan]).toFixed(2);
  else {
    const raw = plan === "payg" ? Math.round(areaHa * PRICES_IDR.payg) : PRICES_IDR[plan];
    minimumApplied = raw < IDR_MINIMUM;
    amount = String(Math.max(IDR_MINIMUM, raw));
  }
  // One QRIS payment is limited (Rp10.000.000): above it, rupiah can't be paid here.
  const maxIdr = qrisMaxAmount();
  const overLimit = currency === "IDR" && Number(amount) > maxIdr;
  return { plan, plots, areaHa, amount, currency, count: plots.length, skipped, quotaHa, exceedsQuota: quotaHa !== null && areaHa > quotaHa + 1e-8, minimumApplied, overLimit, maxIdr };
}

export function purchaseActive(p: Purchase, now = Date.now()): boolean {
  // An Enterprise payment extends the plan in PostgreSQL (enterprise/offers.ts); it grants nothing here.
  if (p.revoked || p.plan === "enterprise") return false;
  // A rupiah monthly plan is paid once for one month; it never renews by itself.
  if (paidOnce(p)) return p.status === "SUCCESS" && (p.plan === "payg" || (!!p.expiresAt && p.expiresAt > now));
  if (p.plan === "payg") return p.status === "COMPLETED";
  return ["ACTIVE", "CANCELLED", "EXPIRED"].includes(p.status) && !!p.expiresAt && p.expiresAt > now;
}

export async function billingSummary(uid: string) {
  // An Enterprise plan (granted by an administrator or paid from an offer) counts as paid.
  const [enterprise, offers] = await Promise.all([enterprisePlanOf(uid), openOffersFor(uid)]);
  const environment = billingEnvironment();
  const state = await readBillingState();
  const own = Object.values(state.purchases).filter(p => p.uid === uid);
  const now = Date.now();
  return {
    paid: own.some(p => purchaseActive(p, now)) || !!enterprise, enterprise, environment,
    methods: { paypal: paypalConfigured(), qris: qrisConfigured() },
    qrisMax: qrisMaxAmount(),
    offers: offers.map((o): BillingOffer => {
      const mine = own.filter(p => p.plan === "enterprise" && p.offerId === o.id);
      const waiting = mine.find(p => p.status === "PENDING" && p.qris && now < p.qris.expiresAt);
      return { ...o, pendingUrl: waiting?.approvalUrl ?? null, received: mine.some(p => p.status === "SUCCESS") };
    }),
    subscriptions: own
      .filter(p => p.plan !== "payg" && p.plan !== "enterprise" && p.providerId && !(paidOnce(p) && ["FAILED", "EXPIRED"].includes(p.status)))
      .map(p => ({
        id: p.id, plan: p.plan, status: p.status, provider: p.provider ?? "paypal", active: purchaseActive(p, now), expiresAt: p.expiresAt,
        remainingHa: Math.max(0, QUOTAS[p.plan as "regular" | "pro"] - Object.values(p.used).reduce((s, n) => s + n, 0)),
        ...(p.provider === "qris" && p.status === "PENDING" ? { paymentUrl: p.approvalUrl } : {}),
      })),
  };
}

function returnBase() {
  const base = process.env.PAYPAL_RETURN_BASE || process.env.APP_URL;
  if (!base) throw new BillingError("Payment return URL is not configured.", 503);
  const url = new URL(base);
  if (url.protocol !== "https:" && !(billingEnvironment() === "sandbox" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new BillingError("Invalid payment return URL.", 503);
  return url.origin;
}

// A CREATING record that never reached the provider (failed call, abandoned retry) should not block a new plan.
const abandoned = (p: Purchase, now: number) => p.status === "CREATING" && !p.providerId && now - p.createdAt > 120000;

/** Only one monthly plan at a time: one that can still bill, or still grants access. */
function blocksNewPlan(p: Purchase, now: number) {
  if (p.plan === "payg" || p.plan === "enterprise" || abandoned(p, now)) return false;
  // A QRIS code that isn't paid simply lapses (and can't be cancelled), so only a paid
  // month, or one whose first code is being created right now, blocks.
  if (paidOnce(p)) return purchaseActive(p, now) || (p.status === "CREATING" && !p.providerId);
  return !["CANCELLED", "EXPIRED", RETIRED_PROMO].includes(p.status);
}

const validId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v);

export async function createCheckout(uid: string, input: { plan?: unknown; plots?: unknown; amount?: unknown; requestId?: unknown; method?: unknown; currency?: unknown }) {
  const q = await quote(input.plan, input.plots, input.currency ?? "USD", uid);
  if (q.amount !== input.amount) throw new BillingError("The quote changed. Please refresh and check the total.", 409);
  const method: PayMethod = input.method === "qris" ? "qris" : input.method === "card" ? "card" : "paypal";
  if (method === "qris") {
    if (q.currency !== "IDR") throw new BillingError("QRIS is paid in rupiah. Switch to IDR.");
    if (!qrisConfigured()) throw new BillingError("QRIS payments are not available yet.", 503);
    if (q.overLimit) throw new BillingError(`One QRIS payment can be at most ${rupiah(q.maxIdr)}. Select fewer plots, or pay in USD.`);
  } else if (q.currency !== "USD") throw new BillingError("PayPal and cards are charged in USD. Switch to USD.");
  // PayPal subscriptions have no guest card form; monthly plans need a PayPal account.
  if (method === "card" && q.plan !== "payg") throw new BillingError("Card payment is available for pay-as-you-go. Monthly plans are paid with a PayPal account.");
  if (!validId(input.requestId)) throw new BillingError("Invalid checkout request.");
  const id = input.requestId;
  // Persist the request before calling the provider, allowing retry after a timeout/crash.
  await billingTransaction(state => {
    const existing = state.purchases[id];
    if (existing) {
      if (existing.uid !== uid || existing.plan !== q.plan || existing.amount !== q.amount || existing.currency !== q.currency || (existing.method ?? "paypal") !== method || JSON.stringify(existing.plots) !== JSON.stringify(q.plots)) throw new BillingError("Checkout request does not match.", 409);
      return;
    }
    const now = Date.now();
    if (q.plan !== "payg" && Object.values(state.purchases).some(p => p.uid === uid && blocksNewPlan(p, now))) throw new BillingError("You already have a subscription or pending checkout. Resume or cancel it first.", 409);
    state.purchases[id] = {
      id, uid, plan: q.plan, amount: q.amount, currency: q.currency, plots: q.plots, createdAt: now, status: "CREATING", used: {}, method,
      ...(method === "qris" ? { provider: "qris" as const, providerEnv: qrisEnvironment()! } : {}),
    };
  });
  if (method === "qris") return startQris(id);
  return billingTransaction(async state => {
    const p = state.purchases[id];
    if (p.approvalUrl) return { id: p.id, approvalUrl: p.approvalUrl };
    const base = returnBase();
    const context = { brand_name: "Locanix", shipping_preference: "NO_SHIPPING", return_url: `${base}/checkout/return?purchase=${id}`, cancel_url: `${base}/checkout?cancelled=1&purchase=${id}` };
    let result: Order | Subscription;
    if (p.plan === "payg") {
      result = await paypal<Order>("/v2/checkout/orders", "POST", {
        intent: "CAPTURE", purchase_units: [{ custom_id: p.id, description: `Locanix analysis — ${q.areaHa.toFixed(4)} ha`, amount: { currency_code: p.currency, value: p.amount } }],
        // GUEST_CHECKOUT opens PayPal's debit/credit card form instead of the login page.
        payment_source: { paypal: { experience_context: { ...context, user_action: "PAY_NOW", ...(method === "card" ? { landing_page: "GUEST_CHECKOUT" } : {}) } } },
      }, p.id);
    } else {
      const planId = process.env[p.plan === "regular" ? "PAYPAL_PLAN_REGULAR_ID" : "PAYPAL_PLAN_PRO_ID"];
      if (!planId) throw new BillingError("This subscription plan is not configured.", 503);
      // Guard against a stale plan ID: PayPal must bill exactly the price shown here.
      const plan = await paypal<{ status: string; billing_cycles?: { pricing_scheme?: { fixed_price?: Money } }[] }>(`/v1/billing/plans/${encodeURIComponent(planId)}`);
      if (plan.status !== "ACTIVE" || plan.billing_cycles?.length !== 1 || !matchMoney(plan.billing_cycles[0].pricing_scheme?.fixed_price, p)) {
        throw new BillingError("This subscription plan is not configured.", 503);
      }
      p.planId = planId;
      result = await paypal<Subscription>("/v1/billing/subscriptions", "POST", { plan_id: planId, custom_id: p.id, application_context: { ...context, user_action: "SUBSCRIBE_NOW" } }, p.id);
    }
    const approval = result.links?.find(l => ["approve", "payer-action"].includes(l.rel))?.href;
    if (!approval) throw new BillingError("PayPal did not provide an approval link.", 502);
    const approvedHost = paypalEnvironment() === "sandbox" ? "www.sandbox.paypal.com" : "www.paypal.com";
    if (new URL(approval).hostname !== approvedHost || new URL(approval).protocol !== "https:") throw new BillingError("Invalid PayPal approval link.", 502);
    p.providerId = result.id; p.status = result.status; p.approvalUrl = approval;
    return { id: p.id, approvalUrl: approval };
  });
}

function matchMoney(money: Money | undefined, p: Purchase) { return money?.currency_code === p.currency && Number(money.value) === Number(p.amount); }

export async function refreshPurchase(p: Purchase, capture = false) {
  if (!p.providerId) throw new BillingError("Checkout has not been created yet.", 409);
  if (p.plan === "payg") {
    let order = await paypal<Order>(`/v2/checkout/orders/${encodeURIComponent(p.providerId)}`);
    if (capture && order.status === "APPROVED") {
      await paypal(`/v2/checkout/orders/${encodeURIComponent(p.providerId)}/capture`, "POST", {}, `cap-${p.id.slice(0, 32)}`);
      // Validate against the full order, not whatever subset the capture response echoes back.
      order = await paypal<Order>(`/v2/checkout/orders/${encodeURIComponent(p.providerId)}`);
    }
    const unit = order.purchase_units?.[0];
    if (order.id !== p.providerId || order.purchase_units?.length !== 1 || unit?.custom_id !== p.id || !matchMoney(unit?.amount, p)) throw new BillingError("Payment details do not match the order.", 409);
    const captures = unit.payments?.captures ?? [];
    // Do not accept split/partial captures as a full payment.
    const full = captures.length === 1 && captures[0];
    if (full && matchMoney(full.amount, p)) {
      const latest = await paypal<Capture>(`/v2/payments/captures/${encodeURIComponent(full.id)}`);
      if (!matchMoney(latest.amount, p)) throw new BillingError("Payment amount does not match.", 409);
      p.captureId = latest.id; p.status = latest.status;
      if (["REFUNDED", "PARTIALLY_REFUNDED", "REVERSED", "DECLINED", "FAILED"].includes(latest.status)) p.revoked = true;
    } else p.status = order.status === "COMPLETED" ? "UNVERIFIED" : order.status;
    return;
  }
  const subscription = await paypal<Subscription>(`/v1/billing/subscriptions/${encodeURIComponent(p.providerId)}`);
  if (subscription.id !== p.providerId || subscription.custom_id !== p.id || subscription.plan_id !== p.planId) throw new BillingError("Subscription does not match the checkout.", 409);
  p.status = subscription.status;
  const end = new Date();
  const start = new Date(end.getTime() - 35 * 86400000);
  const query = new URLSearchParams({ start_time: start.toISOString(), end_time: end.toISOString() });
  const response = await paypal<{ transactions: Sale[] }>(`/v1/billing/subscriptions/${encodeURIComponent(p.providerId)}/transactions?${query}`);
  const sales = (response.transactions || []).filter(t => t.status === "COMPLETED" && matchMoney(t.amount_with_breakdown?.gross_amount, p)).sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const sale = sales[0];
  if (!sale) { p.expiresAt = 0; return; }
  const expires = oneMonthAfter(new Date(sale.time));
  if (p.periodId !== sale.id) { p.periodId = sale.id; p.used = {}; p.revoked = false; }
  p.expiresAt = expires.getTime();
}

/** Same day next month, clamped to that month's last day (31 Jan → 28/29 Feb). */
function oneMonthAfter(paidAt: Date) {
  const expires = new Date(paidAt);
  const day = expires.getUTCDate();
  expires.setUTCDate(1); expires.setUTCMonth(expires.getUTCMonth() + 1);
  const last = new Date(Date.UTC(expires.getUTCFullYear(), expires.getUTCMonth() + 1, 0)).getUTCDate();
  expires.setUTCDate(Math.min(day, last));
  if (!Number.isFinite(expires.getTime())) throw new BillingError("Invalid payment date.", 502);
  return expires;
}

/** The PayPal return page. Rupiah payments have their own page and are only reported here. */
export async function confirmCheckout(uid: string, id: string) {
  return billingTransaction(async state => {
    const p = state.purchases[id];
    if (!p || p.uid !== uid) throw new BillingError("Checkout not found.", 404);
    if (paidOnce(p)) {
      const waiting = p.provider === "qris" && p.status === "PENDING";
      return { paid: p.status === "SUCCESS", status: p.status, plan: p.plan, provider: p.provider, ...(waiting ? { paymentUrl: p.approvalUrl } : {}) };
    }
    await refreshPurchase(p, true);
    return { paid: purchaseActive(p), status: p.status, plan: p.plan, provider: p.provider ?? "paypal" };
  });
}

// ---------------------------------------------------------------------------
// QRIS (rupiah, lib/server/qris.ts): one-time payments. A monthly plan bought here
// is one month of access that does not renew; the next month is bought again.
// Each purchase shows one QRIS code at a time. A code can be paid for 30 minutes;
// after that the same purchase gets a new code, and the earlier codes are still
// checked for a while, in case a payment made just before expiry arrives late.
//
// QRIS Interactive may block an API key that checks too often, so every check is
// planned: automatically every minute while a code can be paid (the documented
// "every 60 seconds, at most 30 times"), once right after it expires, and a few
// times later; on request ("I have paid") or a webhook at most every 15 seconds.

type CheckMode = "auto" | "manual" | "hint" | "final";
const GRACE_MS = 2 * 60_000;
const LATE_WINDOW_MS = 2 * 3_600_000;
const LATE_GAP_MS = 20 * 60_000;
const MAX_CHECKS = 50;
const MAX_ASKED = 12;

/** Check gaps; the mock may use shorter ones (tests), the real API never does. */
function checkGaps() {
  const seconds = (name: string, fallback: number) => {
    const n = Number(process.env[name]);
    return qrisMock() && Number.isFinite(n) && n > 0 ? n * 1000 : fallback;
  };
  return { auto: seconds("QRIS_TEST_AUTO_CHECK_SEC", 60_000), manual: seconds("QRIS_TEST_MANUAL_CHECK_SEC", 15_000) };
}

/** The codes of a purchase that should be checked now, in this mode. */
function dueInvoices(p: Purchase, mode: CheckMode, now: number, invoiceId?: string): QrisPayment[] {
  if (p.provider !== "qris" || !p.qris) return [];
  const gaps = checkGaps();
  return [p.qris, ...(p.qrisOld ?? [])].filter(inv => {
    if (inv.paidAt || inv.checks >= MAX_CHECKS || now > inv.expiresAt + LATE_WINDOW_MS) return false;
    const current = inv === p.qris;
    const last = inv.lastCheckAt ?? 0;
    switch (mode) {
      case "final":
        // Before a code is replaced: one look after it expired.
        return current && p.status !== "SUCCESS" && now >= inv.expiresAt && last < inv.expiresAt;
      case "manual":
        return current && p.status !== "SUCCESS" && (inv.asked ?? 0) < MAX_ASKED && now - last >= gaps.manual;
      case "hint":
        return inv.invoiceId === invoiceId && (inv.asked ?? 0) < MAX_ASKED && now - last >= gaps.manual;
      case "auto":
        if (now < inv.expiresAt) return now - (inv.lastCheckAt ?? inv.createdAt) >= gaps.auto;
        if (last < inv.expiresAt) return true;
        if (now >= inv.expiresAt + GRACE_MS && last < inv.expiresAt + GRACE_MS) return true;
        return now - last >= LATE_GAP_MS;
    }
  });
}

/** QRIS wants the payment day (WIB): the day the code was made, or the next one when it ran past midnight. */
function checkDays(inv: QrisPayment, now: number): string[] {
  const first = inv.requestDate.slice(0, 10);
  const last = new Date(Math.min(now, inv.expiresAt + GRACE_MS) + 7 * 3_600_000).toISOString().slice(0, 10);
  return last === first ? [first] : [first, last];
}

function markPaid(p: Purchase, inv: QrisPayment, now: number) {
  p.status = "SUCCESS";
  p.paidAt = now;
  p.providerId = inv.invoiceId;
  p.periodId = inv.invoiceId;
  if (p.plan === "regular" || p.plan === "pro") { p.used = {}; p.expiresAt = oneMonthAfter(new Date(now)).getTime(); }
}

/**
 * Asks QRIS whether the purchase's codes are paid, when a check is due (see above).
 * The ledger is locked only to plan the check and to record its result, never during
 * the call itself. Returns false when no check was due.
 */
async function checkQris(id: string, mode: CheckMode, invoiceId?: string): Promise<boolean> {
  const plan = await billingTransaction(state => {
    const p = state.purchases[id];
    if (!p || p.provider !== "qris" || !p.qris) return null;
    const now = Date.now();
    // Past every check (or out of checks): the code simply lapsed.
    if (p.status === "PENDING" && (now > p.qris.expiresAt + LATE_WINDOW_MS || (now >= p.qris.expiresAt && p.qris.checks >= MAX_CHECKS))) p.status = "EXPIRED";
    const due = dueInvoices(p, mode, now, invoiceId);
    if (!due.length) return null;
    for (const inv of due) {
      inv.checks += 1;
      inv.lastCheckAt = now;
      if (mode === "manual" || mode === "hint") inv.asked = (inv.asked ?? 0) + 1;
    }
    return { amount: Number(p.amount), due: due.map(inv => ({ invoiceId: inv.invoiceId, days: checkDays(inv, now) })) };
  });
  if (!plan) return false;
  const paid: { invoiceId: string; method: string }[] = [];
  for (const d of plan.due) {
    for (const day of d.days) {
      const r = await checkQrisStatus(d.invoiceId, plan.amount, day);
      if (r.paid) { paid.push({ invoiceId: d.invoiceId, method: r.method }); break; }
    }
  }
  const activate = await billingTransaction(state => {
    const p = state.purchases[id];
    const now = Date.now();
    for (const r of paid) {
      const inv = [p.qris, ...(p.qrisOld ?? [])].find(i => i?.invoiceId === r.invoiceId);
      if (!inv || inv.paidAt) continue;
      inv.paidAt = now;
      inv.paidBy = r.method;
      if (p.status === "SUCCESS") {
        // Paid twice (an earlier code paid late, and the new one too). QRIS has no refund API.
        console.warn(`[qris] purchase ${p.id} was paid again (invoice ${inv.invoiceId}); refund it by hand`);
        continue;
      }
      markPaid(p, inv, now);
    }
    const inv = p.qris!;
    if (p.status === "PENDING" && !inv.paidAt && now >= inv.expiresAt && (inv.lastCheckAt ?? 0) >= inv.expiresAt) p.status = "EXPIRED";
    return p.status === "SUCCESS" && p.plan === "enterprise" && !p.activatedAt;
  });
  if (activate) await activateEnterprise(id).catch(e => console.error(`[qris] Enterprise activation of ${id} failed, will retry:`, errorText(e)));
  return true;
}

/** Applies a paid Enterprise offer to the plan (once; retried by the sweeper until it works). */
async function activateEnterprise(id: string) {
  const p = (await readBillingState()).purchases[id];
  if (!p || p.plan !== "enterprise" || p.status !== "SUCCESS" || p.activatedAt || !p.offerId) return;
  await activateOfferPayment({ offerId: p.offerId, purchaseId: p.id, amountIdr: Number(p.amount) });
  await billingTransaction(state => { const q = state.purchases[id]; if (q) q.activatedAt = Date.now(); });
}

const trxNumber = (id: string, n: number) => `LCX${id.replace(/-/g, "").slice(0, 16).toUpperCase()}${n}`;
const MAX_CODES = 10;

type Started = { id: string; approvalUrl: string } | { id: string; paid: true };

/**
 * Shows the purchase's QRIS code: the current one while it can be paid, or a new one
 * once it expired unpaid (after one last check). Creating a code is a call to QRIS
 * outside the ledger lock; a marker keeps a second request from creating another.
 */
async function startQris(id: string): Promise<Started> {
  await checkQris(id, "final");
  const before = (await readBillingState()).purchases[id];
  // A new code for an Enterprise offer only while the offer is open.
  if (before?.plan === "enterprise" && before.qris && before.status === "EXPIRED") await openOffer(before.uid, before.offerId);
  const step = await billingTransaction((state): { done: Started } | { create: { trx: string; amount: number } } => {
    const p = state.purchases[id];
    const now = Date.now();
    if (p.status === "SUCCESS") return { done: { id, paid: true } };
    if (p.qris && now < p.qris.expiresAt) return { done: { id, approvalUrl: p.approvalUrl! } };
    if (p.qris && p.status !== "EXPIRED") throw new BillingError("Checking the last QRIS code. Please retry in a moment.", 409);
    if (p.qrisStartedAt && now - p.qrisStartedAt < 30_000) throw new BillingError("The QRIS code is being created. Please retry in a few seconds.", 409);
    const codes = (p.qrisOld?.length ?? 0) + (p.qris ? 1 : 0);
    if (codes >= MAX_CODES) throw new BillingError("Too many QRIS codes for this payment. Please start the checkout again.", 409);
    if (p.qris) {
      // Renewing: what the code pays for must still be needed.
      if (p.plan === "payg") {
        const covered = coveredKeys(state, p.uid);
        if (p.plots.every(plot => covered.has(plot.key))) throw new BillingError("These plots are already paid for. Run the analysis from Plots.", 409);
      } else if (p.plan !== "enterprise" && Object.values(state.purchases).some(o => o.id !== p.id && o.uid === p.uid && blocksNewPlan(o, now))) {
        throw new BillingError("You already have an active monthly plan.", 409);
      }
    }
    p.qrisStartedAt = now;
    p.qrisAttempts = (p.qrisAttempts ?? 0) + 1;
    return { create: { trx: trxNumber(p.id, codes + 1), amount: Number(p.amount) } };
  });
  if ("done" in step) return step.done;
  const { trx, amount } = step.create;
  let invoice: QrisInvoice;
  try {
    invoice = await createQrisInvoice(trx, amount);
  } catch (e) {
    await billingTransaction(state => { delete state.purchases[id].qrisStartedAt; });
    throw e;
  }
  return billingTransaction((state): Started => {
    const p = state.purchases[id];
    delete p.qrisStartedAt;
    // Paid meanwhile (an earlier code): the new code is never shown.
    if (p.status === "SUCCESS") return { id, paid: true };
    if (p.qris) (p.qrisOld ??= []).push(p.qris);
    p.qris = { ...invoice, trxNumber: trx, createdAt: Date.now(), checks: 0 };
    p.providerId = invoice.invoiceId;
    p.status = "PENDING";
    p.approvalUrl = `/checkout/qris/${p.id}`;
    return { id, approvalUrl: p.approvalUrl };
  });
}

async function openOffer(uid: string, offerId: string | undefined) {
  try {
    return await offerForCheckout(uid, offerId ?? "");
  } catch (e) {
    if (e instanceof EnterpriseError) throw new BillingError(e.message, e.status);
    throw e;
  }
}

/** Pays an Enterprise offer (priced for this account by an administrator) with QRIS. */
export async function createEnterpriseCheckout(uid: string, input: { offerId?: unknown; requestId?: unknown }) {
  if (!validId(input.offerId)) throw new BillingError("Offer not found.", 404);
  if (!validId(input.requestId)) throw new BillingError("Invalid checkout request.");
  if (!qrisConfigured()) throw new BillingError("QRIS payments are not available yet.", 503);
  const offer = await openOffer(uid, input.offerId);
  if (offer.priceIdr > qrisMaxAmount()) throw new BillingError(`One QRIS payment can be at most ${rupiah(qrisMaxAmount())}. Please contact us to pay this offer by bank transfer.`, 409);
  const amount = String(offer.priceIdr);
  const requestId = input.requestId;
  const id = await billingTransaction(state => {
    const now = Date.now();
    const mine = Object.values(state.purchases).filter(p => p.uid === uid && p.plan === "enterprise" && p.offerId === offer.id);
    if (mine.some(p => p.status === "SUCCESS")) throw new BillingError("This offer is paid. Your Enterprise plan is being updated.", 409);
    const existing = state.purchases[requestId];
    if (existing) {
      if (existing.uid !== uid || existing.plan !== "enterprise" || existing.offerId !== offer.id || existing.amount !== amount) throw new BillingError("Checkout request does not match.", 409);
      return existing.id;
    }
    // One payment per offer: continue the one already started.
    const started = mine.find(p => p.status === "PENDING" || p.status === "EXPIRED" || (p.status === "CREATING" && !abandoned(p, now)));
    if (started) return started.id;
    state.purchases[requestId] = {
      id: requestId, uid, plan: "enterprise", amount, currency: "IDR", plots: [], createdAt: now, status: "CREATING", used: {},
      method: "qris", provider: "qris", providerEnv: qrisEnvironment()!, offerId: offer.id, offer: { quotaHa: offer.quotaHa, months: offer.months },
    };
    return requestId;
  });
  return startQris(id);
}

function purchaseTitle(p: Purchase): string {
  if (p.plan === "enterprise") {
    const quota = p.offer?.quotaHa;
    const months = p.offer?.months ?? 0;
    const ha = quota == null ? "no hectare limit" : `${quota.toLocaleString("en-US", { maximumFractionDigits: 2 })} ha`;
    return `Enterprise plan · ${ha} · ${months} month${months === 1 ? "" : "s"}`;
  }
  if (p.plan === "payg") {
    const ha = p.plots.reduce((s, plot) => s + plot.areaHa, 0);
    return `Pay-as-you-go analysis · ${p.plots.length} plot${p.plots.length === 1 ? "" : "s"} · ${ha.toFixed(4)} ha`;
  }
  return `${p.plan === "pro" ? "Professional" : "Regular"} plan · one month · ${QUOTAS[p.plan as "regular" | "pro"]} ha`;
}

/**
 * The QRIS payment page: the code, and whether it is paid. `check` asks QRIS when a
 * check is due ("auto": the page's polling; "manual": the "I have paid" button).
 */
export async function qrisPaymentView(uid: string, id: string, opts: { check?: "auto" | "manual"; image?: boolean } = {}): Promise<QrisView> {
  const owned = (await readBillingState()).purchases[id];
  if (!owned || owned.uid !== uid || owned.provider !== "qris") throw new BillingError("Payment not found.", 404);
  if (opts.check) {
    try {
      await checkQris(id, opts.check);
    } catch (e) {
      if (opts.check === "manual") throw e;
      console.error("[qris] status check failed:", e instanceof BillingError ? e.message : errorText(e));
    }
  }
  let p = (await readBillingState()).purchases[id];
  if (p.status === "SUCCESS" && p.plan === "enterprise" && !p.activatedAt) {
    await activateEnterprise(id).catch(e => console.error(`[qris] Enterprise activation of ${id} failed, will retry:`, errorText(e)));
    p = (await readBillingState()).purchases[id];
  }
  const inv = p.qris;
  const now = Date.now();
  const status: QrisView["status"] =
    p.status === "SUCCESS" ? "paid" : !inv ? "creating" : p.status === "EXPIRED" || now >= inv.expiresAt ? "expired" : "pending";
  return {
    id: p.id,
    plan: p.plan,
    title: purchaseTitle(p),
    status,
    activated: p.plan !== "enterprise" || !!p.activatedAt,
    amount: Number(p.amount),
    invoiceId: inv?.invoiceId ?? null,
    merchant: inv?.merchant ?? "",
    nmid: inv?.nmid ?? "",
    expiresAt: inv?.expiresAt ?? null,
    serverNow: now,
    checkAgainAt: inv?.lastCheckAt ? inv.lastCheckAt + checkGaps().manual : now,
    ...(opts.image && inv && status === "pending" ? { image: await qrisImage(inv.content) } : {}),
    paidAt: p.paidAt ?? null,
    next: p.plan === "enterprise" ? "/dashboard/enterprise" : "/dashboard",
    sandbox: p.providerEnv === "sandbox",
    testPayUrl: qrisMock() && inv && status === "pending" ? `/api/qris-mock/pay?invid=${encodeURIComponent(inv.invoiceId)}` : null,
  };
}

/** A new code for an expired one (same purchase and amount). */
export async function renewQris(uid: string, id: string): Promise<QrisView> {
  const p = (await readBillingState()).purchases[id];
  if (!p || p.uid !== uid || p.provider !== "qris") throw new BillingError("Payment not found.", 404);
  await startQris(id);
  return qrisPaymentView(uid, id, { image: true });
}

/** The QRIS webhook only names an invoice: it is a reason to check, never proof of payment. */
export async function qrisWebhook(invoiceId: string, status: string): Promise<"checked" | "skipped" | "unknown"> {
  const state = await readBillingState();
  const p = Object.values(state.purchases).find(x => x.provider === "qris" && [x.qris, ...(x.qrisOld ?? [])].some(inv => inv?.invoiceId === invoiceId));
  if (!p) return "unknown";
  if (!["success", "paid"].includes(status)) return "skipped";
  return (await checkQris(p.id, "hint", invoiceId)) ? "checked" : "skipped";
}

/** Run by the sweeper (lib/server/qrisSweeper.ts): due checks, and Enterprise activations to retry. */
export async function sweepQrisPayments() {
  const state = await readBillingState();
  const now = Date.now();
  for (const p of Object.values(state.purchases)) {
    if (p.provider !== "qris") continue;
    try {
      if (p.plan === "enterprise" && p.status === "SUCCESS" && !p.activatedAt) await activateEnterprise(p.id);
      if (dueInvoices(p, "auto", now).length) await checkQris(p.id, "auto");
    } catch (e) {
      console.error(`[qris] background check of ${p.id} failed:`, e instanceof BillingError ? e.message : errorText(e));
    }
  }
}

export async function cancelSubscription(uid: string, id: string) {
  return billingTransaction(async state => {
    const p = state.purchases[id];
    if (!p || p.uid !== uid || p.plan === "payg" || p.plan === "enterprise") throw new BillingError("Subscription not found.", 404);
    if (paidOnce(p)) throw new BillingError("This month was paid once and does not renew, so there is nothing to cancel.", 409);
    if (p.providerId && !["CANCELLED", "EXPIRED"].includes(p.status)) {
      // PayPal only cancels ACTIVE/SUSPENDED subscriptions. One never approved (APPROVAL_PENDING)
      // has nothing to cancel at PayPal and simply lapses there, so only close it locally.
      const current = await paypal<Subscription>(`/v1/billing/subscriptions/${encodeURIComponent(p.providerId)}`);
      if (current.id !== p.providerId || current.custom_id !== p.id) throw new BillingError("Subscription does not match the checkout.", 409);
      if (current.status === "APPROVED") throw new BillingError("PayPal is still activating this subscription. Please retry in a minute.", 409);
      if (["ACTIVE", "SUSPENDED"].includes(current.status)) {
        await paypal(`/v1/billing/subscriptions/${encodeURIComponent(p.providerId)}/cancel`, "POST", { reason: "Customer requested cancellation in Locanix" });
      }
      if (current.status === "EXPIRED") { p.status = "EXPIRED"; return { cancelled: true }; }
    }
    p.status = "CANCELLED";
    return { cancelled: true };
  });
}

/** A single transaction processes each verified event; retries are safe. */
export async function processBillingEvent(event: { id: string; event_type: string; resource: Record<string, unknown> }) {
  return billingTransaction(async state => {
    if (state.events[event.id]) return;
    const r = event.resource as { id?: string; billing_agreement_id?: string; custom_id?: string; supplementary_data?: { related_ids?: { order_id?: string; capture_id?: string } }; sale_id?: string; links?: { rel: string; href: string }[] };
    const related = r.supplementary_data?.related_ids;
    const up = r.links?.find(l => l.rel === "up")?.href;
    const captureId = related?.capture_id || (up?.match(/\/v2\/payments\/captures\/([A-Z0-9]+)(?:\?|$)/)?.[1]);
    // PayPal events only ever concern PayPal purchases.
    const purchase = Object.values(state.purchases).filter(p => (p.provider ?? "paypal") === "paypal").find(p =>
      (p.providerId && (p.providerId === r.billing_agreement_id || p.providerId === related?.order_id || p.providerId === r.id)) ||
      (p.captureId && (p.captureId === r.id || p.captureId === captureId)) || (p.periodId && (p.periodId === r.id || p.periodId === r.sale_id)) || p.id === r.custom_id);
    if (purchase) {
      await refreshPurchase(purchase);
      if (event.event_type === "PAYMENT.CAPTURE.REVERSED" || event.event_type === "PAYMENT.CAPTURE.REFUNDED") purchase.revoked = true;
      if (["PAYMENT.SALE.REVERSED", "PAYMENT.SALE.REFUNDED"].includes(event.event_type) && (purchase.periodId === r.id || purchase.periodId === r.sale_id)) purchase.revoked = true;
    }
    state.events[event.id] = Date.now();
  });
}

function coverage(state: BillingState, uid: string, plots: BilledPlot[], commit: boolean, legacyFreeUsed = 0) {
  const own = Object.values(state.purchases).filter(p => p.uid === uid && purchaseActive(p));
  const paygKeys = new Set(own.filter(p => p.plan === "payg").flatMap(p => p.plots.map(plot => plot.key)));
  const uncovered = plots.filter(p => !paygKeys.has(p.key));
  if (!uncovered.length) return "paid";
  for (const subscription of own.filter(p => p.plan !== "payg")) {
    const fresh = uncovered.filter(p => subscription.used[p.key] === undefined);
    const total = Object.values(subscription.used).reduce((s, n) => s + n, 0) + fresh.reduce((s, p) => s + p.areaHa, 0);
    if (total <= QUOTAS[subscription.plan as "regular" | "pro"] + 1e-8) {
      if (commit) for (const p of fresh) subscription.used[p.key] = p.areaHa;
      return "paid";
    }
  }
  const free = state.free[uid] || {};
  const fresh = uncovered.filter(p => free[p.key] === undefined);
  const total = legacyFreeUsed + Object.values(free).reduce((s, n) => s + n, 0) + fresh.reduce((s, p) => s + p.areaHa, 0);
  if (total <= FREE_QUOTA_HA + 1e-8) {
    if (commit) { for (const p of fresh) free[p.key] = p.areaHa; state.free[uid] = free; }
    return "report";
  }
  return "payment";
}

/** Hectares used on the free tier (ledger entries, one per distinct plot). */
export async function freeUsedHa(uid: string) {
  return billingTransaction(state => Object.values(state.free[uid] || {}).reduce((s, n) => s + n, 0));
}

export async function authorizePlots(uid: string, plots: BilledPlot[], commit = false, legacyFreeUsed = 0) {
  return billingTransaction(state => coverage(state, uid, plots, commit, legacyFreeUsed));
}
