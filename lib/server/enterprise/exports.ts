import { promisify } from "node:util";
import zlib from "node:zlib";
import { RECORD_LABEL, type RecordStatus } from "../../enterpriseShared";
import { ownDataset, requireDatabase, type DatasetRow } from "./datasets";
import { batchIndexOf } from "./split";
import { EnterpriseError, getPool } from "./store";

/**
 * Downloads of a dataset, streamed from the database page by page:
 * - one part as a GeoJSON FeatureCollection, ready for one EUIS statement;
 * - every part in one ZIP file;
 * - every plot with its checks and analysis result as CSV.
 */

export type Download = { fileName: string; contentType: string; body: ReadableStream<Uint8Array> };

const enc = new TextEncoder();
const deflateRaw = promisify(zlib.deflateRaw);

// The minified collection around the features; split.ts counts these 42 bytes (FC_OVERHEAD).
const HEAD = '{"type":"FeatureCollection","features":[';
const TAIL = "]}";

type PartRow = { batch_no: number; seq_from: number; seq_to: number };

/** Letters, digits, dot, dash and underscore only, so the name is safe in a header and a ZIP. */
const fileBase = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80) || "dataset";

/** "<name>-part-03-of-12.geojson": both numbers padded, so the files sort in order. */
const partName = (base: string, no: number, total: number) => {
  const pad = (n: number) => String(n).padStart(Math.max(2, String(total).length), "0");
  return `${base}-part-${pad(no)}-of-${pad(total)}.geojson`;
};

function streamOf(chunks: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) {
        controller.error(e);
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}

async function partsOf(d: DatasetRow): Promise<PartRow[]> {
  if (d.status === "awaiting_choice") throw new EnterpriseError("Choose how to split the dataset first.", 409);
  const r = await getPool().query<PartRow>("SELECT batch_no, seq_from, seq_to FROM enterprise_batches WHERE dataset_id = $1 ORDER BY batch_no", [d.id]);
  if (!r.rows.length) throw new EnterpriseError("This dataset has no parts to download yet.", 409);
  return r.rows;
}

/** The valid plots of one part, in file order, as minified GeoJSON. */
async function* partChunks(id: string, part: PartRow): AsyncGenerator<Uint8Array> {
  yield enc.encode(HEAD);
  let after = part.seq_from - 1;
  let first = true;
  for (;;) {
    // A part holds at most one EUIS statement (25 MB), so a page of it fits in memory.
    const r = await getPool().query<{ seq: number; feature: string }>(
      "SELECT seq, feature FROM enterprise_records WHERE dataset_id = $1 AND valid AND seq > $2 AND seq <= $3 ORDER BY seq LIMIT 1000",
      [id, after, part.seq_to],
    );
    if (r.rows.length) {
      yield enc.encode((first ? "" : ",") + r.rows.map((x) => x.feature).join(","));
      first = false;
      after = r.rows[r.rows.length - 1].seq;
    }
    if (r.rows.length < 1000) break;
  }
  yield enc.encode(TAIL);
}

export async function partDownload(uid: string, id: string, no: number): Promise<Download> {
  await requireDatabase();
  const d = await ownDataset(uid, id);
  const parts = await partsOf(d);
  const part = parts.find((p) => p.batch_no === no);
  if (!part) throw new EnterpriseError("Part not found.", 404);
  return {
    fileName: partName(fileBase(d.name), no, parts.length),
    contentType: "application/geo+json",
    body: streamOf(partChunks(id, part)),
  };
}

/* -------------------------------------------------------------------------- */
/*  ZIP of every part                                                         */
/* -------------------------------------------------------------------------- */

// CRC-32 (ZIP): Node's own when it has one (Node 20.15+, 22.2+), otherwise a table.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const nativeCrc = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;
function crc32(data: Uint8Array): number {
  if (nativeCrc) return nativeCrc(data) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

type Entry = { name: Buffer; crc: number; size: number; packed: number; offset: number };

/**
 * A plain ZIP (deflate, no ZIP64): each part is built in memory (one EUIS statement,
 * at most 25 MB), compressed and written before the next is read.
 */
async function* zipChunks(id: string, parts: PartRow[], base: string): AsyncGenerator<Uint8Array> {
  const { time, date } = dosDateTime(new Date());
  const entries: Entry[] = [];
  let offset = 0;
  for (const part of parts) {
    const pieces: Uint8Array[] = [];
    for await (const piece of partChunks(id, part)) pieces.push(piece);
    const data = Buffer.concat(pieces);
    const packed = await deflateRaw(data, { level: 6 });
    const name = Buffer.from(partName(base, part.batch_no, parts.length), "utf8");
    const entry: Entry = { name, crc: crc32(data), size: data.length, packed: packed.length, offset };
    if (offset + 30 + name.length + packed.length > 0xffffffff || data.length > 0xffffffff) {
      throw new EnterpriseError("The dataset is too large for one ZIP file. Download the parts one by one.", 413);
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.packed, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    entries.push(entry);
    offset += header.length + name.length + packed.length;
    yield Buffer.concat([header, name]);
    yield packed;
  }
  if (entries.length > 0xffff) throw new EnterpriseError("The dataset has too many parts for one ZIP file. Download the parts one by one.", 413);
  const central: Buffer[] = [];
  let centralSize = 0;
  for (const e of entries) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4); // version made by
    h.writeUInt16LE(20, 6); // version needed
    h.writeUInt16LE(0x0800, 8);
    h.writeUInt16LE(8, 10);
    h.writeUInt16LE(time, 12);
    h.writeUInt16LE(date, 14);
    h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(e.packed, 20);
    h.writeUInt32LE(e.size, 24);
    h.writeUInt16LE(e.name.length, 28);
    // extra, comment, disk, internal and external attributes stay 0
    h.writeUInt32LE(e.offset, 42);
    central.push(h, e.name);
    centralSize += h.length + e.name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  yield Buffer.concat([...central, end]);
}

export async function partsZipDownload(uid: string, id: string): Promise<Download> {
  await requireDatabase();
  const d = await ownDataset(uid, id);
  const parts = await partsOf(d);
  const base = fileBase(d.name);
  return { fileName: `${base}-parts.zip`, contentType: "application/zip", body: streamOf(zipChunks(id, parts, base)) };
}

/* -------------------------------------------------------------------------- */
/*  Results as CSV                                                            */
/* -------------------------------------------------------------------------- */

const COLUMNS = [
  "row",
  "name",
  "plot_id",
  "geometry_type",
  "area_ha",
  "part",
  "status",
  "deforestation_risk",
  "forest_loss_ha",
  "protected_area_status",
  "protected_area_categories",
  "issues",
  "warnings",
  "repairs",
];

/** RFC 4180 quoting; a leading = + - @ is escaped so spreadsheets don't run it as a formula. */
function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

type CsvRow = {
  seq: number;
  name: string;
  plot_ref: string | null;
  geom_type: string | null;
  area_ha: number;
  valid: boolean;
  issues: string[] | null;
  warnings: string[] | null;
  repairs: string[] | null;
  status: RecordStatus;
  deforestation_risk: string | null;
  loss_ha: number | null;
  wdpa_status: string | null;
  categories: string[] | null;
  error: string | null;
};

async function* csvChunks(id: string): AsyncGenerator<Uint8Array> {
  const batches = (
    await getPool().query<PartRow>("SELECT batch_no, seq_from, seq_to FROM enterprise_batches WHERE dataset_id = $1 ORDER BY seq_from", [id])
  ).rows.map((b) => ({ no: b.batch_no, seqFrom: b.seq_from, seqTo: b.seq_to }));
  // A BOM so spreadsheet programs read the names as UTF-8.
  yield enc.encode("\uFEFF" + COLUMNS.join(",") + "\r\n");
  let after = -1;
  for (;;) {
    const r = await getPool().query<CsvRow>(
      `SELECT seq, name, plot_ref, geom_type, area_ha, valid, issues, warnings, repairs, status, deforestation_risk, loss_ha, wdpa_status,
              result->'protectedArea'->'categories' AS categories, error
         FROM enterprise_records WHERE dataset_id = $1 AND seq > $2 ORDER BY seq LIMIT 5000`,
      [id, after],
    );
    if (!r.rows.length) break;
    const lines = r.rows.map((x) => {
      const at = x.valid ? batchIndexOf(batches, x.seq) : -1;
      const notes = x.status === "invalid" ? (x.issues ?? []).join("; ") : x.status === "failed" ? (x.error ?? "") : "";
      return [
        x.seq + 1,
        x.name,
        x.plot_ref,
        x.geom_type,
        Math.round(x.area_ha * 10_000) / 10_000,
        at >= 0 ? batches[at].no : null,
        RECORD_LABEL[x.status] ?? x.status,
        x.deforestation_risk,
        x.loss_ha === null ? null : Math.round(x.loss_ha * 10_000) / 10_000,
        x.wdpa_status,
        Array.isArray(x.categories) ? x.categories.join(" ") : null,
        notes,
        (x.warnings ?? []).join("; "),
        (x.repairs ?? []).join("; "),
      ]
        .map(cell)
        .join(",");
    });
    yield enc.encode(lines.join("\r\n") + "\r\n");
    after = r.rows[r.rows.length - 1].seq;
    if (r.rows.length < 5000) break;
  }
}

export async function resultsCsvDownload(uid: string, id: string): Promise<Download> {
  await requireDatabase();
  const d = await ownDataset(uid, id);
  if (d.status === "uploading" || d.status === "queued" || d.status === "parsing") throw new EnterpriseError("The plots are still being checked.", 409);
  return { fileName: `${fileBase(d.name)}-results.csv`, contentType: "text/csv; charset=utf-8", body: streamOf(csvChunks(id)) };
}

/** The HTTP response for a download. */
export function downloadResponse(file: Download): Response {
  return new Response(file.body, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `attachment; filename="${file.fileName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
