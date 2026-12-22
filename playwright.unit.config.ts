import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

// Unit tests of plain TypeScript modules (lib/geojson): no web server, no global
// setup, no browser. Run with:
//
//   npx playwright test -c playwright.unit.config.ts
//
// Results go to the system's temporary folder, so a run never clears the
// test-results/ folder of an end-to-end run going on at the same time.
export default defineConfig({
  testDir: "./tests/unit",
  outputDir: path.join(os.tmpdir(), "locanix-unit-results"),
  timeout: 120_000,
  workers: 1, // the performance test measures time; keep the machine to itself
  reporter: [["list"]],
});
