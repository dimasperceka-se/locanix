import { writeFile } from "node:fs/promises";
import { expect, test } from "./fixtures";
import { acceptConsent, signedInAccount } from "./helpers";

// The workspace checks an uploaded GeoJSON file as soon as it is chosen
// (lib/geojson), repairs what it safely can, and analyzes the repaired plots.
// lib/geojson itself is covered by the unit tests in tests/unit.

type Ring = [number, number][];

/** A closed square with 6-decimal corners, north-west corner at lon/lat. */
function square(lon: number, lat: number, size: number): Ring {
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const ring = [
    [lon, lat],
    [lon, lat - size],
    [lon + size, lat - size],
    [lon + size, lat],
  ].map(([x, y]) => [r6(x), r6(y)] as [number, number]);
  return [...ring, ring[0]];
}

const feature = (name: string, geometry: { type: string; coordinates: unknown }) => ({ type: "Feature", properties: { name }, geometry });

async function geojson(name: string, features: unknown[]) {
  const file = test.info().outputPath(name);
  await writeFile(file, JSON.stringify({ type: "FeatureCollection", features }));
  return file;
}

test("an uploaded GeoJSON file is checked and repaired before the analysis", async ({ page }) => {
  await signedInAccount(page, "upload-check");
  await acceptConsent(page);
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "+ Add plots" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add plot data" });
  const input = dialog.locator('input[type="file"]');
  const check = dialog.getByRole("status", { name: "File check" });
  const run = dialog.getByRole("button", { name: "Run Analysis" });
  const point = feature("Smallholder", { type: "Point", coordinates: [106.912345, -6.712345] });

  // Only points: nothing the workspace can analyze, and no sample plot instead.
  await input.setInputFiles(await geojson("points.geojson", [point]));
  await expect(check).toContainText("This file has only points.");
  await expect(run).toBeDisabled();
  await dialog.getByRole("button", { name: "Remove file" }).click();
  await expect(check).toHaveCount(0);

  // An open boundary, a polygon with a hole, and a point.
  const open = square(106.801234, -6.601234, 0.001);
  open.pop();
  const holed = [square(106.811234, -6.601234, 0.003), square(106.812234, -6.602234, 0.001)];
  await input.setInputFiles(
    await geojson("plots.geojson", [
      feature("Open plot", { type: "Polygon", coordinates: [open] }),
      feature("Holed plot", { type: "Polygon", coordinates: holed }),
      point,
    ]),
  );
  await expect(check).toContainText("2 plots to analyze · 2 repairs made");
  await expect(check).toContainText("Repaired: Feature 1: Closed a boundary by repeating the first point at the end.");
  await expect(check).toContainText("Repaired: Feature 2: Removed 1 hole, so the plot now also covers the land inside it");
  await expect(check).toContainText("Check: 1 point left out: the workspace analyzes polygons.");
  await expect(check).not.toContainText("Problem:");
  await run.click();

  // The repaired plots are in the workspace, both valid.
  const list = page.getByRole("region", { name: "Plot list" });
  await expect(list.getByRole("button", { name: /Open plot/ })).toBeVisible({ timeout: 30_000 });
  await expect(list.getByRole("button", { name: /Holed plot/ })).toBeVisible();
  await expect(list.getByRole("button", { name: "All · 2" })).toBeVisible();
  await expect(list.getByRole("button", { name: /^Invalid · [1-9]/ })).toHaveCount(0);
});
