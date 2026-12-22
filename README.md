# Locanix

Locanix checks plot boundaries for EUDR compliance: forest loss after
31 Dec 2020 and overlap with protected areas (WDPA). Users upload GeoJSON or draw
a plot, see which plots need review, and export an audit-ready report and Due
Diligence Statement.

Live domain: `https://locanix.id` · contact: info@locanix.id

## Stack

- **Next.js 15** (App Router) + **React 19**, **TypeScript** (strict)
- **Tailwind CSS v4**, design tokens in [`app/globals.css`](app/globals.css)
- Fonts via `next/font/google`: **Inter Tight** (display), **Inter** (body), **JetBrains Mono** (labels)
- **OpenLayers** for maps, **@react-pdf/renderer** for the DDS PDF, **xlsx** for Excel export
- File-based stores in `.data/` (users, billing ledger, a mirror of each workspace), PostgreSQL for uploaded plots and saved workspaces
- **PayPal** for one-time and subscription payments; EUDR analysis comes from an external FastAPI service

## Getting started

```bash
cp .env.example .env   # then fill in the values
npm install
npm run dev            # http://localhost:3000
```

Other scripts: `npm run build`, `npm run start`, `npm run lint`.

### Environment

See [`.env.example`](.env.example). The important ones:

| Variable | Purpose |
| --- | --- |
| `APP_URL` | Public origin, used in email links and PayPal return URLs |
| `SESSION_SECRET` | Signs the session cookie; required in production |
| `DATABASE_URL` | PostgreSQL: the upload log (`plots`) and each user's saved workspace with analysis results (`workspaces`, `workspace_plots`); tables are created on first use |
| `ANALYSIS_API_BASE` | Root of the EUDR analysis API (see [`docs/FRONTEND-INTEGRATION.md`](docs/FRONTEND-INTEGRATION.md)) |
| `PAYPAL_*` | PayPal app, plans and webhook; set up with [`scripts/setup-paypal.mjs`](scripts/setup-paypal.mjs) and [`scripts/PAYPAL-WEBHOOK.md`](scripts/PAYPAL-WEBHOOK.md) |
| `QRIS_MID`, `QRIS_API_KEY` | Rupiah payments with QRIS Interactive (see [Rupiah payments](#rupiah-payments-qris)). Its payments are always real, so with PayPal credentials set, `PAYPAL_ENV` must be `live` |
| `QRIS_MAX_AMOUNT` | Optional: a lower limit for one QRIS payment (default and highest: Rp10.000.000) |
| `QRIS_MOCK`, `QRIS_BASE_URL` | Local only: send rupiah payments to the built-in mock QRIS (`/api/qris-mock`), which has a test payment page |
| `SMTP_*` | Verification, password-reset and contact emails |
| `LOCANIX_DATA_DIR` | Optional: folder for the file stores (default `.data`) |
| `EUIS_CREDENTIAL_ENC_KEY` | Encrypts the EUIS authentication keys saved for DDS Submission (32 bytes, base64 or hex); required in production |
| `EUIS_MOCK`, `EUIS_BASE_URL` | Local only: send DDS to the built-in mock EUIS (`/api/euis-mock`) instead of EUIS Acceptance |
| `ADMIN_EMAILS` | Administrators, who grant Enterprise plans on `/dashboard/admin`: comma-separated addresses or `@domain` entries |
| `ENTERPRISE_*` | Optional tuning of Enterprise datasets (limits, analysis batches, retries); see [Enterprise datasets](#enterprise-datasets) |
| `ANALYSIS_MOCK`, `ENTERPRISE_ANALYSIS_API_BASE` | Local only: the built-in mock analysis API (`/api/analysis-mock`) for Enterprise datasets |

## Pages

| Route | What it is |
| --- | --- |
| `/` | Landing page (v2 editorial design) |
| `/analyze` | Upload or draw plots and start the EUDR checks |
| `/dashboard` | Plot workspace: status per plot, filters, plot detail, start the EUDR run |
| `/dashboard/eudr`, `/dashboard/eudr/[id]` | Reports & DDS: results list, Excel and DDS export, full map per plot |
| `/dashboard/dds`, `/dashboard/dds/[id]` | DDS Submission: Due Diligence Statements from Clear plots, filed with EUIS (TRACES) Acceptance |
| `/dashboard/enterprise`, `/dashboard/enterprise/[id]` | Enterprise datasets: large GeoJSON uploads, split into EUIS-sized parts, analyzed in the background |
| `/dashboard/admin` | Administrators only: grant, change and revoke Enterprise plans; offer plans that customers pay with QRIS |
| `/dashboard/settings` | Account: profile, EUIS connection, password reset link, log out |
| `/checkout` | Plans and payment: card and PayPal in USD (via PayPal), QRIS in rupiah; Enterprise offers |
| `/checkout/qris/[id]` | A payment's QRIS code, with its countdown and status |
| `/login`, `/register`, `/forgot-password`, `/reset-password` | Accounts |
| `/about`, `/contact`, `/privacy` | Company pages |

## DDS Submission (EUIS)

Users file a Due Diligence Statement for their Clear plots with the EU Information
System (EUIS, on TRACES), **Acceptance environment only**: there is no production
endpoint in the code. The SOAP client in [`lib/server/euis/`](lib/server/euis/) is
built from public EU sources only: the V4 service WSDL/XSDs the system publishes
(`…/tracesnt/ws/EUDRDueDiligenceStatementServiceV4?wsdl`, `EudrEchoService?wsdl`) and the
*EUDR Information System – Operator API Reference*
(`https://acceptance.eudr.webcloud.ec.europa.eu/tracesnt/help/eudr-documentation/operator/`).
Authentication is WS-Security UsernameToken with PasswordDigest (OASIS UsernameToken
Profile 1.0) plus a timestamp and the `WebServiceClientId` header.

- Each user saves their own EUIS web-service user in Settings; the authentication key is
  stored AES-256-GCM encrypted (`EUIS_CREDENTIAL_ENC_KEY`) and never sent back to the browser.
- A statement is marked as sending before the request leaves and is sent once; it is never
  retried automatically. Without a clear answer it becomes "Check needed" and is resolved by
  looking its internal reference up in EUIS, so nothing is filed twice.
- Status checks follow the EU guidance: the first one an hour after submitting, then at most
  every 15 minutes, while the statement page is open or on "Refresh status".
- Free users can file DDS for up to 10 ha of distinct plots; paid plans have no DDS limit.
- Statements are stored in `.data/dds/` and mirrored to PostgreSQL (`dds_accounts`, `dds_statements`).
- `EUIS_MOCK=1` with `EUIS_BASE_URL=http://localhost:3000/api/euis-mock` (never in production)
  runs everything against a built-in mock that checks the same WS-Security digest; the
  e2e tests use it with the key `locanix-mock-key`.

## Enterprise datasets

Large GeoJSON uploads for accounts on an Enterprise plan. An administrator (`ADMIN_EMAILS`)
grants the plan per account on `/dashboard/admin`, with a hectare quota (or none) and an end
date (or none), or offers it at a price the customer pays with QRIS (see
[Enterprise offers](#enterprise-offers)). Everything is stored in PostgreSQL, so `DATABASE_URL`
is required; the tables (`enterprise_plans`, `enterprise_usage`, `enterprise_datasets`,
`enterprise_batches`, `enterprise_records`, `enterprise_offers`, `enterprise_payments`) are
created on first use.

- **Upload**: the browser sends the file in pieces (4 MiB) and can continue an interrupted
  upload when the same file is chosen again. Up to 1 GB and 1,000,000 features by default.
- **Checks**: a background worker, started from [`instrumentation.ts`](instrumentation.ts), reads
  the file as a stream and checks every feature with [`lib/geojson`](#geojson-checks) the way
  EUIS describes geolocation: Point, MultiPoint, Polygon or MultiPolygon; closed rings without
  holes, repeated points, spikes or self-intersections; a point stands for a plot of at most 4 ha
  and counts as 4 ha without an `Area` property. What can be repaired without changing what a
  plot means (an unclosed boundary, repeated points, numbers written as text, property-name
  case…) is repaired, and each plot lists its repairs and warnings (also in the CSV). The parts
  hold the repaired plots. Coordinates stay as uploaded (billing recognises a plot by its exact
  boundary); problems that EUIS's own cut to 6 decimals would cause are reported. The uploaded
  file is deleted once every feature is stored.
- **Split for EUIS**: the valid plots are cut into parts that each fit one Due Diligence
  Statement: at most 25 MB of GeoJSON and 1,000 plots. Over one limit, they are split by that
  limit. Over both, the user chooses: by size (fewer parts; a part can hold more than 1,000
  plots, with a warning), or by plot count (groups of 1,000; a group over 25 MB is split again
  by size). Each part downloads as a GeoJSON FeatureCollection, all parts as one ZIP, and every
  plot with its checks and result as CSV.
- **Analysis**: starting it counts the dataset's hectares against the plan once per distinct
  plot boundary, so analyzing the same plots again is free. The worker sends the plots to the
  analysis API in small batches, waits while the service is unavailable, and retries a refused
  plot on its own before marking it failed; "Retry" puts failed plots back in the queue. The
  plan also covers the regular workspace analysis up to its quota.
- **Server**: keep free disk space for the largest upload while it is checked; the database
  holds every feature (about the size of the files again, plus indexes).

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENTERPRISE_MAX_UPLOAD_MB` | `1024` | Largest file accepted |
| `ENTERPRISE_MAX_RECORDS` | `1000000` | Most features in one file |
| `ENTERPRISE_SPLIT_MAX_BYTES` | `25000000` | GeoJSON bytes per part (EUIS: 25 MB per statement) |
| `ENTERPRISE_SPLIT_MAX_RECORDS` | `1000` | Plots per part |
| `ENTERPRISE_ANALYSIS_CHUNK` | `20` | Plots per analysis request |
| `ENTERPRISE_ANALYSIS_CONCURRENCY` | `2` | Analysis requests at the same time |
| `ENTERPRISE_ANALYSIS_TIMEOUT_SEC` | `300` | Time allowed for one analysis request |
| `ENTERPRISE_MAX_ATTEMPTS` | `5` | Tries per plot before it counts as failed |
| `ENTERPRISE_RETRY_DELAY_SEC` | `30` | First wait before a retry (doubles each time) |
| `ENTERPRISE_WORKER` | on | `0` turns the background worker off in this process |

## Rupiah payments (QRIS)

Rupiah is paid with a QRIS code from QRIS Interactive ([`lib/server/qris.ts`](lib/server/qris.ts),
written from its public API documentation). Checkout creates a code for the exact amount and
shows it on `/checkout/qris/<id>`: the customer scans it with any banking or e-wallet app, or
downloads it to pay from the same phone.

- **Validity**: a code can be paid for 30 minutes. After that, the same payment gets a new
  code ("Show a new code"); earlier codes are still checked for two hours, in case a payment
  made just before they expired arrives late.
- **Amounts**: from Rp1.000 (the smallest payment every app accepts) to Rp10.000.000 per
  payment (Bank Indonesia's QRIS limit; e-wallets often stop at Rp2.000.000). Larger orders
  are paid in USD, or an Enterprise contract is granted after a bank transfer.
- **Confirmation**: a payment counts only when QRIS's status API says it is paid. QRIS
  Interactive can block an API key that checks too often, so checks are planned: about once a
  minute while a code can be paid (by a background sweeper started in
  [`instrumentation.ts`](instrumentation.ts), so the page needn't stay open), once right after it
  expires, a few times later, and on "I have paid" at most every 15 seconds.
- **Webhook**: `<APP_URL>/api/qris/callback`, registered through QRIS Interactive support, makes
  confirmation faster. It isn't signed, so it only triggers a status check: a forged call
  unlocks nothing.
- **Plans**: a monthly plan paid in rupiah is one month that doesn't renew. Plots already paid
  for aren't charged again.
- **Refunds**: QRIS has no test system and no refund API. A payment made twice (an old code paid
  late, and the new one too) is logged as `paid again … refund it by hand`.
- **Ledger**: payments are recorded per environment, and QRIS makes it `live`. A new live ledger
  takes over the free-allowance usage recorded in the sandbox ledger; sandbox (test) purchases
  don't carry over.

### Enterprise offers

On `/dashboard/admin` an administrator offers a plan to one account: a price in rupiah (up to
the QRIS limit), a hectare allowance (or none) and a number of months. The customer sees it on
the Enterprise page and in Billing (`/checkout#enterprise`) and pays it with QRIS. The plan then
starts for that many months or, when one is active, gains those hectares and months. Each paid
purchase is applied once (`enterprise_payments`), and is retried by the sweeper until the
database accepts it. An offer can be withdrawn while open; a code already shown for it can still
be paid during its 30 minutes, and that payment is honoured.

## GeoJSON checks

[`lib/geojson`](lib/geojson) checks GeoJSON against RFC 7946 and the public EUIS
documentation, and repairs what can be repaired safely: `validate()` lists every problem per
feature, `fix()` returns the repaired file with a plain-English list of the changes.
[`docs/geojson-validation.md`](docs/geojson-validation.md) lists every check, its severity,
how it is repaired and its source. It runs in two places:

- **Workspace upload** ([`lib/uploadCheck.ts`](lib/uploadCheck.ts)): the file is checked as
  soon as it is chosen, and the dialog shows problems, repairs and warnings. The repaired plots
  are analyzed; since the workspace uses the outer boundary of each polygon, holes are filled and
  closed lines become polygons (both listed). Points are left out, and a file without polygons
  can't be analyzed.
- **Enterprise datasets** ([`lib/server/enterprise/parse.ts`](lib/server/enterprise/parse.ts)):
  every feature on the server, one at a time, with the safe repairs only.

## Structure

```
app/                 routes and API handlers (app/api/*)
components/
  landing/           landing sections: Hero (+ Globe), ProductPreview, HowItWorks, Pricing, FinalCta
  Navbar.tsx         site header (hero card on the landing, sticky bar elsewhere)
  Footer.tsx
  Logo.tsx           logo mark + wordmark
  workspace/         WorkspaceShell (sidebar + plan usage), PlotMiniMap, shared classes
  CheckoutClient.tsx checkout page
lib/
  data.ts            nav links, analyses, pricing tiers, company details, policy text
  plotStatus.ts      Clear / Needs review / Not analyzed / Fix geometry, per plot
  server/            sessions, users, billing, PayPal, mailer, database
docs/design/         design references (open the .dc.html files through a local web server):
  v2-editorial/        landing page
  app-plot-workspace/  dashboard
  app-checkout/        checkout
e2e/                 Playwright tests
```

Prices appear twice: display copy in `pricingTiers` ([`lib/data.ts`](lib/data.ts)) and
the charged amounts in `PRICES`/`QUOTAS` ([`lib/server/billing.ts`](lib/server/billing.ts)).
Change both together.

## Design tokens

From the v2 design, in [`app/globals.css`](app/globals.css):

| Token | Value | Usage |
| --- | --- | --- |
| `ink` | `#0D0F0E` | text, primary buttons, dark sections |
| `ink-deep` | `#16191C` | landing hero background |
| `ink-soft` | `#4A504C` | body copy |
| `paper` / `paper-warm` | `#FAFAF7` / `#F1F1EB` | page and section backgrounds |
| `line` | `#E2E1DA` | borders and hairlines |
| `accent` | `#3DDC84` | green buttons on dark, "Live" badges |
| `accent-deep` | `#1F7A50` | green text on light backgrounds |
| `review-*` / `clear-*` | | "Needs review" and "Clear" status colors |

The logo mark in [`components/Logo.tsx`](components/Logo.tsx) is the interim one from the
design reference; replace the SVG there (and `app/icon.svg`, `app/apple-icon.png`)
when the final logo is ready.

## Tests

```bash
npx playwright install chromium   # first time only
npm run test:e2e                  # full suite against its own dev server on :3100
npm run test:unit                 # lib/geojson unit tests (tests/unit), no server or browser
npm run test:e2e:screenshots      # same, plus a screenshot of every step in screenshot-e2e/
```

See [`e2e/README.md`](e2e/README.md) for details.
