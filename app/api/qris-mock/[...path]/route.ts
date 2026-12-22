import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "@/lib/server/dataDir";
import { QRIS_TTL_MS, emvCrc } from "@/lib/server/qris";

/**
 * A stand-in for the QRIS Interactive API, for local runs and e2e tests (QRIS has no
 * test system). It exists only with QRIS_MOCK=1 outside production; point the app at
 * it with QRIS_BASE_URL=http://localhost:<port>/api/qris-mock.
 *
 * - GET restapi/qris/show_qris.php?do=create-invoice&apikey&mID&cliTrxNumber&cliTrxAmount
 *   checks the key, the mID and the amount (Rp100–Rp10.000.000) and returns a QR
 *   content with a valid checksum, like QRIS does;
 * - GET restapi/qris/checkpaid_qris.php?do=checkStatus&apikey&mID&invid&trxvalue&trxdate
 *   counts every check; the amount must match and the date must be the day (WIB) the
 *   code was made or paid;
 * - GET pay?invid=… is a page to pay a code; POST pay?invid=…&webhook=1|0 pays it
 *   (refused once the code expired) and sends the webhook to /api/qris/callback;
 * - POST next?ageMinutes=N makes the next code N minutes old (to test expiry);
 * - GET invoices[?invid=…] shows the codes (checks, paid).
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const enabled = () => process.env.QRIS_MOCK === "1" && process.env.NODE_ENV !== "production";
const MOCK_NMID = "ID0000000000001";

type Invoice = {
  invoiceId: string;
  trxNumber: string;
  amount: number;
  createdAt: number;
  requestDate: string;
  content: string;
  checks: number;
  paidAt?: number;
  webhookStatus?: number;
};
type MockState = { seq: number; nextAgeMinutes?: number; invoices: Record<string, Invoice> };

const dir = () => dataDir("qris-mock");
async function load(): Promise<MockState> {
  try {
    return JSON.parse(await readFile(path.join(dir(), "state.json"), "utf8"));
  } catch {
    return { seq: 0, invoices: {} };
  }
}
async function save(state: MockState) {
  await mkdir(dir(), { recursive: true });
  const temp = path.join(dir(), `state.${randomBytes(4).toString("hex")}.tmp`);
  await writeFile(temp, JSON.stringify(state));
  await rename(temp, path.join(dir(), "state.json"));
}

// One change at a time (status checks and payments can arrive together).
let queue: Promise<unknown> = Promise.resolve();
function withState<T>(fn: (state: MockState) => T): Promise<T> {
  const run = queue.then(async () => {
    const state = await load();
    const out = fn(state);
    await save(state);
    return out;
  });
  queue = run.catch(() => undefined);
  return run;
}

/** "YYYY-MM-DD HH:MM:SS" in WIB (UTC+7), as QRIS writes dates. */
const wib = (ms: number) => new Date(ms + 7 * 3_600_000).toISOString().replace("T", " ").slice(0, 19);
const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, "0")}${value}`;

function qrContent(trxNumber: string, amount: number): string {
  const body =
    tlv("00", "01") +
    tlv("01", "12") +
    tlv("51", tlv("00", "ID.CO.QRIS.WWW") + tlv("02", MOCK_NMID) + tlv("03", "UMI")) +
    tlv("52", "0000") +
    tlv("53", "360") +
    tlv("54", String(amount)) +
    tlv("58", "ID") +
    tlv("59", "LOCANIX TEST") +
    tlv("60", "JAKARTA") +
    tlv("62", tlv("01", trxNumber.slice(0, 25))) +
    "6304";
  return body + emvCrc(body);
}

const failed = (message: string, extra: Record<string, unknown> = {}) => Response.json({ status: "failed", message, data: { qris_status: "failed", ...extra } });
const keyOk = (q: URLSearchParams) => q.get("apikey") === process.env.QRIS_API_KEY && q.get("mID") === process.env.QRIS_MID;

async function createInvoice(q: URLSearchParams) {
  if (q.get("do") !== "create-invoice") return failed("Unknown request.");
  if (!keyOk(q)) return failed("Invalid API key or mID.");
  const amount = Number(q.get("cliTrxAmount"));
  if (!Number.isInteger(amount) || amount < 100 || amount > 10_000_000) return failed("The amount must be from Rp100 to Rp10.000.000.");
  const trxNumber = q.get("cliTrxNumber") ?? "";
  if (!trxNumber) return failed("cliTrxNumber is required.");
  const invoice = await withState((state) => {
    state.seq += 1;
    const createdAt = Date.now() - (state.nextAgeMinutes ?? 0) * 60_000;
    delete state.nextAgeMinutes;
    const inv: Invoice = {
      invoiceId: String(70_000_000 + state.seq),
      trxNumber,
      amount,
      createdAt,
      requestDate: wib(createdAt),
      content: qrContent(trxNumber, amount),
      checks: 0,
    };
    state.invoices[inv.invoiceId] = inv;
    return inv;
  });
  return Response.json({
    status: "success",
    data: { qris_content: invoice.content, qris_request_date: invoice.requestDate, qris_invoiceid: invoice.invoiceId, qris_nmid: MOCK_NMID },
    qris_api_version_code: "mock",
  });
}

async function checkStatus(q: URLSearchParams) {
  if (q.get("do") !== "checkStatus") return failed("Unknown request.");
  if (!keyOk(q)) return failed("Invalid API key or mID.");
  const result = await withState((state) => {
    const inv = state.invoices[q.get("invid") ?? ""];
    if (!inv) return null;
    inv.checks += 1;
    const day = q.get("trxdate");
    const dayOk = day === inv.requestDate.slice(0, 10) || (!!inv.paidAt && day === wib(inv.paidAt).slice(0, 10));
    return { paid: !!inv.paidAt && dayOk && Number(q.get("trxvalue")) === inv.amount };
  });
  if (!result?.paid) return Response.json({ status: "failed", data: { qris_status: "unpaid" } });
  return Response.json({
    status: "success",
    data: { qris_status: "paid", qris_payment_customername: "Test Payer", qris_payment_methodby: "MOCKPAY" },
    qris_api_version_code: "mock",
  });
}

const html = (body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mock QRIS payment</title>
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1c1917}button{font:inherit;padding:.6rem 1rem;margin:.25rem .25rem 0 0;border-radius:.5rem;border:1px solid #1c1917;background:#1c1917;color:#fff;cursor:pointer}button.alt{background:#fff;color:#1c1917}p.note{color:#57534e;font-size:.9rem}</style></head>
<body>${body}</body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
const rupiah = (n: number) => "Rp" + n.toLocaleString("id-ID");
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function payPage(q: URLSearchParams) {
  const inv = (await load()).invoices[q.get("invid") ?? ""];
  if (!inv) return html("<h1>Unknown QRIS code</h1>", 404);
  const expired = Date.now() > inv.createdAt + QRIS_TTL_MS;
  const state = inv.paidAt ? "<p><strong>Paid.</strong> Return to the Locanix tab.</p>" : expired ? "<p><strong>This code expired.</strong> It can't be paid anymore.</p>" : "";
  const id = escape(inv.invoiceId);
  const buttons =
    inv.paidAt || expired
      ? ""
      : `<form method="post" action="pay?invid=${id}&amp;webhook=1"><button type="submit">Pay ${escape(rupiah(inv.amount))}</button></form>
<form method="post" action="pay?invid=${id}&amp;webhook=0"><button type="submit" class="alt">Pay without webhook</button></form>`;
  return html(`<h1>Mock QRIS payment</h1>
<p>Code <span data-testid="invoice">${id}</span> for <strong data-testid="amount">${escape(rupiah(inv.amount))}</strong>.</p>
${state}${buttons}
<p class="note">A local stand-in for a banking or e-wallet app: no money moves. "Pay without webhook" leaves Locanix to find the payment by checking the status.</p>`);
}

async function pay(req: Request, q: URLSearchParams) {
  const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html");
  const id = q.get("invid") ?? "";
  const outcome = await withState((state) => {
    const inv = state.invoices[id];
    if (!inv) return "unknown" as const;
    if (inv.paidAt) return "paid" as const;
    if (Date.now() > inv.createdAt + QRIS_TTL_MS) return "expired" as const;
    inv.paidAt = Date.now();
    return inv;
  });
  if (outcome === "unknown") return wantsHtml ? html("<h1>Unknown QRIS code</h1>", 404) : Response.json({ error: "Unknown QRIS code." }, { status: 404 });
  if (outcome === "expired") return wantsHtml ? html("<h1>This code expired</h1><p>It can't be paid anymore.</p>", 409) : Response.json({ error: "This QRIS code expired." }, { status: 409 });
  if (outcome === "paid") return wantsHtml ? html("<h1>Already paid</h1>") : Response.json({ error: "Already paid." }, { status: 409 });

  // The webhook, sent like QRIS Interactive's (outside the state lock: handling it checks the status here).
  let webhookStatus: number | undefined;
  if (q.get("webhook") !== "0") {
    const callback = new URL("/api/qris/callback", req.url).toString();
    try {
      const r = await fetch(callback, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rrn: randomBytes(6).toString("hex"),
          note: `1 ${outcome.trxNumber} ${outcome.amount}`,
          invoice: outcome.invoiceId,
          qris_status: "success",
          qris_paid_date: wib(outcome.paidAt!),
          qris_payment_methodby: "MOCKPAY",
          qris_payment_customername: "Test Payer",
        }),
        signal: AbortSignal.timeout(30_000),
      });
      webhookStatus = r.status;
    } catch {
      webhookStatus = 0;
    }
    await withState((state) => {
      state.invoices[id].webhookStatus = webhookStatus;
    });
  }
  return wantsHtml ? html("<h1>Paid</h1><p>Return to the Locanix tab.</p>") : Response.json({ ok: true, webhookStatus });
}

async function handle(req: Request, segments: string[]) {
  if (!enabled()) return new Response("Not found", { status: 404 });
  const q = new URL(req.url).searchParams;
  const route = `${req.method} ${segments.join("/")}`;
  switch (route) {
    case "GET restapi/qris/show_qris.php":
      return createInvoice(q);
    case "GET restapi/qris/checkpaid_qris.php":
      return checkStatus(q);
    case "GET pay":
      return payPage(q);
    case "POST pay":
      return pay(req, q);
    case "POST next": {
      const minutes = Number(q.get("ageMinutes"));
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 24 * 60) return Response.json({ error: "ageMinutes: 0 to 1440." }, { status: 400 });
      await withState((state) => {
        state.nextAgeMinutes = minutes;
      });
      return Response.json({ ok: true });
    }
    case "GET invoices": {
      const state = await load();
      const all = Object.values(state.invoices).map(({ content: _content, ...rest }) => rest);
      const invid = q.get("invid");
      return Response.json(invid ? (all.find((i) => i.invoiceId === invid) ?? null) : all);
    }
    default:
      return new Response("Not found", { status: 404 });
  }
}

type Ctx = { params: Promise<{ path: string[] }> };
export async function GET(req: Request, { params }: Ctx) {
  return handle(req, (await params).path);
}
export async function POST(req: Request, { params }: Ctx) {
  return handle(req, (await params).path);
}
