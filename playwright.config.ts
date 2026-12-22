import { defineConfig, devices } from "@playwright/test";

// The suite starts its own `next dev` on a separate port, with an isolated data
// folder and build folder, so it never touches `.data/` or a running dev server.
// Emails are never sent (SMTP points at a closed port) and PayPal is Sandbox only,
// using the Sandbox credentials from `.env`.
const PORT = Number(process.env.E2E_PORT || 3100);
const baseURL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000, // `next dev` compiles each page on first visit
  expect: { timeout: 20_000 },
  workers: 1, // every test shares one file-based data store
  reporter: [["list"], ["html", { open: "never" }]],
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL,
    navigationTimeout: 90_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx next dev --port ${PORT}`,
    url: `${baseURL}/api/paypal/webhook`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      NEXT_DIST_DIR: ".next-e2e",
      LOCANIX_DATA_DIR: ".data-e2e",
      APP_URL: baseURL,
      PAYPAL_RETURN_BASE: baseURL,
      PAYPAL_ENV: "sandbox",
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: "9",
      NEXT_TELEMETRY_DISABLED: "1",
      // DDS Submission talks to the built-in mock EUIS, never to the real one,
      // and may ask for the status right away instead of after an hour.
      EUIS_MOCK: "1",
      EUIS_BASE_URL: `${baseURL}/api/euis-mock`,
      EUIS_MOCK_ANALYSIS_MS: "1500",
      EUIS_STATUS_FIRST_CHECK_SEC: "0",
      EUIS_STATUS_INTERVAL_SEC: "0",
      EUIS_RESOLVE_INTERVAL_SEC: "0",
      // Rupiah payments go to the built-in mock QRIS Interactive, never to the real one
      // (which has no test system). Status checks may come every few seconds here,
      // instead of every minute.
      QRIS_MID: "MOCKMID01",
      QRIS_API_KEY: "locanix-qris-mock-key",
      QRIS_MOCK: "1",
      QRIS_BASE_URL: `${baseURL}/api/qris-mock`,
      QRIS_TEST_AUTO_CHECK_SEC: "3",
      QRIS_TEST_MANUAL_CHECK_SEC: "2",
      QRIS_TEST_SWEEP_MS: "1000",
      // PostgreSQL only from E2E_DATABASE_URL (never the database in .env); without it
      // the app keeps its file stores and the Enterprise tests are skipped.
      DATABASE_URL: process.env.E2E_DATABASE_URL ?? "",
      ADMIN_EMAILS: "@admin.example.test",
      // Enterprise datasets: the built-in mock analysis, tiny EUIS limits so small
      // files split, small upload pieces, and fast retries.
      ANALYSIS_MOCK: "1",
      ENTERPRISE_ANALYSIS_API_BASE: `${baseURL}/api/analysis-mock`,
      ENTERPRISE_SPLIT_MAX_RECORDS: "10",
      ENTERPRISE_SPLIT_MAX_BYTES: "6000",
      ENTERPRISE_UPLOAD_CHUNK_BYTES: "4096",
      ENTERPRISE_RETRY_DELAY_SEC: "0",
      ENTERPRISE_MAX_ATTEMPTS: "2",
      ENTERPRISE_WORKER_IDLE_MS: "300",
    },
  },
});
