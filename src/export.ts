// XLSX export. Same data as the CSV export, as a multi-sheet workbook so the
// finance team can open it in Excel and pivot. Money is written as real euro
// NUMBERS (cents / 100) with a 2-decimal format, so Excel can SUM them — the
// integer-cents discipline lives in the engine; this is the display edge.

import ExcelJS from "exceljs";
import { byMerchant, byRoute, type GroupTotals } from "./report.js";
import { summarize } from "./reconcile.js";
import type { AuditResult } from "./types.js";

const EUR_FMT = "#,##0.00";
const eur = (cents: number): number => cents / 100;

function addGroupSheet(wb: ExcelJS.Workbook, name: string, keyHeader: string, groups: GroupTotals[]): void {
  const ws = wb.addWorksheet(name);
  ws.columns = [
    { header: keyHeader, key: "key", width: 28 },
    { header: "Trackings", key: "trackings", width: 12 },
    { header: "Overcharged", key: "over", width: 12 },
    { header: "Billed (€)", key: "billed", width: 14, style: { numFmt: EUR_FMT } },
    { header: "Expected (€)", key: "expected", width: 14, style: { numFmt: EUR_FMT } },
    { header: "Overcharge (€)", key: "overcharge", width: 16, style: { numFmt: EUR_FMT } },
  ];
  ws.getRow(1).font = { bold: true };
  for (const g of groups) {
    ws.addRow({
      key: g.key,
      trackings: g.trackingCount,
      over: g.overchargeCount,
      billed: eur(g.billedCents),
      expected: eur(g.expectedCents),
      overcharge: eur(g.overchargeCents),
    });
  }
}

export function buildAuditWorkbook(results: AuditResult[]): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Carrier Invoice Audit";
  const s = summarize(results);

  // Summary sheet
  const sum = wb.addWorksheet("Summary");
  sum.columns = [
    { header: "Metric", key: "m", width: 28 },
    { header: "Value", key: "v", width: 18 },
  ];
  sum.getRow(1).font = { bold: true };
  sum.addRow({ m: "Trackings", v: s.trackingCount });
  for (const [k, n] of Object.entries(s.byClassification)) sum.addRow({ m: k, v: n });
  sum.addRow({ m: "Total billed (€)", v: eur(s.totalBilledCents) }).getCell("v").numFmt = EUR_FMT;
  sum.addRow({ m: "Total expected (€)", v: eur(s.totalExpectedCents) }).getCell("v").numFmt = EUR_FMT;
  const oc = sum.addRow({ m: "TOTAL OVERCHARGE (€)", v: eur(s.totalOverchargeCents) });
  oc.getCell("v").numFmt = EUR_FMT;
  oc.font = { bold: true };

  addGroupSheet(wb, "By Merchant", "Merchant", byMerchant(results));
  addGroupSheet(wb, "By Route", "Route", byRoute(results));

  // Per-tracking sheet
  const tr = wb.addWorksheet("Trackings");
  tr.columns = [
    { header: "Tracking", key: "t", width: 22 },
    { header: "Merchant", key: "m", width: 16 },
    { header: "Origin", key: "o", width: 8 },
    { header: "Destination", key: "d", width: 12 },
    { header: "Method", key: "me", width: 16 },
    { header: "Billed kg", key: "kg", width: 10 },
    { header: "Billed (€)", key: "b", width: 12, style: { numFmt: EUR_FMT } },
    { header: "Expected (€)", key: "e", width: 12, style: { numFmt: EUR_FMT } },
    { header: "Delta (€)", key: "delta", width: 12, style: { numFmt: EUR_FMT } },
    { header: "Classification", key: "c", width: 18 },
  ];
  tr.getRow(1).font = { bold: true };
  for (const r of results) {
    tr.addRow({
      t: r.trackingNumber,
      m: r.merchant ?? "",
      o: r.originIso2 ?? "",
      d: r.destinationIso2 ?? "",
      me: r.method ?? "",
      kg: r.billedWeightKg ?? "",
      b: eur(r.billedNetCents),
      e: r.expectedCents === null ? "" : eur(r.expectedCents),
      delta: r.deltaCents === null ? "" : eur(r.deltaCents),
      c: r.classification,
    });
  }
  return wb;
}

export async function auditWorkbookBuffer(results: AuditResult[]): Promise<Buffer> {
  const wb = buildAuditWorkbook(results);
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}
