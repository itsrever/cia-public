// Ingest REVER's monthly merchant invoices (breakdown.xlsx) into a persistent
// revenue map keyed by UPS tracking number — the "what we charged the merchant"
// side of unit economics. Reads the "Invoiced Logistics" (Label Cost) and
// "Logistics Weight Adjustments" (Adjusted Amount) sheets and records provenance
// (merchant / period / customer) so a tracking's revenue can be traced back to
// the exact breakdown(s) it appears in.
//
//   bun scripts/ingest-revenue.ts <rootDir> [outPath] [--period=<substr>]
//
// rootDir is the extracted invoice_files tree:
//   <root>/M <YYYY-MM-DD - YYYY-MM-DD>/<merchant>/<customer>/breakdown.xlsx

import ExcelJS from "exceljs";
import { readdir, writeFile, mkdir } from "node:fs/promises";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

interface RevenueSource {
  merchant: string;
  period: string;
  customer: string;
  labelCents: number;
  adjustmentCents: number;
}
interface RevenueEntry {
  trackingNumber: string;
  labelCents: number; // Σ Label Cost across breakdowns
  adjustmentCents: number; // Σ reweigh Adjusted Amount
  country: string | null;
  method: string | null;
  sources: RevenueSource[]; // where this tracking was billed (provenance)
}

const eurToCents = (v: unknown): number => {
  if (v == null || v === "") return 0;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^\d.,-]/g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const cellStr = (v: unknown): string => (v == null ? "" : typeof v === "object" ? String((v as { text?: string }).text ?? "") : String(v)).trim();

function headerIndex(ws: ExcelJS.Worksheet): Map<string, number> {
  const idx = new Map<string, number>();
  const hdr = ws.getRow(1);
  for (let c = 1; c <= ws.columnCount; c++) {
    const name = cellStr(hdr.getCell(c).value).toLowerCase();
    if (name) idx.set(name, c);
  }
  return idx;
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) yield* walk(p);
    else if (ent.isFile() && ent.name.toLowerCase() === "breakdown.xlsx") yield p;
  }
}

// Path tail: ".../M <period>/<merchant>/<customer>/breakdown.xlsx"
function provenanceFromPath(root: string, file: string): { period: string; merchant: string; customer: string } {
  const parts = relative(root, file).split(sep);
  const mi = parts.findIndex((p) => /^M\s+\d{4}-\d{2}-\d{2}/.test(p));
  if (mi >= 0) return { period: parts[mi]!, merchant: parts[mi + 1] ?? "?", customer: parts[mi + 2] ?? "?" };
  return { period: "?", merchant: parts[0] ?? "?", customer: "?" };
}

async function main() {
  const root = process.argv[2];
  if (!root) throw new Error("usage: bun scripts/ingest-revenue.ts <rootDir> [outPath] [--period=<substr>]");
  const outPath = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : join(ROOT, "data", "revenue.json");
  const periodArg = process.argv.find((a) => a.startsWith("--period="))?.slice("--period=".length);

  const map = new Map<string, RevenueEntry>();
  let files = 0, rows = 0, skipped = 0;

  for await (const file of walk(root)) {
    const prov = provenanceFromPath(root, file);
    if (periodArg && !prov.period.includes(periodArg)) continue;
    files++;
    let wb: ExcelJS.Workbook;
    try {
      wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(file);
    } catch (e) {
      skipped++;
      if (skipped <= 5) console.error("skip (unreadable):", file, (e as Error).message);
      continue;
    }

    const upsert = (tracking: string, patch: Partial<RevenueEntry>, src: Partial<RevenueSource>) => {
      const t = tracking.trim();
      if (!/^1Z[A-Z0-9]{8,}$/i.test(t)) return;
      let e = map.get(t);
      if (!e) { e = { trackingNumber: t, labelCents: 0, adjustmentCents: 0, country: null, method: null, sources: [] }; map.set(t, e); }
      e.labelCents += patch.labelCents ?? 0;
      e.adjustmentCents += patch.adjustmentCents ?? 0;
      if (patch.country && !e.country) e.country = patch.country;
      if (patch.method && !e.method) e.method = patch.method;
      e.sources.push({ merchant: prov.merchant, period: prov.period, customer: prov.customer, labelCents: src.labelCents ?? 0, adjustmentCents: src.adjustmentCents ?? 0 });
      rows++;
    };

    const logi = wb.worksheets.find((w) => /invoiced logistics/i.test(w.name));
    if (logi) {
      const h = headerIndex(logi);
      const cT = h.get("logistics tracking"), cL = h.get("label cost"), cC = h.get("country"), cM = h.get("logistics method");
      if (cT && cL) {
        for (let r = 2; r <= logi.rowCount; r++) {
          const row = logi.getRow(r);
          const t = cellStr(row.getCell(cT).value);
          if (!t) continue;
          const labelCents = eurToCents(row.getCell(cL).value);
          upsert(t, { labelCents, country: cC ? cellStr(row.getCell(cC).value) || null : null, method: cM ? cellStr(row.getCell(cM).value) || null : null }, { labelCents });
        }
      }
    }
    const adj = wb.worksheets.find((w) => /weight adjustments/i.test(w.name));
    if (adj) {
      const h = headerIndex(adj);
      const cT = h.get("logistics tracking"), cA = h.get("adjusted amount");
      if (cT && cA) {
        for (let r = 2; r <= adj.rowCount; r++) {
          const row = adj.getRow(r);
          const t = cellStr(row.getCell(cT).value);
          if (!t) continue;
          const adjustmentCents = eurToCents(row.getCell(cA).value);
          upsert(t, { adjustmentCents }, { adjustmentCents });
        }
      }
    }
    if (files % 250 === 0) console.error(`… ${files} files, ${map.size} trackings`);
  }

  await mkdir(dirname(outPath), { recursive: true });
  const obj: Record<string, RevenueEntry> = {};
  for (const [t, e] of map) obj[t] = e;
  await writeFile(outPath, JSON.stringify(obj));
  console.log(`done: ${files} breakdowns (${skipped} skipped), ${rows} line rows -> ${map.size} trackings`);
  console.log(`wrote ${outPath}`);
}

await main();
