import { randomUUID } from "node:crypto";
import type { Browser } from "@playwright/test";
import { expect, test, type Page } from "./fixtures";
import { LARGE_PLOT, SMALL_PLOT, seedPlots, signedInAccount, type Account } from "./helpers";

/**
 * Rupiah payments against the built-in mock QRIS Interactive (playwright.config.ts):
 * it creates real-looking QRIS codes, can be "paid" like a banking app would, with or
 * without the webhook, and counts every status check. Checks may come every few
 * seconds here instead of every minute.
 */

type MockInvoice = { invoiceId: string; amount: number; checks: number; paidAt?: number; webhookStatus?: number };
const mockInvoice = async (page: Page, invoiceId: string): Promise<MockInvoice> => (await page.request.get(`/api/qris-mock/invoices?invid=${invoiceId}`)).json();
const billing = async (page: Page) => (await page.request.get("/api/paypal/checkout")).json();
const amount = (page: Page, text: string) => page.getByText(text, { exact: true }).first();
/** Pays a code on the mock, as a banking app would; the webhook is optional. */
const payCode = (page: Page, invoiceId: string, webhook = true) => page.request.post(`/api/qris-mock/pay?invid=${invoiceId}&webhook=${webhook ? 1 : 0}`);

async function invoiceOnPage(page: Page): Promise<string> {
  const text = await page.getByText(/Invoice \d+/).textContent();
  return text!.match(/Invoice (\d+)/)![1];
}

/** From checkout to the QRIS page; returns the code's invoice number. */
async function toQris(page: Page): Promise<string> {
  await page.getByRole("button", { name: "Show QRIS code" }).click();
  await page.waitForURL(/\/checkout\/qris\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("img", { name: /^QRIS code to pay Rp/ })).toBeVisible();
  return invoiceOnPage(page);
}

let account: Account;
test.beforeEach(async ({ page }) => {
  account = await signedInAccount(page, "qris");
});

test("pay as you go in rupiah: a QRIS code, the webhook, and access", async ({ page, baseURL }) => {
  await seedPlots(page, [SMALL_PLOT], baseURL!);
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  // 0.0895… ha × Rp88.200: above the Rp1.000 minimum, so charged exactly.
  await expect(amount(page, "Rp7.897")).toBeVisible();
  await expect(page.getByText(/minimum of Rp/)).toHaveCount(0);
  await expect(page.getByRole("radio", { name: /^QRIS/ })).toHaveAttribute("aria-checked", "true");
  expect((await billing(page)).paid).toBe(false);

  const invoiceId = await toQris(page);
  await expect(page.getByTestId("qris-amount")).toHaveText("Rp7.897");
  await expect(page.getByText("Pay-as-you-go analysis · 1 plot · 0.0895 ha")).toBeVisible();
  await expect(page.getByText(/The code expires in (29|30):\d\d/)).toBeVisible();
  await expect(page.getByText("Merchant LOCANIX TEST")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download QR code" })).toHaveAttribute("download", `locanix-qris-${invoiceId}.png`);
  // A banking app would show this amount: the code carries it.
  expect(await mockInvoice(page, invoiceId)).toMatchObject({ amount: 7897 });

  expect((await payCode(page, invoiceId)).ok()).toBeTruthy();
  await expect(page.getByText("Payment received. Taking you to your workspace…")).toBeVisible();
  await page.waitForURL(/\/dashboard$/);
  expect((await billing(page)).paid).toBe(true);
  const paid = await mockInvoice(page, invoiceId);
  expect(paid.webhookStatus).toBe(200);
  expect(paid.paidAt).toBeTruthy();
});

test("plots already paid for are not charged again", async ({ page, baseURL }) => {
  await seedPlots(page, [SMALL_PLOT], baseURL!);
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  await payCode(page, await toQris(page));
  await page.waitForURL(/\/dashboard$/);

  const quote = async (rings: [number, number][][]) =>
    page.request.post("/api/paypal/checkout", { data: { action: "quote", plan: "payg", currency: "USD", plots: rings.map((ring) => ({ ring })) } });
  const both = await (await quote([SMALL_PLOT, LARGE_PLOT])).json();
  const large = await (await quote([LARGE_PLOT])).json();
  expect(both).toMatchObject({ count: 1, skipped: 1, amount: large.amount });
  const paidOnly = await quote([SMALL_PLOT]);
  expect(paidOnly.status()).toBe(400);
  expect((await paidOnly.json()).error).toMatch(/already paid for/);
});

test("a rupiah monthly plan is one month, has nothing to cancel, and blocks a second plan", async ({ page }) => {
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  await page.getByRole("radio", { name: /^Regular/ }).click();
  await expect(amount(page, "Rp522.000")).toBeVisible();
  await expect(page.getByRole("radio", { name: /^QRIS/ })).toContainText("1 month");
  await expect(page.getByText(/does not renew/).first()).toBeVisible();
  const invoiceId = await toQris(page);
  await expect(page.getByText("Regular plan · one month · 100 ha")).toBeVisible();
  await payCode(page, invoiceId);
  await page.waitForURL(/\/dashboard$/);

  const sub = (await billing(page)).subscriptions.find((s: { plan: string }) => s.plan === "regular");
  expect(sub).toMatchObject({ provider: "qris", status: "SUCCESS", active: true, remainingHa: 100 });
  const days = (sub.expiresAt - Date.now()) / 86400000;
  expect(days).toBeGreaterThan(27);
  expect(days).toBeLessThan(32);

  await page.goto("/checkout");
  await expect(page.getByText(/regular — paid/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel subscription" })).toHaveCount(0);

  await page.getByRole("button", { name: "IDR" }).click();
  await page.getByRole("radio", { name: /^Professional/ }).click();
  await expect(amount(page, "Rp1.782.000")).toBeVisible();
  await page.getByRole("button", { name: "Show QRIS code" }).click();
  await expect(page.getByText(/already have a subscription or pending checkout/)).toBeVisible();
});

test("without the webhook, checking finds the payment, even with the page closed", async ({ page, baseURL }) => {
  await seedPlots(page, [SMALL_PLOT], baseURL!);
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  const invoiceId = await toQris(page);
  const paymentPage = page.url();

  // "I have paid" before paying: nothing yet.
  await page.getByRole("button", { name: "I have paid, check now" }).click();
  await expect(page.getByText(/^Not paid yet/)).toBeVisible();
  expect((await billing(page)).paid).toBe(false);

  await page.goto("/checkout");
  expect((await payCode(page, invoiceId, false)).ok()).toBeTruthy();
  await expect.poll(async () => (await billing(page)).paid, { timeout: 30_000 }).toBe(true);
  const invoice = await mockInvoice(page, invoiceId);
  expect(invoice.webhookStatus).toBeUndefined();
  expect(invoice.checks).toBeGreaterThan(0);

  await page.goto(paymentPage);
  await expect(page.getByText(/^Payment received/)).toBeVisible();
});

test("status checks are limited, whoever asks", async ({ page, baseURL }) => {
  await seedPlots(page, [SMALL_PLOT], baseURL!);
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  const invoiceId = await toQris(page);
  const id = page.url().split("/").pop()!;

  // Five "I have paid" requests in a row reach QRIS once (an automatic check may add one).
  const before = (await mockInvoice(page, invoiceId)).checks;
  const manual = async () => (await page.request.post("/api/paypal/checkout", { data: { action: "qris", id, check: "manual" } })).json();
  const first = await manual();
  for (let i = 0; i < 4; i++) await manual();
  expect((await mockInvoice(page, invoiceId)).checks - before).toBeLessThanOrEqual(2);
  expect(first.checkAgainAt).toBeGreaterThan(first.serverNow);

  // So do webhooks, which are never signed: a forged one only causes a check, and unlocks nothing.
  const post = (data: unknown) => page.request.post("/api/qris/callback", { data });
  expect((await page.request.get("/api/qris/callback")).ok()).toBeTruthy();
  expect((await post({})).status()).toBe(200);
  expect((await post({ invoice: "99999999", qris_status: "success" })).status()).toBe(200);
  expect((await post("x".repeat(20_000))).status()).toBe(413);
  const beforeHints = (await mockInvoice(page, invoiceId)).checks;
  for (let i = 0; i < 5; i++) expect((await post({ invoice: invoiceId, qris_status: "success" })).status()).toBe(200);
  expect((await mockInvoice(page, invoiceId)).checks - beforeHints).toBeLessThanOrEqual(2);
  expect((await billing(page)).paid).toBe(false);
});

test("an expired code can't be paid; the same payment gets a new code", async ({ page, baseURL }) => {
  await seedPlots(page, [SMALL_PLOT], baseURL!);
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  // The next code is made 29.5 minutes old: 30 seconds left.
  expect((await page.request.post("/api/qris-mock/next?ageMinutes=29.5")).ok()).toBeTruthy();
  const first = await toQris(page);
  const paymentPage = page.url();
  await expect(page.getByText(/This QRIS code expired/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("img", { name: /^QRIS code/ })).toHaveCount(0);
  expect((await payCode(page, first)).status()).toBe(409);

  await page.getByRole("button", { name: "Show a new code" }).click();
  await expect(page.getByRole("img", { name: "QRIS code to pay Rp7.897" })).toBeVisible();
  const second = await invoiceOnPage(page);
  expect(second).not.toBe(first);
  expect(page.url()).toBe(paymentPage);

  // Checkout continues this payment too, rather than starting another.
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  await page.getByRole("button", { name: "Show QRIS code" }).click();
  await page.waitForURL(paymentPage);
  expect(await invoiceOnPage(page)).toBe(second);

  await payCode(page, second);
  await page.waitForURL(/\/dashboard$/);
  expect((await billing(page)).paid).toBe(true);
});

test("above Rp10.000.000, rupiah can't be paid with QRIS", async ({ page, baseURL }) => {
  await seedPlots(page, [LARGE_PLOT], baseURL!);
  await page.goto("/checkout");
  await page.getByRole("button", { name: "IDR" }).click();
  const qris = page.getByRole("radio", { name: /^QRIS/ });
  await expect(qris).toContainText("Over the QRIS limit");
  await expect(qris).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByText(/One QRIS payment can be at most Rp10\.000\.000/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Over the QRIS limit" })).toBeDisabled();

  const quote = await (
    await page.request.post("/api/paypal/checkout", { data: { action: "quote", plan: "payg", currency: "IDR", plots: [{ ring: LARGE_PLOT }] } })
  ).json();
  expect(quote.overLimit).toBe(true);
  const create = await page.request.post("/api/paypal/checkout", {
    data: { action: "create", plan: "payg", method: "qris", currency: "IDR", plots: [{ ring: LARGE_PLOT }], amount: quote.amount, requestId: randomUUID() },
  });
  expect(create.status()).toBe(400);
  expect((await create.json()).error).toMatch(/at most Rp10\.000\.000/);
});

/* ------------------------------------------------------------------------ */
/*  Enterprise offers (PostgreSQL)                                          */
/* ------------------------------------------------------------------------ */

async function adminSession(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signedInAccount(page, "qris-admin", "admin.example.test");
  return page;
}

async function offer(admin: Page, fields: { email: string; price: string; hectares: string; months: string; message?: string }) {
  await admin.goto("/dashboard/admin");
  const form = admin.getByRole("form", { name: "Offer a plan, paid with QRIS" });
  await form.getByLabel("Customer email").fill(fields.email);
  await form.getByLabel("Price (Rp)").fill(fields.price);
  await form.getByLabel(/^Hectares/).fill(fields.hectares);
  await form.getByLabel("Months").fill(fields.months);
  await form.getByLabel(/^Message/).fill(fields.message ?? "");
  await form.getByRole("button", { name: "Create offer" }).click();
  return form;
}

const me = async (page: Page) => (await page.request.get("/api/enterprise/me")).json();

test("an Enterprise offer is paid with QRIS and starts, then extends, the plan", async ({ page, browser }) => {
  test.skip(!process.env.E2E_DATABASE_URL, "Enterprise offers need PostgreSQL: set E2E_DATABASE_URL (see e2e/README.md).");
  const email = account.email.toLowerCase();
  const admin = await adminSession(browser);

  // Above what one QRIS payment can take: granted directly instead, after a bank transfer.
  let form = await offer(admin, { email, price: "12000000", hectares: "1000", months: "12" });
  await expect(form.getByRole("alert")).toContainText("QRIS takes at most Rp10.000.000 in one payment");
  form = await offer(admin, { email, price: "9.500.000", hectares: "1000", months: "12", message: "Contract 2027" });
  await expect(form.getByRole("status")).toHaveText(`Offered Rp9.500.000 to ${email}. They pay it in Billing.`);

  // The customer sees it in Enterprise and pays it in Billing.
  await page.goto("/dashboard/enterprise");
  await expect(page.getByText("Your Enterprise offer is ready")).toBeVisible();
  await page.getByRole("link", { name: "View offer in Billing" }).click();
  await page.waitForURL(/\/checkout#enterprise$/);
  const section = page.getByRole("region", { name: "Enterprise" });
  await expect(section).toContainText("Rp9.500.000");
  await expect(section).toContainText("Enterprise plan · 1,000 ha · 12 months");
  await expect(section).toContainText("Contract 2027");
  await section.getByRole("button", { name: "Pay Rp9.500.000 with QRIS" }).click();
  await page.waitForURL(/\/checkout\/qris\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("qris-amount")).toHaveText("Rp9.500.000");
  await expect(page.getByText("Enterprise plan · 1,000 ha · 12 months")).toBeVisible();
  await expect(page.getByText(/E-wallets often limit one payment to Rp2\.000\.000/)).toBeVisible();
  const invoiceId = await invoiceOnPage(page);

  // Back in Billing, the same payment continues.
  await page.goto("/checkout");
  await section.getByRole("link", { name: "Continue payment" }).click();
  await page.waitForURL(/\/checkout\/qris\//);
  expect(await invoiceOnPage(page)).toBe(invoiceId);

  expect((await payCode(page, invoiceId)).ok()).toBeTruthy();
  await page.waitForURL(/\/dashboard\/enterprise$/);
  await expect(page.getByRole("heading", { name: "New dataset" })).toBeVisible();
  const first = await me(page);
  expect(first.plan).toMatchObject({ quotaHa: 1000, usedHa: 0 });
  expect(first.offers).toBe(0);
  const days = (first.plan.expiresAt - Date.now()) / 86400000;
  expect(days).toBeGreaterThan(360);
  expect(days).toBeLessThan(370);

  // A second offer adds its hectares and months to the active plan.
  form = await offer(admin, { email, price: "1000", hectares: "500", months: "1" });
  await expect(form.getByRole("status")).toContainText("Offered Rp1.000");
  const second = (await billing(page)).offers[0];
  const started = await (await page.request.post("/api/paypal/checkout", { data: { action: "enterprise", offerId: second.id, requestId: randomUUID() } })).json();
  const view = await (await page.request.post("/api/paypal/checkout", { data: { action: "qris", id: started.id } })).json();
  await payCode(page, view.invoiceId);
  await expect.poll(async () => (await me(page)).plan.quotaHa, { timeout: 30_000 }).toBe(1500);
  const extended = (await me(page)).plan;
  expect(extended.id).toBe(first.plan.id);
  const added = (extended.expiresAt - first.plan.expiresAt) / 86400000;
  expect(added).toBeGreaterThanOrEqual(28);
  expect(added).toBeLessThanOrEqual(31);

  // An offer withdrawn before it is paid can't be paid.
  form = await offer(admin, { email, price: "5000", hectares: "10", months: "1" });
  await expect(form.getByRole("status")).toContainText("Offered Rp5.000");
  const third = (await billing(page)).offers[0];
  const offers = admin.getByRole("region", { name: "Offers" });
  admin.once("dialog", (dialog) => dialog.accept());
  await offers.getByRole("button", { name: "Withdraw" }).click();
  await expect(offers.getByText("withdrawn", { exact: true })).toBeVisible();
  expect((await billing(page)).offers).toHaveLength(0);
  const refused = await page.request.post("/api/paypal/checkout", { data: { action: "enterprise", offerId: third.id, requestId: randomUUID() } });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toMatch(/withdrawn/);

  // The administrator sees both payments, and the plan they made.
  await expect(offers.getByText("paid", { exact: true })).toHaveCount(2);
  await expect(admin.getByRole("region", { name: "Plans" })).toContainText("QRIS payment");
});
