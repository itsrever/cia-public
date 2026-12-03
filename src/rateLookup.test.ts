import { describe, it, expect } from "vitest";
import { computeRateLookup, computeRateLookupByDestination, rateLookupByDestinationCsv } from "./rateLookup.js";
import { buildRateCard } from "./rates.js";
import type { AuditResult, InvoiceCharge } from "./types.js";

const rateCard = buildRateCard([
  { origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 344 },
  { origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 2, logistics_cost: 444 },
  { origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 3, logistics_cost: 544 },
  // kg 4/5 deliberately absent from the card -- a real gap in coverage.
]);

// UPS's standard published TIER1 card -- a benchmark, always more expensive than our negotiated rate.
const tier1Card = buildRateCard([
  { origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 900 },
]);
const emptyTier1 = buildRateCard([]);

function r(over: Partial<AuditResult>): AuditResult {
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

function c(over: Partial<InvoiceCharge>): InvoiceCharge {
  return {
    trackingNumber: "T",
    chargeClass: "FRT",
    amountNetCents: 0,
    originIso2: null,
    destinationIso2: null,
    billedWeightKg: null,
    destinatarioCompany: null,
    ...over,
  };
}

describe("computeRateLookup", () => {
  it("kg=1: a clear consistent de-facto rate, above the contracted price", () => {
    const results = [
      r({ trackingNumber: "A", billedWeightKg: 1, billedNetCents: 987 }),
      r({ trackingNumber: "B", billedWeightKg: 1, billedNetCents: 987 }),
      r({ trackingNumber: "C", billedWeightKg: 0.6, billedNetCents: 987 }), // rounds up to tier 1 too
      r({ trackingNumber: "D", billedWeightKg: 1, billedNetCents: 1200 }), // an outlier
    ];
    const res = computeRateLookup(results, [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    const t1 = res.tiers.find((t) => t.kg === 1)!;
    expect(t1.contractedCents).toBe(344);
    expect(t1.sampleCount).toBe(4);
    expect(t1.modeCents).toBe(987);
    expect(t1.modeCount).toBe(3);
    expect(t1.modePct).toBe(75);
    expect(t1.minCents).toBe(987);
    expect(t1.maxCents).toBe(1200);
    expect(t1.deltaCents).toBe(987 - 344); // consistently overcharged by €6.43
  });

  it("a tier with zero shipments still appears (from the contract ladder), with nulls", () => {
    const res = computeRateLookup([r({ billedWeightKg: 1 })], [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    const t2 = res.tiers.find((t) => t.kg === 2)!;
    expect(t2.contractedCents).toBe(444);
    expect(t2.sampleCount).toBe(0);
    expect(t2.modeCents).toBeNull();
    expect(t2.modePct).toBe(0);
    expect(t2.deltaCents).toBeNull();
  });

  it("a tier with shipments but no contract rate on the card still surfaces (kg 4/5 gap)", () => {
    const results = [r({ trackingNumber: "E", billedWeightKg: 4, billedNetCents: 700 })];
    const res = computeRateLookup(results, [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    const t4 = res.tiers.find((t) => t.kg === 4)!;
    expect(t4.contractedCents).toBeNull();
    expect(t4.sampleCount).toBe(1);
    expect(t4.modeCents).toBe(700);
    expect(t4.deltaCents).toBeNull(); // can't diff against an unknown contract price
  });

  it("no clear consistent rate (every shipment billed differently) -> low modePct, still reports SOME mode", () => {
    const results = [
      r({ trackingNumber: "F", billedWeightKg: 3, billedNetCents: 500 }),
      r({ trackingNumber: "G", billedWeightKg: 3, billedNetCents: 600 }),
      r({ trackingNumber: "H", billedWeightKg: 3, billedNetCents: 700 }),
    ];
    const res = computeRateLookup(results, [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    const t3 = res.tiers.find((t) => t.kg === 3)!;
    expect(t3.sampleCount).toBe(3);
    expect(t3.modeCount).toBe(1);
    expect(t3.modePct).toBe(33);
    expect(t3.medianCents).toBe(600);
  });

  it("excludes shipments on a different route, method, or beyond maxKg", () => {
    const results = [
      r({ trackingNumber: "OTHER_ROUTE", destinationIso2: "DE", billedWeightKg: 1, billedNetCents: 999 }),
      r({ trackingNumber: "OTHER_METHOD", method: "HOME_PICK_UP", billedWeightKg: 1, billedNetCents: 999 }),
      r({ trackingNumber: "TOO_HEAVY", billedWeightKg: 50, billedNetCents: 999 }), // no tier <= maxKg
      r({ trackingNumber: "IN_RANGE", billedWeightKg: 1, billedNetCents: 344 }),
    ];
    const res = computeRateLookup(results, [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    const totalSamples = res.tiers.reduce((s, t) => s + t.sampleCount, 0);
    expect(totalSamples).toBe(1); // only IN_RANGE counted
  });

  it("handles zero results without throwing, still lists kg 1..maxKg", () => {
    const res = computeRateLookup([], [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    expect(res.tiers.map((t) => t.kg)).toEqual([1, 2, 3, 4, 5]);
    expect(res.tiers.every((t) => t.sampleCount === 0)).toBe(true);
    expect(res.tiers.filter((t) => t.contractedCents !== null).map((t) => t.kg)).toEqual([1, 2, 3]); // 4/5 genuinely uncontracted
    expect(res.tiers.every((t) => t.tier1Cents === null)).toBe(true); // emptyTier1 has no lanes at all
    expect(res.tiers.every((t) => t.breakdown.totalCents === 0)).toBe(true);
  });

  it("tier1Cents is the benchmark UPS card's price, independent of contractedCents", () => {
    const res = computeRateLookup([], [], rateCard, tier1Card, "ES", "FR", "DROP_OFF_POINT", 3);
    const t1 = res.tiers.find((t) => t.kg === 1)!;
    expect(t1.contractedCents).toBe(344); // our negotiated rate
    expect(t1.tier1Cents).toBe(900); // UPS's standard published rate -- much higher
    // kg 2/3 aren't on the tier1 card at all (only kg 1 was seeded) -- null, same "unknown lane" semantics as contractedCents.
    expect(res.tiers.find((t) => t.kg === 2)!.tier1Cents).toBeNull();
  });

  it("breakdown sums every charge line (not just FRT) for trackings that land in a bucket", () => {
    const results = [
      r({ trackingNumber: "X", billedWeightKg: 1, billedNetCents: 500 }),
      r({ trackingNumber: "Y", billedWeightKg: 2, billedNetCents: 600 }),
    ];
    const charges = [
      c({ trackingNumber: "X", chargeClass: "FRT", amountNetCents: 500 }),
      c({ trackingNumber: "X", chargeClass: "FSC", amountNetCents: 50 }),
      c({ trackingNumber: "X", chargeClass: "TAX", amountNetCents: 20 }),
      c({ trackingNumber: "Y", chargeClass: "FRT", amountNetCents: 600 }),
      c({ trackingNumber: "Z", chargeClass: "FRT", amountNetCents: 999 }), // Z never appears in results -- excluded
    ];
    const res = computeRateLookup(results, charges, rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    const t1 = res.tiers.find((t) => t.kg === 1)!;
    expect(t1.breakdown).toEqual({ ratesCents: 500, fuelCents: 50, aduanasCents: 20, labelCents: 0, surchargesCents: 0, otherCents: 0, totalCents: 570 });
    expect(t1.avgFullCostCents).toBe(570); // one shipment in this bucket -- average == total
    const t2 = res.tiers.find((t) => t.kg === 2)!;
    expect(t2.breakdown).toEqual({ ratesCents: 600, fuelCents: 0, aduanasCents: 0, labelCents: 0, surchargesCents: 0, otherCents: 0, totalCents: 600 });
    expect(t2.avgFullCostCents).toBe(600);
  });

  it("avgFullCostCents is null for a bucket with no shipments", () => {
    const res = computeRateLookup([], [], rateCard, emptyTier1, "ES", "FR", "DROP_OFF_POINT", 5);
    expect(res.tiers.find((t) => t.kg === 1)!.avgFullCostCents).toBeNull();
  });
});

describe("computeRateLookupByDestination", () => {
  // Two contracted origins into FR; LU has no tier1 lane at all.
  const destCard = buildRateCard([
    { origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 344 },
    { origin: "LU", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 400 },
  ]);
  const destTier1 = buildRateCard([{ origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 900 }]);

  it("lists every contracted origin into the destination, at kg=1", () => {
    const res = computeRateLookupByDestination([], [], destCard, destTier1, "FR", "DROP_OFF_POINT", 1);
    expect(res.destination).toBe("FR");
    expect(res.kg).toBe(1);
    expect(res.origins.map((o) => o.origin).sort()).toEqual(["ES", "LU"]);
    const es = res.origins.find((o) => o.origin === "ES")!;
    expect(es.contractedCents).toBe(344);
    expect(es.tier1Cents).toBe(900);
    const ad = res.origins.find((o) => o.origin === "LU")!;
    expect(ad.contractedCents).toBe(400);
    expect(ad.tier1Cents).toBeNull(); // LU isn't on the tier1 card at all
  });

  it("an uncontracted origin with real shipments still surfaces (delta null)", () => {
    const results = [r({ trackingNumber: "U", originIso2: "PT", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 555 })];
    const res = computeRateLookupByDestination(results, [], destCard, destTier1, "FR", "DROP_OFF_POINT", 1);
    const pt = res.origins.find((o) => o.origin === "PT")!;
    expect(pt.contractedCents).toBeNull();
    expect(pt.sampleCount).toBe(1);
    expect(pt.modeCents).toBe(555);
    expect(pt.deltaCents).toBeNull();
  });

  it("excludes shipments at a different kg, destination, or method", () => {
    const results = [
      r({ trackingNumber: "WRONG_KG", originIso2: "ES", destinationIso2: "FR", billedWeightKg: 3, billedNetCents: 999 }),
      r({ trackingNumber: "WRONG_DEST", originIso2: "ES", destinationIso2: "DE", billedWeightKg: 1, billedNetCents: 999 }),
      r({ trackingNumber: "WRONG_METHOD", originIso2: "ES", destinationIso2: "FR", method: "HOME_PICK_UP", billedWeightKg: 1, billedNetCents: 999 }),
      r({ trackingNumber: "RIGHT", originIso2: "ES", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 344 }),
    ];
    const res = computeRateLookupByDestination(results, [], destCard, destTier1, "FR", "DROP_OFF_POINT", 1);
    const es = res.origins.find((o) => o.origin === "ES")!;
    expect(es.sampleCount).toBe(1); // only RIGHT
  });

  it("sorts by sample count descending, then alphabetically for untraveled origins", () => {
    const results = [
      r({ trackingNumber: "A1", originIso2: "LU", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 400 }),
      r({ trackingNumber: "E1", originIso2: "ES", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 344 }),
      r({ trackingNumber: "E2", originIso2: "ES", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 344 }),
    ];
    const res = computeRateLookupByDestination(results, [], destCard, destTier1, "FR", "DROP_OFF_POINT", 1);
    expect(res.origins.map((o) => o.origin)).toEqual(["ES", "LU"]); // ES has 2 samples, LU has 1
  });

  it("breakdown joins charges back by tracking, same as computeRateLookup", () => {
    const results = [r({ trackingNumber: "X", originIso2: "ES", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 344 })];
    const charges = [
      c({ trackingNumber: "X", chargeClass: "FRT", amountNetCents: 344 }),
      c({ trackingNumber: "X", chargeClass: "FSC", amountNetCents: 12 }),
    ];
    const res = computeRateLookupByDestination(results, charges, destCard, destTier1, "FR", "DROP_OFF_POINT", 1);
    const es = res.origins.find((o) => o.origin === "ES")!;
    expect(es.breakdown).toEqual({ ratesCents: 344, fuelCents: 12, aduanasCents: 0, labelCents: 0, surchargesCents: 0, otherCents: 0, totalCents: 356 });
    expect(es.avgFullCostCents).toBe(356);
  });
});

describe("rateLookupByDestinationCsv", () => {
  it("one row per origin, euro strings, blank cells for nulls", () => {
    const res = computeRateLookupByDestination([], [], buildRateCard([]), buildRateCard([]), "FR", "DROP_OFF_POINT", 1);
    // no origins at all -> header only
    expect(rateLookupByDestinationCsv(res)).toBe(
      "origin,contracted_eur,tier1_eur,actual_mode_eur,sample_count,consistency_pct,min_eur,max_eur,delta_eur,full_cost_avg_eur,rates_eur,aduanas_eur,fuel_eur,label_eur,surcharges_eur,other_eur\n",
    );
  });

  it("formats a real row", () => {
    const destCard = buildRateCard([{ origin: "ES", destination: "FR", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 344 }]);
    const results = [r({ trackingNumber: "X", originIso2: "ES", destinationIso2: "FR", billedWeightKg: 1, billedNetCents: 400 })];
    const charges = [c({ trackingNumber: "X", chargeClass: "FRT", amountNetCents: 400 })];
    const res = computeRateLookupByDestination(results, charges, destCard, buildRateCard([]), "FR", "DROP_OFF_POINT", 1);
    const csv = rateLookupByDestinationCsv(res);
    const rows = csv.trim().split("\n");
    expect(rows[1]).toBe("ES,3.44,,4.00,1,100,4.00,4.00,0.56,4.00,4.00,0.00,0.00,0.00,0.00,0.00");
  });
});
