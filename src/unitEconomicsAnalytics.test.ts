import { describe, it, expect } from "vitest";
import { computeUnitEconomicsAnalytics } from "./unitEconomicsAnalytics.js";
import { summarize } from "./reconcile.js";
import { RevenueStore, type RevenueEntry } from "./revenue.js";
import type { AuditResult } from "./types.js";
import type { StoredInvoice } from "./store.js";

function result(over: Partial<AuditResult>): AuditResult {
  return {
    trackingNumber: "T",
    merchant: "acme",
    originIso2: "ES",
    destinationIso2: "FR",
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

function invoice(id: string, invoiceDate: string | null, results: AuditResult[]): StoredInvoice {
  return {
    id,
    invoiceNumber: id,
    invoiceDate,
    sourceFormat: "csv",
    lineCount: results.length,
    reconciled: true,
    uploadedAt: `${invoiceDate ?? "2026-01-01"}T00:00:00Z`,
    results,
    charges: [],
    summary: summarize(results),
  };
}

function revenueEntry(t: string, chargedCents: number, over: Partial<RevenueEntry> = {}): [string, RevenueEntry] {
  return [t, { trackingNumber: t, labelCents: chargedCents, adjustmentCents: 0, country: null, method: null, sources: [], ...over }];
}

// A1: ES->FR, acme, billed 1000, charged 1500 -> margin +500 (profitable)
// A2: ES->FR, acme, billed 2000, charged 1200 -> margin -800 (below cost)
// B1: BE->NL, initech, billed 500, NO revenue entry -> uncovered
const invA = invoice("A", "2026-03-05", [
  result({ trackingNumber: "A1", merchant: "acme", billedNetCents: 1000 }),
  result({ trackingNumber: "A2", merchant: "acme", billedNetCents: 2000 }),
]);
const invB = invoice("B", "2026-03-20", [
  result({ trackingNumber: "B1", merchant: "initech", originIso2: "BE", destinationIso2: "NL", billedNetCents: 500 }),
]);
const invC = invoice("C", "2025-01-10", [
  result({ trackingNumber: "C1", merchant: "acme", billedNetCents: 300 }),
]);
const revenue = new RevenueStore(
  new Map([revenueEntry("A1", 1500), revenueEntry("A2", 1200), revenueEntry("C1", 400)]),
);

describe("computeUnitEconomicsAnalytics", () => {
  it("overall cross-foots: revenue/cost/margin only over covered (revenue-matched) trackings", () => {
    const a = computeUnitEconomicsAnalytics([invA, invB, invC], revenue);
    expect(a.overall.trackingCount).toBe(4);
    expect(a.overall.covered).toBe(3); // A1, A2, C1
    expect(a.overall.uncovered).toBe(1); // B1
    expect(a.overall.revenueCents).toBe(1500 + 1200 + 400);
    expect(a.overall.costCents).toBe(1000 + 2000 + 300);
    expect(a.overall.marginCents).toBe(1500 + 1200 + 400 - (1000 + 2000 + 300));
    expect(a.overall.belowCost).toBe(1); // A2 only
  });

  it("byMonth buckets by the UPS invoice month, chronological", () => {
    const a = computeUnitEconomicsAnalytics([invA, invB, invC], revenue);
    expect(a.byMonth.map((p) => p.key)).toEqual(["2025-01", "2026-03"]);
    const mar = a.byMonth.find((p) => p.key === "2026-03")!;
    expect(mar.label).toBe("March 2026");
    expect(mar.invoiceCount).toBe(2); // A + B
    expect(mar.trackingCount).toBe(3); // A1, A2, B1
    expect(mar.covered).toBe(2); // A1, A2
    expect(mar.marginCents).toBe(1500 + 1200 - (1000 + 2000));
    const jan = a.byMonth.find((p) => p.key === "2025-01")!;
    expect(jan.marginCents).toBe(400 - 300);
  });

  it("byYear buckets the same way, coarser grain", () => {
    const a = computeUnitEconomicsAnalytics([invA, invB, invC], revenue);
    expect(a.byYear.map((p) => p.key)).toEqual(["2025", "2026"]);
    const y2026 = a.byYear.find((p) => p.key === "2026")!;
    expect(y2026.trackingCount).toBe(3);
    expect(y2026.covered).toBe(2);
  });

  it("byRoute/byMerchant sum margin, sorted worst-margin first", () => {
    const a = computeUnitEconomicsAnalytics([invA, invB, invC], revenue);
    const esfr = a.byRoute.find((g) => g.key === "ES->FR")!;
    expect(esfr.trackingCount).toBe(3); // A1, A2, C1
    expect(esfr.marginCents).toBe(1500 + 1200 + 400 - (1000 + 2000 + 300));
    const benl = a.byRoute.find((g) => g.key === "BE->NL")!;
    expect(benl.uncovered).toBe(1);
    expect(benl.covered).toBe(0);

    const acme = a.byMerchant.find((g) => g.key === "acme")!;
    expect(acme.trackingCount).toBe(3);
    const initech = a.byMerchant.find((g) => g.key === "initech")!;
    expect(initech.uncovered).toBe(1);

    // worst margin first
    expect(a.byMerchant[0]!.key).toBe(a.byMerchant[0]!.marginCents <= a.byMerchant[1]!.marginCents ? "acme" : "initech");
  });

  it("re-billed tracking: cost sums across invoices, revenue counted only once", () => {
    const rebill1 = invoice("X", "2026-04-01", [result({ trackingNumber: "SAME1", originIso2: "IT", destinationIso2: "IT", billedNetCents: 500 })]);
    const rebill2 = invoice("Y", "2026-04-15", [result({ trackingNumber: "SAME1", originIso2: "IT", destinationIso2: "IT", billedNetCents: 300 })]);
    const rev = new RevenueStore(new Map([revenueEntry("SAME1", 1000)]));
    const a = computeUnitEconomicsAnalytics([rebill1, rebill2], rev);
    expect(a.overall.trackingCount).toBe(1); // one tracking, not two
    expect(a.overall.costCents).toBe(500 + 300); // cost summed across both bills
    expect(a.overall.revenueCents).toBe(1000); // revenue NOT doubled
    expect(a.overall.marginCents).toBe(1000 - 800);
    // attributed to the earliest invoice's month
    expect(a.byMonth).toHaveLength(1);
    expect(a.byMonth[0]!.key).toBe("2026-04");
    expect(a.byMonth[0]!.invoiceCount).toBe(2); // both invoices counted
  });

  it("handles zero invoices and zero revenue without throwing", () => {
    const a = computeUnitEconomicsAnalytics([], new RevenueStore());
    expect(a.overall.trackingCount).toBe(0);
    expect(a.byMonth).toEqual([]);
    expect(a.byYear).toEqual([]);
    expect(a.byRoute).toEqual([]);
    expect(a.byMerchant).toEqual([]);
  });
});
