// Ingest a SINGLE uploaded breakdown.xlsx — REVER's monthly merchant invoice —
// into per-tracking revenue rows ("what we charged the merchant"). This is the
// upload-time twin of scripts/ingest-revenue.ts (which walks a whole directory
// tree offline): same two sheets, same €→cents parsing, but provenance
// (merchant / period / customer) comes from the upload form, not the file path.

import ExcelJS from "exceljs";
import type { RevenueEntry } from "../revenue.js";

export interface BreakdownProvenance {
  merchant: string;
  period: string;
  customer: string | null;
}

export interface ParsedBreakdown {
  entries: RevenueEntry[]; // one per distinct tracking in this breakdown
  lineCount: number; // sheet rows that contributed (label + adjustment)
  labelCents: number; // Σ label across the file
  adjustmentCents: number; // Σ reweigh adjustment across the file
}

const eurToCents = (v: unknown): number => {
  if (v == null || v === "") return 0;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^\d.,-]/g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

const cellStr = (v: unknown): string =>
  (v == null ? "" : typeof v === "object" ? String((v as { text?: string; result?: unknown }).text ?? (v as { result?: unknown }).result ?? "") : String(v)).trim();

function headerIndex(ws: ExcelJS.Worksheet): Map<string, number> {
  const idx = new Map<string, number>();
  const hdr = ws.getRow(1);
  for (let c = 1; c <= ws.columnCount; c++) {
    const name = cellStr(hdr.getCell(c).value).toLowerCase();
    if (name) idx.set(name, c);
  }
  return idx;
}

/** UPS tracking numbers are `1Z` + 16 chars; the breakdown mixes other refs in. */
const isTracking = (t: string): boolean => /^1Z[A-Z0-9]{8,}$/i.test(t);

/**
 * Parse one breakdown workbook into per-tracking RevenueEntry rows. Each entry
 * carries exactly one source (this breakdown), so the store can shadow/dedup by
 * (merchant, period) and provenance stays traceable.
 */
export async function parseBreakdown(filePath: string, prov: BreakdownProvenance): Promise<ParsedBreakdown> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);

  const map = new Map<string, RevenueEntry>();
  let lineCount = 0;
  let labelTotal = 0;
  let adjustmentTotal = 0;

  const upsert = (
    trackingRaw: string,
    patch: { labelCents?: number; adjustmentCents?: number; country?: string | null; method?: string | null },
  ) => {
    const t = trackingRaw.trim();
    if (!isTracking(t)) return;
    let e = map.get(t);
    if (!e) {
      e = {
        trackingNumber: t,
        labelCents: 0,
        adjustmentCents: 0,
        country: null,
        method: null,
        sources: [{ merchant: prov.merchant, period: prov.period, customer: prov.customer ?? "?", labelCents: 0, adjustmentCents: 0 }],
      };
      map.set(t, e);
    }
    const label = patch.labelCents ?? 0;
    const adj = patch.adjustmentCents ?? 0;
    e.labelCents += label;
    e.adjustmentCents += adj;
    e.sources[0]!.labelCents += label;
    e.sources[0]!.adjustmentCents += adj;
    if (patch.country && !e.country) e.country = patch.country;
    if (patch.method && !e.method) e.method = patch.method;
    labelTotal += label;
    adjustmentTotal += adj;
    lineCount++;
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
        upsert(t, {
          labelCents: eurToCents(row.getCell(cL).value),
          country: cC ? cellStr(row.getCell(cC).value) || null : null,
          method: cM ? cellStr(row.getCell(cM).value) || null : null,
        });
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
        upsert(t, { adjustmentCents: eurToCents(row.getCell(cA).value) });
      }
    }
  }

  if (map.size === 0) {
    throw new Error(
      "No shipments found. Expected an 'Invoiced Logistics' sheet (with 'logistics tracking' + 'label cost' columns) in the breakdown.xlsx.",
    );
  }

  return { entries: [...map.values()], lineCount, labelCents: labelTotal, adjustmentCents: adjustmentTotal };
}
