import { describe, it, expect } from "vitest";
import { byMerchant, byRoute, groupCsv, trackingCsv, totalChargesByTrackingMap } from "./report.js";
import { summarize } from "./reconcile.js";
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
  res({ trackingNumber: "A", merchant: "acme", billedNetCents: 2400, expectedCents: 2120, deltaCents: 280, classification: "OVERCHARGE" }),
  res({ trackingNumber: "B", merchant: "acme", billedNetCents: 2120, expectedCents: 2120, deltaCents: 0, classification: "MATCH" }),
  res({ trackingNumber: "C", merchant: "initech", originIso2: "FR", billedNetCents: 1000, expectedCents: 800, deltaCents: 200, classification: "OVERCHARGE" }),
  res({ trackingNumber: "D", merchant: null, originIso2: null, destinationIso2: null, billedNetCents: 999, expectedCents: null, deltaCents: null, classification: "NO_CONTRACT_RATE" }),
  res({ trackingNumber: "E", merchant: "initech", originIso2: "FR", billedNetCents: 500, expectedCents: 650, deltaCents: -150, classification: "UNDERCHARGE" }),
];

import { setAccountRouting } from "./reconcile.js";
// Fictional account codes (the real ones live only in the server's private .env).
setAccountRouting({ main: "AB1234", domestic: "CD5678", domesticDestinations: ["IT", "FR", "DE", "NL"] });

describe("aggregations cross-foot with the summary", () => {
  it("by-merchant overcharge sums to the invoice total", () => {
    const total = summarize(results).totalOverchargeCents;
    const merchSum = byMerchant(results).reduce((a, g) => a + g.overchargeCents, 0);
    const routeSum = byRoute(results).reduce((a, g) => a + g.overchargeCents, 0);
    expect(total).toBe(480);
    expect(merchSum).toBe(480);
    expect(routeSum).toBe(480);
  });

  it("by-merchant/route undercharge sums to the invoice total", () => {
    const total = summarize(results).totalUnderchargeCents;
    const merchSum = byMerchant(results).reduce((a, g) => a + g.underchargeCents, 0);
    const routeSum = byRoute(results).reduce((a, g) => a + g.underchargeCents, 0);
    expect(total).toBe(150); // only tracking E, billed 500 vs expected 650
    expect(merchSum).toBe(150);
    expect(routeSum).toBe(150);
  });

  it("groups merchants and sorts by overcharge desc", () => {
    const m = byMerchant(results);
    expect(m[0]!.key).toBe("acme");
    expect(m[0]!.overchargeCents).toBe(280);
    const unmapped = m.find((g) => g.key === "UNMAPPED_MERCHANT")!;
    expect(unmapped.trackingCount).toBe(1);
    expect(unmapped.billedCents).toBe(0); // no expected -> not counted in priced totals
  });

  it("routes key by origin->destination", () => {
    const r = byRoute(results);
    expect(r.map((g) => g.key).sort()).toEqual(["?->?", "FR->ES", "LU->ES"]);
  });
});

describe("noDiscountCount aggregation", () => {
  it("counts no-discount trackings per group", () => {
    const withDiscountGaps: AuditResult[] = [
      res({ trackingNumber: "A", merchant: "acme", transportGrossCents: 2500, transportDiscountCents: 0 }),
      res({ trackingNumber: "B", merchant: "acme", transportGrossCents: 2200, transportDiscountCents: 100 }),
      res({ trackingNumber: "C", merchant: "initech", originIso2: "FR", transportGrossCents: 1000, transportDiscountCents: 0 }),
    ];
    const acme = byMerchant(withDiscountGaps).find((g) => g.key === "acme")!;
    expect(acme.noDiscountCount).toBe(1);
    const adEs = byRoute(withDiscountGaps).find((g) => g.key === "LU->ES")!;
    expect(adEs.noDiscountCount).toBe(1);
    const frEs = byRoute(withDiscountGaps).find((g) => g.key === "FR->ES")!;
    expect(frEs.noDiscountCount).toBe(1);
  });
});

describe("accountMismatchCount aggregation", () => {
  it("counts account-mismatched trackings per group", () => {
    const withAccounts: AuditResult[] = [
      // Domestic IT should be billed under CD5678 -- this one was billed under AB1234 instead -> mismatch.
      res({ trackingNumber: "1ZAB12348630973427", merchant: "acme", originIso2: "IT", destinationIso2: "IT" }),
      // Domestic IT, correctly billed under CD5678 -> compliant.
      res({ trackingNumber: "1ZCD567888630973427", merchant: "acme", originIso2: "IT", destinationIso2: "IT" }),
      // Cross-border FR->IT should be billed under AB1234 -- and is -> compliant.
      res({ trackingNumber: "1ZAB12348630973999", merchant: "initech", originIso2: "FR", destinationIso2: "IT" }),
    ];
    const acme = byMerchant(withAccounts).find((g) => g.key === "acme")!;
    expect(acme.accountMismatchCount).toBe(1);
    const itIt = byRoute(withAccounts).find((g) => g.key === "IT->IT")!;
    expect(itIt.accountMismatchCount).toBe(1);
    const frIt = byRoute(withAccounts).find((g) => g.key === "FR->IT")!;
    expect(frIt.accountMismatchCount).toBe(0);
  });
});

describe("services aggregation", () => {
  it("collects distinct service levels per group, sorted, empty when none", () => {
    const withServices: AuditResult[] = [
      res({ trackingNumber: "A", merchant: "acme", service: "TB Standard" }),
      res({ trackingNumber: "B", merchant: "acme", service: "WW Express Saver" }),
      res({ trackingNumber: "C", merchant: "acme", service: "TB Standard" }), // duplicate -- collapses
      res({ trackingNumber: "D", merchant: "initech", originIso2: "FR", service: null }), // CSV-sourced, no service
    ];
    const acme = byMerchant(withServices).find((g) => g.key === "acme")!;
    expect(acme.services).toEqual(["TB Standard", "WW Express Saver"]); // sorted, deduped
    const initech = byMerchant(withServices).find((g) => g.key === "initech")!;
    expect(initech.services).toEqual([]);

    const adEs = byRoute(withServices).find((g) => g.key === "LU->ES")!;
    expect(adEs.services).toEqual(["TB Standard", "WW Express Saver"]);
  });
});

describe("totalChargesCents (full cost across every charge line, not just transport)", () => {
  it("falls back to the transport-only billedCents when no totalChargesByTracking map is passed", () => {
    const acme = byMerchant(results).find((g) => g.key === "acme")!;
    expect(acme.totalChargesCents).toBe(acme.billedCents);
  });

  it("sums every charge line per tracking (transport + fuel + ...) when a map is supplied", () => {
    const map = totalChargesByTrackingMap([
      { trackingNumber: "A", amountNetCents: 2400 }, // FRT -- matches results' billedNetCents
      { trackingNumber: "A", amountNetCents: 300 }, // FSC -- extra, not in billedCents
      { trackingNumber: "B", amountNetCents: 2120 }, // FRT only, no extra charges
    ]);
    const acme = byMerchant(results, map).find((g) => g.key === "acme")!;
    expect(acme.billedCents).toBe(4520); // 2400 (A) + 2120 (B), transport-only
    expect(acme.totalChargesCents).toBe(4820); // (2400+300) + 2120 -- includes A's fuel line
  });
});

describe("CSV export", () => {
  it("group CSV has header + a row per group", () => {
    const csv = groupCsv(byMerchant(results));
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("key,trackings,overcharged,undercharged,no_tier_discount,billed_eur,total_ups_charges_eur,expected_eur,overcharge_eur,undercharge_eur");
    expect(lines).toHaveLength(1 + 3);
    // No totalChargesByTracking map passed -- total_ups_charges_eur falls back to billed_eur (transport-only).
    expect(csv).toContain("acme,2,1,0,0,45.20,45.20,42.40,2.80,0.00");
  });

  it("tracking CSV escapes and formats money", () => {
    const csv = trackingCsv(results);
    expect(csv.split("\n")[0]).toContain("tracking,merchant,origin");
    expect(csv).toContain("A,acme,LU,ES,DROP_OFF_POINT,1,24.00,21.20,2.80,OVERCHARGE");
    expect(csv).toContain("D,,,,DROP_OFF_POINT,1,9.99,,,NO_CONTRACT_RATE");
  });
});
