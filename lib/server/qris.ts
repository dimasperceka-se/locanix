import QRCode from "qrcode";
import { BillingError } from "./paypal";

/**
 * QRIS Interactive Open API, written from its public documentation
 * (qris.interactive.co.id/api-doc, v1.26.0701):
 * - create invoice: GET {api}/restapi/qris/show_qris.php?do=create-invoice&apikey&mID&cliTrxNumber&cliTrxAmount&useTip=no
 *   → { status: "success", data: { qris_content, qris_request_date ("YYYY-MM-DD HH:MM:SS", WIB), qris_invoiceid, qris_nmid } }
 * - check status: GET {api}/restapi/qris/checkpaid_qris.php?do=checkStatus&apikey&mID&invid&trxvalue&trxdate=YYYY-MM-DD
 *   → paid: { status: "success", data: { qris_status: "paid", qris_payment_methodby, … } }
 *   → unpaid: { status: "failed", data: { qris_status: "unpaid" } }
 * - a QRIS code can be paid for 30 minutes after qris_request_date;
 * - checking again and again at short intervals can get the API key blocked, so callers
 *   throttle the checks (billing.ts: at most every 60 s automatically, 15 s on request);
 * - the webhook (a JSON POST with invoice and qris_status) is not signed: it only
 *   prompts a status check.
 * The API key travels in the query string: only the server calls the API, and no URL
 * is ever logged. There is no test API; QRIS_MOCK=1 uses the built-in mock (local only).
 */

const API = "https://qris.interactive.co.id";
/** A QRIS code can be paid for 30 minutes after it is created. */
export const QRIS_TTL_MS = 30 * 60_000;
/** OVO, the strictest app, takes QRIS payments from Rp1.000 (the others from Rp100). */
export const QRIS_MIN_AMOUNT = 1_000;
/** Bank Indonesia's limit for one QRIS payment. */
const QRIS_CAP = 10_000_000;

export const rupiah = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");

/** The largest amount for one QRIS payment: Rp10.000.000, or lower with QRIS_MAX_AMOUNT. */
export function qrisMaxAmount(): number {
  const n = Number(process.env.QRIS_MAX_AMOUNT);
  return Number.isSafeInteger(n) && n >= QRIS_MIN_AMOUNT && n <= QRIS_CAP ? n : QRIS_CAP;
}

/** The built-in mock stands in for QRIS Interactive (never in production). */
export function qrisMock(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.QRIS_MOCK === "1" && !!process.env.QRIS_BASE_URL;
}

export function qrisConfigured(): boolean {
  return !!process.env.QRIS_MID && !!process.env.QRIS_API_KEY;
}

/** QRIS has no test system: its payments are real ("live"), except against the mock ("sandbox"). */
export function qrisEnvironment(): "sandbox" | "live" | null {
  if (!qrisConfigured()) return null;
  return qrisMock() ? "sandbox" : "live";
}

function config() {
  const mid = process.env.QRIS_MID;
  const apiKey = process.env.QRIS_API_KEY;
  if (!mid || !apiKey) throw new BillingError("QRIS payments are not available yet.", 503);
  return { mid, apiKey, base: qrisMock() ? process.env.QRIS_BASE_URL!.replace(/\/+$/, "") : API };
}

type Answer = { status?: unknown; message?: unknown; msg?: unknown; data?: Record<string, unknown> | null };
type Reply = { http: number; body: Answer | null };

async function call(endpoint: string, params: Record<string, string>): Promise<Reply> {
  const c = config();
  const url = `${c.base}/restapi/qris/${endpoint}?${new URLSearchParams({ ...params, apikey: c.apiKey, mID: c.mid })}`;
  let response: Response;
  try {
    // The documentation suggests a 15-second timeout.
    response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000), headers: { Accept: "application/json" } });
  } catch (e) {
    const name = (e as Error)?.name;
    const code = (e as { cause?: { code?: string } })?.cause?.code;
    console.error(`[qris] ${params.do} unreachable:`, name === "TimeoutError" ? "timeout" : (code ?? name));
    throw new BillingError("QRIS is not reachable right now. Please retry in a minute.", 502);
  }
  const text = await response.text();
  try {
    const body = JSON.parse(text);
    return { http: response.status, body: body && typeof body === "object" ? body : null };
  } catch {
    return { http: response.status, body: null };
  }
}

/** A short reason for the log: never the key, the QR content or the payer's name. */
function reason(r: Reply): string {
  const b = r.body;
  if (!b) return `HTTP ${r.http}, not JSON`;
  const said = String(b.message ?? b.msg ?? b.data?.message ?? b.data?.qris_status ?? "").slice(0, 120);
  return `HTTP ${r.http} ${String(b.status ?? "")} ${said}`.trim();
}

/* -------------------------------------------------------------------------- */
/*  The QR content (EMVCo merchant-presented QR, as QRIS uses)                */
/* -------------------------------------------------------------------------- */

/** Top-level tag → value; null when the text isn't a well-formed tag-length-value list. */
export function emvTags(content: string): Map<string, string> | null {
  const tags = new Map<string, string>();
  let i = 0;
  while (i < content.length) {
    const tag = content.slice(i, i + 2);
    const length = content.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(length)) return null;
    const value = content.slice(i + 4, i + 4 + Number(length));
    if (value.length !== Number(length)) return null;
    tags.set(tag, value);
    i += 4 + value.length;
  }
  return tags;
}

/** CRC-16/CCITT-FALSE, as EMVCo specifies for tag 63 (computed over everything before its value). */
export function emvCrc(payload: string): string {
  let crc = 0xffff;
  for (const byte of Buffer.from(payload, "utf8")) {
    crc ^= byte << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/** Why a QR content can't be shown for this payment, or null when it can. */
function qrProblem(content: string, amount: number): string | null {
  const tags = emvTags(content);
  if (!tags || tags.get("00") !== "01") return "not an EMV QR code";
  const crc = tags.get("63");
  if (!crc || !content.endsWith(`6304${crc}`) || emvCrc(content.slice(0, -4)) !== crc.toUpperCase()) return "wrong checksum";
  if (tags.has("53") && tags.get("53") !== "360") return "not in rupiah";
  if (tags.has("54") && Number(tags.get("54")) !== amount) return "another amount";
  return null;
}

/* -------------------------------------------------------------------------- */
/*  Calls                                                                     */
/* -------------------------------------------------------------------------- */

/** "YYYY-MM-DD HH:MM:SS" in WIB (UTC+7) → epoch milliseconds. */
export function wibToMs(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 7, +m[5], +m[6]) : NaN;
}

/** The calendar day in WIB of a moment, "YYYY-MM-DD". */
export const wibDay = (ms: number) => new Date(ms + 7 * 3_600_000).toISOString().slice(0, 10);

export type QrisInvoice = {
  invoiceId: string;
  content: string;
  /** As QRIS gave it, in WIB. */
  requestDate: string;
  nmid: string;
  /** The merchant name inside the QR code (tag 59). */
  merchant: string;
  expiresAt: number;
};

export async function createQrisInvoice(trxNumber: string, amount: number): Promise<QrisInvoice> {
  if (!Number.isSafeInteger(amount) || amount < QRIS_MIN_AMOUNT) throw new BillingError(`QRIS payments start at ${rupiah(QRIS_MIN_AMOUNT)}.`);
  if (amount > qrisMaxAmount()) throw new BillingError(`One QRIS payment can be at most ${rupiah(qrisMaxAmount())}.`);
  const r = await call("show_qris.php", { do: "create-invoice", cliTrxNumber: trxNumber, cliTrxAmount: String(amount), useTip: "no" });
  const d = r.body?.data ?? {};
  const content = typeof d.qris_content === "string" ? d.qris_content.trim() : "";
  const requestDate = typeof d.qris_request_date === "string" ? d.qris_request_date : "";
  const invoiceId = String(d.qris_invoiceid ?? "");
  const created = wibToMs(requestDate);
  if (r.body?.status !== "success" || !content || !/^\d{1,20}$/.test(invoiceId) || !Number.isFinite(created)) {
    console.error("[qris] create-invoice refused:", reason(r));
    throw new BillingError("QRIS could not create the payment. Please retry.", 502);
  }
  const problem = qrProblem(content, amount);
  if (problem) {
    console.error("[qris] create-invoice returned an unusable QR code:", problem);
    throw new BillingError("QRIS returned an invalid payment code. Please retry.", 502);
  }
  return {
    invoiceId,
    content,
    requestDate,
    nmid: String(d.qris_nmid ?? "").slice(0, 40),
    merchant: (emvTags(content)?.get("59") ?? "").slice(0, 60),
    expiresAt: created + QRIS_TTL_MS,
  };
}

export type QrisCheck = { paid: true; method: string } | { paid: false };

/** Whether the invoice is paid. `day`: the payment day (WIB) the API expects. */
export async function checkQrisStatus(invoiceId: string, amount: number, day: string): Promise<QrisCheck> {
  const r = await call("checkpaid_qris.php", { do: "checkStatus", invid: invoiceId, trxvalue: String(amount), trxdate: day });
  const state = String(r.body?.data?.qris_status ?? "").toLowerCase();
  if (r.body?.status === "success" && state === "paid") {
    return { paid: true, method: String(r.body.data?.qris_payment_methodby ?? "").slice(0, 40) };
  }
  if (state === "unpaid") return { paid: false };
  if (r.body?.status === "failed") {
    console.warn("[qris] checkStatus: not paid,", reason(r));
    return { paid: false };
  }
  console.error("[qris] checkStatus unexpected answer:", reason(r));
  throw new BillingError("Could not check the payment with QRIS. Please retry.", 502);
}

/** The QR code as a PNG data URL: shown on the payment page, and saved to pay from the same phone. */
export function qrisImage(content: string): Promise<string> {
  return QRCode.toDataURL(content, { errorCorrectionLevel: "M", margin: 2, width: 512 });
}
