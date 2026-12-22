import { rm } from "node:fs/promises";
import { Client } from "pg";
import { DATA_DIR } from "./helpers";

/**
 * Start every run from an empty store. With E2E_DATABASE_URL, that database is
 * emptied too, but only when its name contains "e2e", so a real one is never touched.
 */
export default async function globalSetup() {
  await rm(DATA_DIR, { recursive: true, force: true });
  if (process.env.E2E_SCREENSHOT_DIR) await rm(process.env.E2E_SCREENSHOT_DIR, { recursive: true, force: true });
  const url = process.env.E2E_DATABASE_URL;
  if (url) {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
    if (!/e2e/i.test(name)) throw new Error(`E2E_DATABASE_URL must name a test database (its name must contain "e2e"), not "${name}".`);
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    } finally {
      await client.end();
    }
  }
}
