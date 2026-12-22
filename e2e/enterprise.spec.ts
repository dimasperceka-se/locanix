import { readFile, writeFile } from "node:fs/promises";
import { crc32, inflateRawSync } from "node:zlib";
import type { Browser, Download } from "@playwright/test";
import { test, expect, type Page } from "./fixtures";
import { acceptConsent, signedInAccount } from "./helpers";

/**
 * Enterprise datasets against PostgreSQL (E2E_DATABASE_URL), the built-in mock
 * analysis and tiny EUIS limits from playwright.config.ts: parts of at most
 * 10 plots and 6,000 bytes of GeoJSON.
 */
test.skip(!process.env.E2E_DATABASE_URL, "Enterprise datasets need PostgreSQL: set E2E_DATABASE_URL (see e2e/README.md).");

const MAX_RECORDS = 10;
const MAX_BYTES = 6000;

type Ring = [number, number][];
type Feature = { type: "Feature"; properties: Record<string, unknown>; geometry: { type: string; coordinates: unknown } };

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** A square of `size` degrees, north-west corner at lon/lat, closed. */
function square(lon: number, lat: number, size = 0.001): Ring {
  const ring: Ring = [
    [lon, lat],
    [lon + size, lat],
    [lon + size, lat - size],
    [lon, lat - size],
  ].map(([x, y]) => [r6(x), r6(y)] as [number, number]);
  return [...ring, ring[0]];
}

/** A regular polygon with `corners` corners: a plot with a longer GeoJSON. */
function circle(lon: number, lat: number, corners: number, radius = 0.002): Ring {
  const ring: Ring = Array.from({ length: corners }, (_, i) => {
    const a = (2 * Math.PI * i) / corners;
    return [r6(lon + radius * Math.cos(a)), r6(lat + radius * Math.sin(a))] as [number, number];
  });
  return [...ring, ring[0]];
}

const polygon = (name: string, ring: Ring): Feature => ({
  type: "Feature",
  properties: { ProductionPlace: name, plot_id: slug(name) },
  geometry: { type: "Polygon", coordinates: [ring] },
});

const point = (name: string, lon: number, lat: number, areaHa: number): Feature => ({
  type: "Feature",
  properties: { ProductionPlace: name, plot_id: slug(name), Area: areaHa },
  geometry: { type: "Point", coordinates: [lon, lat] },
});

/**
 * 21 features: 19 valid plots (more than 10, under 6,000 bytes) and 2 invalid.
 * The mock analysis finds 13 compliant, 5 non-compliant (3 north of the equator,
 * 2 at longitude 120+), and fails on the one at longitude -171. Kebun 1's
 * boundary is not closed, which Locanix repairs.
 */
function suppliers(): Feature[] {
  const f: Feature[] = [];
  for (let i = 0; i < 12; i++) f.push(polygon(`Kebun ${i + 1}`, square(106.8 + i * 0.01, -6.6)));
  (f[0].geometry.coordinates as Ring[])[0].pop();
  for (let i = 0; i < 3; i++) f.push(polygon(`North ${i + 1}`, square(110 + i * 0.01, 1)));
  for (let i = 0; i < 2; i++) f.push(polygon(`Park ${i + 1}`, square(121 + i * 0.01, -6)));
  f.push(polygon("Unreachable", square(-171, -10)));
  f.push(point("Smallholder", 106.95, -6.7, 2));
  const holed = polygon("Holed", square(106.7, -6.5, 0.01));
  (holed.geometry.coordinates as Ring[]).push(square(106.702, -6.502, 0.002));
  // A boundary that crosses itself (a bow tie): Locanix doesn't guess the intended shape.
  const crossed = polygon("Crossed", [
    [106.6, -6.5],
    [106.601, -6.501],
    [106.601, -6.5],
    [106.6, -6.501],
    [106.6, -6.5],
  ]);
  f.push(holed, crossed);
  return f;
}

/** 40 plots over both limits: 10 long boundaries (about 1 KB each) and 30 small squares. */
function estates(): Feature[] {
  const f: Feature[] = [];
  for (let i = 0; i < 10; i++) f.push(polygon(`Estate ${i + 1}`, circle(100 + i * 0.01, -2, 40)));
  for (let i = 0; i < 30; i++) f.push(polygon(`Farm ${i + 1}`, square(101 + i * 0.01, -2)));
  return f;
}

async function geojsonFile(name: string, features: Feature[]) {
  const file = test.info().outputPath(name);
  await writeFile(file, JSON.stringify({ type: "FeatureCollection", features }, null, 1));
  return file;
}

/** A second browser session signed in as an administrator (ADMIN_EMAILS = @admin.example.test). */
async function adminSession(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signedInAccount(page, "admin", "admin.example.test");
  return page;
}

async function grantPlan(admin: Page, email: string, quotaHa = "") {
  await admin.goto("/dashboard/admin");
  await admin.getByLabel("Account email").fill(email);
  await admin.getByLabel(/Hectare quota/).fill(quotaHa);
  await admin.getByRole("button", { name: "Save plan" }).click();
  await expect(admin.getByRole("status")).toHaveText(`Saved the Enterprise plan of ${email}.`);
}

/** Uploads from the list page and waits for the dataset page. */
async function upload(page: Page, file: string, name: string) {
  await page.goto("/dashboard/enterprise");
  await page.getByLabel(/^Name/).fill(name);
  await page.getByLabel("GeoJSON file").setInputFiles(file);
  await page.getByRole("button", { name: "Upload and check" }).click();
  await page.waitForURL(/\/dashboard\/enterprise\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
}

async function saved(download: Promise<Download>) {
  const d = await download;
  return { name: d.suggestedFilename(), data: await readFile((await d.path())!) };
}

/** Reads a ZIP file's entries, checking each one's size and CRC. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20)));
    expect(data.length).toBe(zip.readUInt32LE(at + 24));
    expect(crc32(data) >>> 0).toBe(zip.readUInt32LE(at + 16));
    out.set(name, data);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return out;
}

test("only administrators manage Enterprise plans, and a plan opens the Enterprise workspace", async ({ page, browser }) => {
  const user = await signedInAccount(page, "ent-plan");
  const nav = page.getByRole("navigation", { name: "Workspace" });

  await page.goto("/dashboard/enterprise");
  await expect(page.getByText("Large datasets need an Enterprise plan")).toBeVisible();
  await expect(nav.getByRole("link", { name: "Enterprise" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Admin" })).toHaveCount(0);
  expect((await page.goto("/dashboard/admin"))?.status()).toBe(404);
  expect((await page.request.get("/api/enterprise/admin/plans")).status()).toBe(403);
  // Without a plan nothing can be uploaded, whatever the page shows.
  expect((await page.request.post("/api/enterprise/datasets", { data: { fileName: "a.geojson", fileBytes: 10 } })).status()).toBe(403);

  const admin = await adminSession(browser);
  await admin.goto("/dashboard/admin");
  await expect(admin.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Admin" })).toBeVisible();
  await admin.getByLabel("Account email").fill("nobody-here@example.test");
  await admin.getByRole("button", { name: "Save plan" }).click();
  await expect(admin.getByText(/^No Locanix account uses this email address/)).toBeVisible();

  const nextYear = `${new Date().getFullYear() + 1}-12-31`;
  await admin.getByLabel("Account email").fill(user.email);
  await admin.getByLabel(/Hectare quota/).fill("50000");
  await admin.getByLabel(/End date/).fill(nextYear);
  await admin.getByLabel("Note").fill("Contract E2E-1");
  await admin.getByRole("button", { name: "Save plan" }).click();
  await expect(admin.getByRole("status")).toHaveText(`Saved the Enterprise plan of ${user.email}.`);
  const row = admin.getByText(user.email, { exact: true }).locator("xpath=ancestor::div[contains(@class,'grid')][1]");
  await expect(row).toContainText("active");
  await expect(row).toContainText("0.00 ha / 50,000.00 ha");
  await expect(row).toContainText("Contract E2E-1");

  await page.goto("/dashboard/enterprise");
  await expect(page.getByRole("heading", { name: "New dataset" })).toBeVisible();
  await expect(page.getByText(/^Enterprise plan · 0\.00 of 50,000\.00 ha used · until 31 Dec/)).toBeVisible();
  await expect(nav.getByRole("link", { name: "Enterprise" })).toBeVisible();
  await expect(page.getByRole("complementary").getByText("Enterprise plan", { exact: true })).toBeVisible();

  admin.once("dialog", (d) => d.accept());
  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(row).toContainText("revoked");
  await page.reload();
  await expect(page.getByText("Large datasets need an Enterprise plan")).toBeVisible();
});

test("a dataset is checked on the server, split by plot count, analyzed, and downloadable", async ({ page, browser }) => {
  const user = await signedInAccount(page, "ent-run");
  await grantPlan(await adminSession(browser), user.email);
  const file = await geojsonFile("suppliers.geojson", suppliers());

  // The first upload asks for the data-use consent.
  await page.goto("/dashboard/enterprise");
  await page.getByLabel(/^Name/).fill("Suppliers Q4");
  await page.getByLabel("GeoJSON file").setInputFiles(file);
  await page.getByRole("button", { name: "Upload and check" }).click();
  await page.getByRole("button", { name: "I agree and continue" }).click();
  await page.waitForURL(/\/dashboard\/enterprise\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Suppliers Q4");

  await expect(page.getByText("Ready to analyze", { exact: true })).toBeVisible();
  const summary = page.getByRole("region", { name: "Summary" });
  await expect(summary).toContainText("Plots in file21");
  await expect(summary).toContainText("Valid19");
  await expect(summary).toContainText("Invalid2");
  await expect(page.getByText("There are 19 valid plots, more than 10 per statement, so they were split into 2 parts of up to 10 plots.")).toBeVisible();
  const parts = page.getByRole("region", { name: "Parts for EUIS" });
  await expect(parts.getByRole("link", { name: /^Download part \d+ as GeoJSON$/ })).toHaveCount(2);

  // Invalid plots say why, and stay out of the parts.
  await page.getByRole("button", { name: "Invalid · 2" }).click();
  const rows = page.getByRole("table", { name: "Plots in this dataset" }).getByRole("row");
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: "Holed" })).toContainText("has holes, which EUIS does not accept.");
  await expect(rows.filter({ hasText: "Crossed" })).toContainText("The boundary crosses itself");

  // Repairs are listed with the plot; the repaired plot is valid.
  await page.getByRole("button", { name: "Repaired · 1" }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText("Kebun 1");
  await expect(rows.nth(1)).toContainText("Repaired: Closed a boundary by repeating the first point at the end.");
  await expect(rows.nth(1)).toContainText("Not analyzed");
  await expect(summary).toContainText("1 repaired by Locanix");

  await page.getByRole("button", { name: "Analyze 19 plots" }).click();
  await expect(page.getByText(/^Analysis finished/)).toBeVisible({ timeout: 60_000 });
  const progress = page.getByRole("region", { name: "Analysis progress" });
  await expect(progress).toContainText("13 compliant");
  await expect(progress).toContainText("5 non-compliant");
  await expect(progress).toContainText("1 failed");
  await page.getByRole("button", { name: "Non-Compliant · 5" }).click();
  await expect(rows.filter({ hasText: "Park 1" })).toContainText("protected areas: non compliant (II)");
  await expect(rows.filter({ hasText: "North 1" })).toContainText("Deforestation risk: high");
  await page.getByRole("button", { name: "Analysis failed · 1" }).click();
  await expect(rows.filter({ hasText: "Unreachable" })).toContainText("The analysis service refused this plot (HTTP 500)");

  // Retrying puts the failed plot back in the queue; the mock fails it again.
  await page.getByRole("button", { name: "Retry 1 failed plot" }).click();
  await expect(page.getByText(/^Analysis finished/)).toBeVisible({ timeout: 60_000 });
  await expect(progress).toContainText("1 failed");

  // One part = one EUIS statement: a FeatureCollection within both limits.
  const part = await saved(Promise.all([page.waitForEvent("download"), parts.getByRole("link", { name: "Download part 1 as GeoJSON" }).click()]).then(([d]) => d));
  expect(part.name).toBe("Suppliers-Q4-part-01-of-02.geojson");
  const first = JSON.parse(part.data.toString("utf8"));
  expect(first.type).toBe("FeatureCollection");
  expect(first.features).toHaveLength(MAX_RECORDS);
  expect(part.data.length).toBeLessThanOrEqual(MAX_BYTES);
  expect(first.features[0].properties.ProductionPlace).toBe("Kebun 1");
  // The part holds the repaired plot: its boundary is closed now.
  const kebun1 = first.features[0].geometry.coordinates[0];
  expect(kebun1).toHaveLength(5);
  expect(kebun1[4]).toEqual(kebun1[0]);

  const zip = await saved(Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download all parts (ZIP)" }).click()]).then(([d]) => d));
  expect(zip.name).toBe("Suppliers-Q4-parts.zip");
  const files = unzip(zip.data);
  expect([...files.keys()]).toEqual(["Suppliers-Q4-part-01-of-02.geojson", "Suppliers-Q4-part-02-of-02.geojson"]);
  expect(files.get("Suppliers-Q4-part-01-of-02.geojson")!.equals(part.data)).toBe(true);
  expect(JSON.parse(files.get("Suppliers-Q4-part-02-of-02.geojson")!.toString("utf8")).features).toHaveLength(9);

  const csv = await saved(Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download results (CSV)" }).click()]).then(([d]) => d));
  const lines = csv.data.toString("utf8").replace(/^\uFEFF/, "").trim().split("\r\n");
  expect(lines[0]).toBe(
    "row,name,plot_id,geometry_type,area_ha,part,status,deforestation_risk,forest_loss_ha,protected_area_status,protected_area_categories,issues,warnings,repairs",
  );
  expect(lines).toHaveLength(22);
  expect(lines.find((l) => l.includes(",Park 1,"))).toContain(",Non-Compliant,");
  expect(lines.find((l) => l.includes(",Holed,"))).toContain(",Invalid,");
  expect(lines.find((l) => l.startsWith("1,Kebun 1,"))).toMatch(/,Compliant,.*,Closed a boundary by repeating the first point at the end\.$/);

  // The list shows the outcome; deleting removes the dataset.
  await page.goto("/dashboard/enterprise");
  await expect(page.getByText("13 compliant · 5 non-compliant · 1 failed")).toBeVisible();
  await page.getByRole("link", { name: "Open dataset Suppliers Q4" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete" }).click();
  await page.waitForURL(/\/dashboard\/enterprise$/);
  await expect(page.getByText("No datasets yet.")).toBeVisible();
});

test("the plan's hectares limit the analysis, and plots it already counted are free", async ({ page, browser }) => {
  const user = await signedInAccount(page, "ent-quota");
  await acceptConsent(page);
  const admin = await adminSession(browser);
  await grantPlan(admin, user.email, "5");
  const file = await geojsonFile("suppliers.geojson", suppliers());

  await upload(page, file, "Too large for the plan");
  await expect(page.getByText(/^Your plan does not have enough hectares left/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Analyze 19 plots" })).toBeDisabled();
  expect((await page.request.post(page.url().replace("/dashboard/enterprise/", "/api/enterprise/datasets/"), { data: { action: "start" } })).status()).toBe(402);

  await grantPlan(admin, user.email, "100");
  await page.reload();
  await page.getByRole("button", { name: "Analyze 19 plots" }).click();
  await expect(page.getByText(/^Analysis finished/)).toBeVisible({ timeout: 60_000 });
  await page.reload();
  await expect(page.getByRole("complementary")).toContainText(/[1-9]\d*\.\d of 100 ha used/);

  // The same plots again cost nothing.
  await upload(page, file, "Same plots again");
  await expect(page.getByRole("region", { name: "Analysis", exact: true })).toContainText("It counts 0.00 ha against your Enterprise plan");
});

test("over both EUIS limits the user chooses the split; an interrupted upload continues with the same file", async ({ page, browser }) => {
  const user = await signedInAccount(page, "ent-split");
  await acceptConsent(page);
  await grantPlan(await adminSession(browser), user.email);
  const file = await geojsonFile("estates.geojson", estates());

  // The second piece of the upload fails once.
  let failed = false;
  await page.route(
    (url) => /\/api\/enterprise\/datasets\/[^/]+\/upload$/.test(url.pathname),
    async (route) => {
      if (!failed && new URL(route.request().url()).searchParams.get("offset") !== "0") {
        failed = true;
        await route.fulfill({ status: 400, json: { error: "Simulated connection failure" } });
      } else await route.continue();
    },
  );
  await upload(page, file, "Estates");
  await expect(page.getByText("Simulated connection failure")).toBeVisible();
  await expect(page.getByText("The upload stopped before the whole file arrived")).toBeVisible();
  await page.unrouteAll();

  // Another file is refused; the same one continues where the upload stopped.
  const other = await geojsonFile("other.geojson", suppliers());
  await page.getByLabel(/Choose estates\.geojson again/).setInputFiles(other);
  await expect(page.getByText(/^Choose the same file: estates\.geojson/)).toBeVisible();
  await page.getByLabel(/Choose estates\.geojson again/).setInputFiles(file);
  await expect(page.getByText("Choose a split", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Summary" })).toContainText("Plots in file40");
  await expect(page.getByText(/^The valid plots are over both limits/)).toContainText("Choose how to split them.");

  // By number of plots: the group of long boundaries is split again by size.
  await expect(page.getByText(/1 group of 10 plots went over 6\.0 KB and is split again/)).toBeVisible();
  await expect(page.getByText(/1 part has more than 10 plots/)).toBeVisible();
  await page.getByRole("button", { name: "Split by number of plots" }).click();
  await expect(page.getByText("Ready to analyze", { exact: true })).toBeVisible();
  const parts = page.getByRole("region", { name: "Parts for EUIS" });
  await expect(parts.getByText("Group 1, piece 2 of 2")).toBeVisible();
  const zip = unzip(
    (await saved(Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download all parts (ZIP)" }).click()]).then(([d]) => d))).data,
  );
  let plots = 0;
  for (const data of zip.values()) {
    const n = JSON.parse(data.toString("utf8")).features.length;
    expect(n).toBeLessThanOrEqual(MAX_RECORDS);
    expect(data.length).toBeLessThanOrEqual(MAX_BYTES);
    plots += n;
  }
  expect(plots).toBe(40);

  // By size: fewer parts, one of them with more than 10 plots (a warning, not an error).
  await page.getByRole("button", { name: "Split by size" }).click();
  await expect(page.getByText(/^Some parts have more than 10 plots/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Chosen" })).toHaveCount(1);
  const bySize = unzip(
    (await saved(Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download all parts (ZIP)" }).click()]).then(([d]) => d))).data,
  );
  expect(bySize.size).toBeLessThan(zip.size);
  for (const data of bySize.values()) expect(data.length).toBeLessThanOrEqual(MAX_BYTES);
});

test("over the size limit only, plots are split by size; a small file stays one part", async ({ page, browser }) => {
  const user = await signedInAccount(page, "ent-size");
  await acceptConsent(page);
  await grantPlan(await adminSession(browser), user.email);

  const long = Array.from({ length: 4 }, (_, i) => polygon(`Long ${i + 1}`, circle(102 + i * 0.01, -3, 80)));
  await upload(page, await geojsonFile("long.geojson", long), "Long boundaries");
  await expect(page.getByText(/^The valid plots make .* of GeoJSON, more than the 6\.0 KB one EUIS statement accepts, so they were split by size into \d+ parts\.$/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Split by/ })).toHaveCount(0);

  const small = [1, 2, 3].map((i) => polygon(`Small ${i}`, square(103 + i * 0.01, -3)));
  await upload(page, await geojsonFile("small.geojson", small), "Small file");
  await expect(page.getByText(/^All 3 valid plots fit in one EUIS statement/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Parts for EUIS" }).getByRole("link", { name: "Download all parts (ZIP)" })).toHaveCount(0);
});
