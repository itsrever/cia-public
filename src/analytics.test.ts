import { describe, it, expect } from "vitest";
import { computeAnalytics } from "./analytics.js";
import { summarize } from "./reconcile.js";
import type { AuditResult } from "./types.js";
import type { StoredInvoice } from "./store.js";

function result(over: Partial<AuditResult>): AuditResult {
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

function invoice(id: string, invoiceDate: string | null, results: AuditResult[], charges: StoredInvoice["charges"] = []): StoredInvoice {
  return {
    id,
    invoiceNumber: id,
    invoiceDate,
    sourceFormat: "csv",
    lineCount: results.length,
    reconciled: true,
    uploadedAt: `${invoiceDate ?? "2026-01-01"}T00:00:00Z`,
    results,
    charges,
    summary: summarize(results),
  };
}

// Two invoices in March 2026 (one OVERCHARGE, one UNDERCHARGE), one in Jan 2025.
const invA = invoice("A", "2026-03-05", [
  result({ trackingNumber: "A1", merchant: "acme", billedNetCents: 2500, expectedCents: 2120, deltaCents: 280, classification: "OVERCHARGE" }),
]);
const invB = invoice("B", "2026-03-20", [
  result({ trackingNumber: "B1", merchant: "initech", originIso2: "FR", billedNetCents: 500, expectedCents: 650, deltaCents: -150, classification: "UNDERCHARGE" }),
]);
const invC = invoice("C", "2025-01-10", [
  result({ trackingNumber: "C1", merchant: "acme", billedNetCents: 2120, expectedCents: 2120, deltaCents: 0, classification: "MATCH" }),
]);

describe("computeAnalytics", () => {
  it("buckets by month, chronological ascending, summing each period's contributions", () => {
    const a = computeAnalytics([invA, invB, invC]);
    expect(a.byMonth.map((p) => p.key)).toEqual(["2025-01", "2026-03"]);
    const mar = a.byMonth.find((p) => p.key === "2026-03")!;
    expect(mar.label).toBe("March 2026");
    expect(mar.invoiceCount).toBe(2);
    expect(mar.trackingCount).toBe(2);
    expect(mar.overchargeCents).toBe(280);
    expect(mar.underchargeCents).toBe(150);
  });

  it("buckets by year the same way, coarser grain", () => {
    const a = computeAnalytics([invA, invB, invC]);
    expect(a.byYear.map((p) => p.key)).toEqual(["2025", "2026"]);
    const y2026 = a.byYear.find((p) => p.key === "2026")!;
    expect(y2026.invoiceCount).toBe(2);
    expect(y2026.overchargeCents).toBe(280);
    expect(y2026.underchargeCents).toBe(150);
  });

  it("byInvoice lists each invoice separately, sorted by date", () => {
    const a = computeAnalytics([invB, invA, invC]); // deliberately out of order
    expect(a.byInvoice.map((i) => i.id)).toEqual(["C", "A", "B"]);
    expect(a.byInvoice.find((i) => i.id === "A")!.overchargeCents).toBe(280);
    expect(a.byInvoice.find((i) => i.id === "B")!.underchargeCents).toBe(150);
  });

  it("byMerchant/byRoute aggregate across every invoice, cross-footing with overall", () => {
    const a = computeAnalytics([invA, invB, invC]);
    expect(a.overall.totalOverchargeCents).toBe(280);
    expect(a.overall.totalUnderchargeCents).toBe(150);
    expect(a.byMerchant.reduce((s, g) => s + g.overchargeCents, 0)).toBe(280);
    expect(a.byRoute.reduce((s, g) => s + g.underchargeCents, 0)).toBe(150);
    const initech = a.byMerchant.find((g) => g.key === "initech")!;
    expect(initech.underchargeCents).toBe(150);
  });

  it("noDiscountCount flows through byMonth, byYear, and byInvoice", () => {
    const invD = invoice("D", "2026-03-25", [
      result({ trackingNumber: "D1", merchant: "acme", transportGrossCents: 1000, transportDiscountCents: 0 }),
      result({ trackingNumber: "D2", merchant: "acme", transportGrossCents: 900, transportDiscountCents: 50 }),
    ]);
    const a = computeAnalytics([invA, invD]);
    expect(a.byInvoice.find((i) => i.id === "D")!.noDiscountCount).toBe(1); // D1 only
    expect(a.byInvoice.find((i) => i.id === "A")!.noDiscountCount).toBe(0);
    const mar = a.byMonth.find((p) => p.key === "2026-03")!;
    expect(mar.noDiscountCount).toBe(1); // A + D combined, only D1 qualifies
    const y2026 = a.byYear.find((p) => p.key === "2026")!;
    expect(y2026.noDiscountCount).toBe(1);
  });

  it("invoiceCount reflects the number of real invoices, not periods or trackings", () => {
    expect(computeAnalytics([invA, invB, invC]).invoiceCount).toBe(3);
  });

  it("handles zero invoices without throwing", () => {
    const a = computeAnalytics([]);
    expect(a.invoiceCount).toBe(0);
    expect(a.byMonth).toEqual([]);
    expect(a.byYear).toEqual([]);
    expect(a.byInvoice).toEqual([]);
    expect(a.overall.totalOverchargeCents).toBe(0);
  });
});

describe("totalChargesCents (full cost across every charge line, not just transport)", () => {
  it("sums every charge line per tracking, flowing through byMonth/byInvoice/byMerchant/byRoute/overall", () => {
    const invE = invoice(
      "E",
      "2026-04-05",
      [result({ trackingNumber: "E1", merchant: "acme", billedNetCents: 2500, expectedCents: 2120, deltaCents: 280, classification: "OVERCHARGE" })],
      [
        { trackingNumber: "E1", chargeClass: "FRT", amountNetCents: 2500, originIso2: "LU", destinationIso2: "ES", billedWeightKg: 1, destinatarioCompany: null },
        { trackingNumber: "E1", chargeClass: "FSC", amountNetCents: 300, originIso2: "LU", destinationIso2: "ES", billedWeightKg: 1, destinatarioCompany: null },
      ],
    );
    const a = computeAnalytics([invE]);
    expect(a.byInvoice[0]!.billedCents).toBe(2500); // transport-only
    expect(a.byInvoice[0]!.totalChargesCents).toBe(2800); // + the 3.00 fuel line
    const apr = a.byMonth.find((p) => p.key === "2026-04")!;
    expect(apr.totalChargesCents).toBe(2800);
    const acme = a.byMerchant.find((g) => g.key === "acme")!;
    expect(acme.totalChargesCents).toBe(2800);
    const adEs = a.byRoute.find((g) => g.key === "LU->ES")!;
    expect(adEs.totalChargesCents).toBe(2800);
    expect(a.overallTotalChargesCents).toBe(2800);
  });
});
