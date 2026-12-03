import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { auditWorkbookBuffer } from "./export.js";
import type { AuditResult } from "./types.js";

function res(over: Partial<AuditResult>): AuditResult {
  return {
    trackingNumber: "T",
    merchant: "acme",
    originIso2: "LU",
    destinationIso2: "ES",
    method: "DROP_OFF_POINT",
    billedWeightKg: 1,
    service: null,
    billedNetCents: 0,
    expectedCents: 0,
    deltaCents: 0,
    classification: "MATCH",
    ...over,
  };
}

const results: AuditResult[] = [
  res({ trackingNumber: "A", billedNetCents: 2500, expectedCents: 2120, deltaCents: 280, classification: "OVERCHARGE" }),
  res({ trackingNumber: "B", merchant: "initech", billedNetCents: 1000, expectedCents: 800, deltaCents: 200, classification: "OVERCHARGE" }),
  res({ trackingNumber: "C", billedNetCents: 2120, expectedCents: 2120, deltaCents: 0, classification: "MATCH" }),
];

describe("xlsx export", () => {
  it("round-trips and the workbook sums the overcharge in euros", async () => {
    const buf = await auditWorkbookBuffer(results);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);

    expect(wb.worksheets.map((w) => w.name)).toEqual([
      "Summary",
      "By Merchant",
      "By Route",
      "Trackings",
    ]);

    // Summary: find the TOTAL OVERCHARGE row -> 480 cents = €4.80
    const summary = wb.getWorksheet("Summary")!;
    let total: number | undefined;
    summary.eachRow((row) => {
      if (String(row.getCell(1).value).startsWith("TOTAL OVERCHARGE")) {
        total = Number(row.getCell(2).value);
      }
    });
    expect(total).toBeCloseTo(4.8, 2);

    // Trackings sheet: header + 3 data rows
    expect(wb.getWorksheet("Trackings")!.rowCount).toBe(4);
  });
});
