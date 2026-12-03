import { describe, it, expect } from "vitest";
import { buildRateCard } from "./rates.js";
import {
  classify,
  isNoDiscount,
  expectedAccount,
  actualAccount,
  isAccountMismatch,
  netTransportCents,
  reconcileTracking,
  reconcileInvoice,
  summarize,
} from "./reconcile.js";
import type { AuditResult, InvoiceCharge, ShipmentMeta } from "./types.js";
import { setAccountRouting } from "./reconcile.js";

// Fictional account codes: the real ones live only in the server's private .env.
setAccountRouting({ main: "AB1234", domestic: "CD5678", domesticDestinations: ["IT", "FR", "DE", "NL"] });

const card = buildRateCard([
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 2120 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 2, logistics_cost: 3121 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "HOME_PICK_UP", kg: 1, logistics_cost: 2475 },
]);

function frt(tracking: string, cents: number, over: Partial<InvoiceCharge> = {}): InvoiceCharge {
  return {
    trackingNumber: tracking,
    chargeClass: "FRT",
    amountNetCents: cents,
    discountCents: 0, // UPS parsers always set it (0 when no incentive applied)
    originIso2: "LU",
    destinationIso2: "ES",
    billedWeightKg: 1,
    destinatarioCompany: "ACME SL",
    ...over,
  };
}
const dropOff: ShipmentMeta = { merchant: "acme", method: "DROP_OFF_POINT" };

describe("classify", () => {
  it("over / match / under at the cent boundary (eps=1)", () => {
    expect(classify(2122, 2120)).toBe("OVERCHARGE"); // delta +2
    expect(classify(2121, 2120)).toBe("MATCH"); // delta +1 == eps
    expect(classify(2119, 2120)).toBe("MATCH"); // delta -1
    expect(classify(2118, 2120)).toBe("UNDERCHARGE"); // delta -2
  });
  it("no expected -> NO_CONTRACT_RATE", () => {
    expect(classify(2120, null)).toBe("NO_CONTRACT_RATE");
  });
});

describe("netTransportCents", () => {
  it("sums signed FRT, ignores non-FRT", () => {
    const charges: InvoiceCharge[] = [
      frt("T1", 2400),
      frt("T1", -200, { chargeClass: "FRT" }), // a credit/void
      { ...frt("T1", 9999), chargeClass: "FSC" }, // fuel, ignored
    ];
    expect(netTransportCents(charges)).toBe(2200);
  });
});

describe("reconcileTracking", () => {
  it("overcharge", () => {
    const r = reconcileTracking("T1", [frt("T1", 2400)], dropOff, card);
    expect(r.expectedCents).toBe(2120);
    expect(r.deltaCents).toBe(280);
    expect(r.classification).toBe("OVERCHARGE");
    expect(r.merchant).toBe("acme");
  });

  it("exact match", () => {
    const r = reconcileTracking("T1", [frt("T1", 2120)], dropOff, card);
    expect(r.classification).toBe("MATCH");
    expect(r.deltaCents).toBe(0);
  });

  it("credit nets out (not a false undercharge)", () => {
    // 2300 charge + (-200) credit = 2100 billed vs 2120 expected -> -20 -> UNDERCHARGE
    const r = reconcileTracking("T1", [frt("T1", 2300), frt("T1", -200)], dropOff, card);
    expect(r.billedNetCents).toBe(2100);
    expect(r.classification).toBe("UNDERCHARGE");
  });

  it("multi-package collapses (no N x false overcharge)", () => {
    // two FRT lines 1060 + 1060 = 2120 vs expected 2120 -> MATCH
    const r = reconcileTracking("T1", [frt("T1", 1060), frt("T1", 1060)], dropOff, card);
    expect(r.billedNetCents).toBe(2120);
    expect(r.classification).toBe("MATCH");
  });

  it("missing method -> MISSING_FIELDS (can't price)", () => {
    const r = reconcileTracking("T1", [frt("T1", 2400)], { merchant: "acme", method: null }, card);
    expect(r.classification).toBe("MISSING_FIELDS");
    expect(r.expectedCents).toBeNull();
  });

  it("no contract rate (weight beyond ladder) -> NO_CONTRACT_RATE, never MATCH", () => {
    const r = reconcileTracking("T1", [frt("T1", 2120, { billedWeightKg: 99 })], dropOff, card);
    expect(r.classification).toBe("NO_CONTRACT_RATE");
    expect(r.deltaCents).toBeNull();
  });

  it("falls back to destinatario company when DB merchant missing", () => {
    const r = reconcileTracking("T1", [frt("T1", 2120)], { merchant: null, method: "DROP_OFF_POINT" }, card);
    expect(r.merchant).toBe("ACME SL");
  });

  it("carries the service level from the charge line through to the audit result", () => {
    const r = reconcileTracking("T1", [frt("T1", 2120, { service: "WW Express Saver" })], dropOff, card);
    expect(r.service).toBe("WW Express Saver");
  });

  it("service is null when the source charge didn't carry one (e.g. xlsx/CSV)", () => {
    const r = reconcileTracking("T1", [frt("T1", 2120)], dropOff, card);
    expect(r.service).toBeNull();
  });
});

function auditResult(over: Partial<AuditResult> = {}): AuditResult {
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

describe("isNoDiscount", () => {
  it("true only when gross is positive and discount is exactly zero", () => {
    expect(isNoDiscount(auditResult({ transportGrossCents: 2500, transportDiscountCents: 0 }))).toBe(true);
    expect(isNoDiscount(auditResult({ transportGrossCents: 2500, transportDiscountCents: 100 }))).toBe(false);
    expect(isNoDiscount(auditResult({ transportGrossCents: 0, transportDiscountCents: 0 }))).toBe(false); // no gross data, not "discount withheld"
    expect(isNoDiscount(auditResult())).toBe(false); // both undefined (e.g. CUSTOMS trackings)
  });
});

describe("expectedAccount / actualAccount / isAccountMismatch", () => {
  it("only IT/FR/DE/NL have a separate domestic account -- everything else (incl. ES domestic) is the main account", () => {
    expect(expectedAccount("IT", "IT")).toBe("CD5678");
    expect(expectedAccount("FR", "FR")).toBe("CD5678");
    expect(expectedAccount("DE", "DE")).toBe("CD5678");
    expect(expectedAccount("NL", "NL")).toBe("CD5678");
    expect(expectedAccount("ES", "ES")).toBe("AB1234"); // ES domestic is the exception -- no separate account
    expect(expectedAccount("FR", "IT")).toBe("AB1234"); // cross-border, even between two domestic-account countries
    expect(expectedAccount("US", "ES")).toBe("AB1234"); // out-of-Europe origin
    expect(expectedAccount(null, "IT")).toBeNull();
  });

  it("actualAccount reads the 6-char shipper code embedded in the tracking number", () => {
    expect(actualAccount("1ZAB12348630973427")).toBe("AB1234");
    expect(actualAccount("1ZCD567888630973427")).toBe("CD5678");
    expect(actualAccount("not-a-ups-tracking")).toBeNull();
  });

  it("isAccountMismatch compares the two, and is false (not a false positive) when either side can't be determined", () => {
    expect(isAccountMismatch(auditResult({ originIso2: "IT", destinationIso2: "IT", trackingNumber: "1ZAB12348630973427" }))).toBe(true);
    expect(isAccountMismatch(auditResult({ originIso2: "IT", destinationIso2: "IT", trackingNumber: "1ZCD567888630973427" }))).toBe(false);
    expect(isAccountMismatch(auditResult({ originIso2: "FR", destinationIso2: "IT", trackingNumber: "1ZAB12348630973427" }))).toBe(false);
    expect(isAccountMismatch(auditResult({ originIso2: null, destinationIso2: "IT", trackingNumber: "1ZAB12348630973427" }))).toBe(false);
    expect(isAccountMismatch(auditResult({ originIso2: "IT", destinationIso2: "IT", trackingNumber: "not-a-ups-tracking" }))).toBe(false);
  });
});

describe("reconcileInvoice + summarize", () => {
  it("groups by tracking and cross-foots", () => {
    const charges: InvoiceCharge[] = [
      frt("OVER", 2400),
      frt("MATCH", 2120),
      frt("UNDER", 1900),
      frt("NORATE", 2120, { billedWeightKg: 99 }),
    ];
    const meta = new Map<string, ShipmentMeta>([
      ["OVER", dropOff],
      ["MATCH", dropOff],
      ["UNDER", dropOff],
      ["NORATE", dropOff],
    ]);
    const results = reconcileInvoice(charges, meta, card);
    const s = summarize(results);

    expect(s.trackingCount).toBe(4);
    expect(s.byClassification.OVERCHARGE).toBe(1);
    expect(s.byClassification.MATCH).toBe(1);
    expect(s.byClassification.UNDERCHARGE).toBe(1);
    expect(s.byClassification.NO_CONTRACT_RATE).toBe(1);
    expect(s.totalOverchargeCents).toBe(280); // only the OVER tracking's +280
    expect(s.totalUnderchargeCents).toBe(220); // UNDER billed 1900 vs expected 2120, as a positive number
    expect(s.noDiscountCount).toBe(4); // frt() defaults discountCents: 0 -> all 4 read as €0 discount on a positive gross
  });

  it("splits totalOverchargeCents by whether the overcharged tracking was also billed with no tier discount", () => {
    const charges: InvoiceCharge[] = [
      frt("OVER_ND", 2400), // default discountCents 0 -> isNoDiscount true, delta +280
      frt("OVER_D", 2400, { discountCents: 50 }), // a real discount was applied -> isNoDiscount false, delta +280
    ];
    const meta = new Map<string, ShipmentMeta>([
      ["OVER_ND", dropOff],
      ["OVER_D", dropOff],
    ]);
    const s = summarize(reconcileInvoice(charges, meta, card));

    expect(s.totalOverchargeCents).toBe(560);
    expect(s.overchargeNoDiscountCents).toBe(280);
    expect(s.overchargeNoDiscountCount).toBe(1);
    expect(s.overchargeOtherCents).toBe(280);
    expect(s.overchargeOtherCount).toBe(1);
  });

  it("splits totalOverchargeCents by whether the overcharged tracking was billed under the wrong UPS account", () => {
    const charges: InvoiceCharge[] = [
      frt("1ZAB12348630973427", 2400), // LU->ES (cross-border) correctly billed under AB1234 -> compliant, delta +280
      frt("1ZCD567888630973427", 2400), // LU->ES (cross-border) billed under CD5678 instead -> mismatch, delta +280
    ];
    const meta = new Map<string, ShipmentMeta>([
      ["1ZAB12348630973427", dropOff],
      ["1ZCD567888630973427", dropOff],
    ]);
    const s = summarize(reconcileInvoice(charges, meta, card));

    expect(s.totalOverchargeCents).toBe(560);
    expect(s.overchargeAccountMismatchCents).toBe(280);
    expect(s.overchargeAccountMismatchCount).toBe(1);
    expect(s.overchargeAccountOtherCents).toBe(280);
    expect(s.overchargeAccountOtherCount).toBe(1);
  });
});
