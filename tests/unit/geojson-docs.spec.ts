import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { ISSUE_CATALOG, ISSUE_CODES, type IssueCode } from "../../lib/geojson";

/** docs/geojson-validation.md lists every issue code with the severity, repair and source of ISSUE_CATALOG. */
const doc = fs.readFileSync(path.join(__dirname, "..", "..", "docs", "geojson-validation.md"), "utf8");

/** Rows of the check tables: | `code` | severity | fix() | source | */
const rows = [...doc.matchAll(/^\| `([a-z0-9_]+)` \| (error|warning|info) \| ([^|]+?) \| ([^|]+?) \|$/gm)].map((m) => ({
  code: m[1] as IssueCode,
  severity: m[2],
  fix: m[3],
  source: m[4],
}));

test("every issue code has exactly one row in docs/geojson-validation.md", () => {
  const listed = rows.map((r) => r.code);
  expect(listed.filter((c) => !ISSUE_CODES.includes(c))).toEqual([]);
  expect(ISSUE_CODES.filter((c) => !listed.includes(c))).toEqual([]);
  expect(listed.length).toBe(new Set(listed).size);
});

test("each row has the catalog's severity, repair and source", () => {
  for (const row of rows) {
    const info = ISSUE_CATALOG[row.code];
    expect(row.severity, row.code).toBe(info.severity);
    expect(row.fix, row.code).toBe(info.option ? `${info.fix} (${info.option})` : info.fix);
    expect(row.source, row.code).toBe(info.source);
  }
});

test("every code is explained below its table", () => {
  const missing = ISSUE_CODES.filter((c) => !new RegExp(`^- \`${c}\`|^- (\`[a-z0-9_]+\`, )+\`${c}\``, "m").test(doc));
  expect(missing).toEqual([]);
});

test("every option is documented", () => {
  const options = [
    "euisFileType",
    "commodity",
    "byteSize",
    "maxBytes",
    "maxFeatures",
    "maxRingPositions",
    "maxParts",
    "largeAreaHa",
    "smallAreaHa",
    "checkTruncation",
    "checkDuplicates",
    "maxIssuesPerFeature",
    "truncateCoordinates",
    "swapCoordinates",
    "closedLinesToPolygons",
    "splitSelfIntersections",
    "fillHoles",
  ];
  expect(options.filter((o) => !doc.includes(`| \`${o}\` |`))).toEqual([]);
});
