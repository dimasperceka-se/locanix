# End-to-end tests (Playwright)

```sh
npm run test:e2e              # run everything (headless)
npm run test:e2e:ui           # interactive runner
npx playwright test auth      # one file
npx playwright show-report    # last HTML report
```

First time on a machine: `npx playwright install chromium`.

The suite starts its own `next dev` on port 3100 (`E2E_PORT` to change it), so it
can run next to your normal dev server. That server uses:

- `.data-e2e/` instead of `.data/`, wiped at the start of every run;
- `.next-e2e/` as its build folder;
- a closed SMTP port, so no email is ever sent. Tests open verification and
  reset links by reading `.data-e2e/users.json`;
- PayPal **Sandbox** with the credentials in `.env`. Checkouts are created but
  never approved, and pending subscriptions are cancelled again;
- the built-in **mock EUIS** (`/api/euis-mock`) for DDS Submission, never the real
  EUIS. `dds.spec.ts` saves the mock key `locanix-mock-key` as the authentication key;
- the built-in **mock QRIS** (`/api/qris-mock`) for rupiah payments, never QRIS
  Interactive. `qris.spec.ts` pays its codes (with or without the webhook), ages a code
  to test expiry, and reads how often each status was checked. Checks may come every
  few seconds there, instead of every minute.

`enterprise.spec.ts` and the Enterprise offer test in `qris.spec.ts` need PostgreSQL. Point `E2E_DATABASE_URL` at a database whose
name contains `e2e`: it is emptied at the start of every run (any other name is refused).
Without it those tests are skipped, and the app keeps its file stores. For example:

```sh
docker run -d --name locanix-e2e-pg -e POSTGRES_USER=locanix -e POSTGRES_PASSWORD=locanix-e2e \
  -e POSTGRES_DB=locanix_e2e -p 127.0.0.1:55432:5432 postgres:16-alpine
E2E_DATABASE_URL=postgres://locanix:locanix-e2e@127.0.0.1:55432/locanix_e2e npm run test:e2e
```

Those tests use the built-in mock analysis (`/api/analysis-mock`) and tiny EUIS limits
(parts of 10 plots and 6,000 bytes), so small files show every kind of split. Accounts at
`@admin.example.test` are administrators.

`paypal-approval.spec.ts` logs in on PayPal's Sandbox pages and pays. It is
skipped unless you pass a Sandbox **personal** account:

```sh
E2E_PAYPAL_BUYER_EMAIL=sb-…@personal.example.com E2E_PAYPAL_BUYER_PASSWORD=… npm run test:e2e -- paypal-approval
```

Its selectors depend on PayPal's page markup and may need updating if PayPal
changes it.
