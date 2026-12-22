import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BillingError, paypalConfigured } from "./paypal";
import { qrisEnvironment } from "./qris";
import { dataDir } from "./dataDir";

/** "enterprise": an Enterprise offer paid with QRIS (the plan itself lives in PostgreSQL). */
export type Plan = "payg" | "regular" | "pro" | "enterprise";
/** "card": PayPal's guest card form (no PayPal account); "paypal": PayPal login;
 *  "qris": a QRIS code in rupiah; "duitku": Duitku's hosted page (removed, kept for older records). */
export type PayMethod = "paypal" | "card" | "qris" | "duitku";
export type BilledPlot = { key: string; areaHa: number };
/** One QRIS code shown for a purchase, and the status checks made for it. */
export type QrisPayment = {
  invoiceId: string;
  trxNumber: string;
  content: string;
  requestDate: string;
  nmid: string;
  merchant: string;
  createdAt: number;
  expiresAt: number;
  /** Status checks sent to QRIS for this code (they are limited, see billing.ts). */
  checks: number;
  /** Of those, checks asked for ("I have paid", webhook). */
  asked?: number;
  lastCheckAt?: number;
  paidAt?: number;
  /** The app the customer paid with, as QRIS reports it. */
  paidBy?: string;
};
export type Purchase = {
  id: string; uid: string; plan: Plan; amount: string; currency: string;
  plots: BilledPlot[]; createdAt: number; providerId?: string; approvalUrl?: string;
  planId?: string; status: string; captureId?: string; revoked?: boolean;
  periodId?: string; expiresAt?: number; used: Record<string, number>;
  method?: PayMethod; // absent on records from before card payments (= "paypal")
  provider?: "paypal" | "duitku" | "qris"; // absent = "paypal"
  providerEnv?: string; paidAt?: number; checkedAt?: number;
  /** The QRIS code shown now, and the earlier (expired) codes of this purchase. */
  qris?: QrisPayment;
  qrisOld?: QrisPayment[];
  /** A QRIS code is being created (since then), so a second request waits. */
  qrisStartedAt?: number;
  qrisAttempts?: number;
  /** Enterprise: the offer paid for, what it grants, and when the plan was updated. */
  offerId?: string;
  offer?: { quotaHa: number | null; months: number };
  activatedAt?: number;
};

/**
 * One ledger per environment, so test payments never unlock live access. QRIS has no
 * test system, so its payments are live (the local mock is "sandbox"). PayPal counts
 * only when it is set up, and must then be in the same environment.
 */
export function billingEnvironment(): "sandbox" | "live" {
  const paypal = paypalConfigured() ? (process.env.PAYPAL_ENV as "sandbox" | "live") : null;
  const qris = qrisEnvironment();
  if (paypal && qris && paypal !== qris) {
    throw new BillingError("Payments are misconfigured: QRIS takes real payments, so PayPal must be live too (or not set up).", 503);
  }
  const env = paypal ?? qris ?? process.env.PAYPAL_ENV;
  if (env === "sandbox" || env === "live") return env;
  throw new BillingError("Payments are not configured.", 503);
}
export type BillingState = {
  purchases: Record<string, Purchase>;
  events: Record<string, number>;
  free: Record<string, Record<string, number>>;
};

/**
 * A new ledger. The first live one keeps the free-allowance usage recorded in the
 * sandbox ledger (no money is involved there), so switching to live payments doesn't
 * hand out the free hectares again. Test purchases are not carried over.
 */
async function emptyState(env: "sandbox" | "live"): Promise<BillingState> {
  const state: BillingState = { purchases: {}, events: {}, free: {} };
  if (env === "live") {
    try {
      const sandbox: BillingState = JSON.parse(await readFile(path.join(dataDir("billing", "sandbox"), "ledger.json"), "utf8"));
      state.free = sandbox.free ?? {};
    } catch {
      /* no sandbox ledger */
    }
  }
  return state;
}

/** Read-only snapshot for quotes. The ledger is replaced atomically, so no lock is needed. */
export async function readBillingState(): Promise<BillingState> {
  const env = billingEnvironment();
  try {
    return JSON.parse(await readFile(path.join(dataDir("billing", env), "ledger.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return emptyState(env);
  }
}

// Local single-host storage. Cross-process lock + atomic replacement prevent lost
// updates between callbacks, webhook deliveries and concurrent analysis requests.
// Fail closed on corruption; never replace an unreadable ledger with an empty one.
export async function billingTransaction<T>(fn: (state: BillingState) => Promise<T> | T): Promise<T> {
  const env = billingEnvironment();
  const dir = dataDir("billing", env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "lock");
  const deadline = Date.now() + 45000;
  while (true) {
    try { await mkdir(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (Date.now() > deadline) throw new BillingError("Billing is busy. Please retry.", 503);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const file = path.join(dir, "ledger.json");
  const temp = path.join(dir, `${randomUUID()}.tmp`);
  try {
    let state: BillingState;
    try { state = JSON.parse(await readFile(file, "utf8")); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      state = await emptyState(env);
    }
    const result = await fn(state);
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
    await rename(temp, file);
    return result;
  } finally {
    await rm(temp, { force: true });
    await rm(lock, { recursive: true, force: true });
  }
}
