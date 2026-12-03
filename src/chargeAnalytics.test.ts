import { describe, it, expect } from "vitest";
import { computeChargeAnalytics, splitCharges, chargeCategory } from "./chargeAnalytics.js";
import { summarize } from "./reconcile.js";
import type { AuditResult, InvoiceCharge } from "./types.js";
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

function charge(over: Partial<InvoiceCharge>): InvoiceCharge {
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

function invoice(id: string, invoiceDate: string | null, results: AuditResult[], charges: InvoiceCharge[]): StoredInvoice {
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

// Route ES->FR: 5 trackings, aduanas (TAX) present on 3 of them, fuel on all 5.
const invA = invoice(
  "A",
  "2026-01-05",
  [result({ trackingNumber: "A1" }), result({ trackingNumber: "A2" })],
  [
    charge({ trackingNumber: "A1", chargeClass: "FRT", amountNetCents: 1000 }),
    charge({ trackingNumber: "A1", chargeClass: "FSC", amountNetCents: 100 }),
    charge({ trackingNumber: "A1", chargeClass: "TAX", amountNetCents: 50 }),
    charge({ trackingNumber: "A2", chargeClass: "FRT", amountNetCents: 1200 }),
    charge({ trackingNumber: "A2", chargeClass: "FSC", amountNetCents: 120 }),
  ],
);
const invB = invoice(
  "B",
  "2026-01-20",
  [result({ trackingNumber: "B1" }), result({ trackingNumber: "B2" }), result({ trackingNumber: "B3" })],
  [
    charge({ trackingNumber: "B1", chargeClass: "FRT", amountNetCents: 900 }),
    charge({ trackingNumber: "B1", chargeClass: "FSC", amountNetCents: 90 }),
    charge({ trackingNumber: "B1", chargeClass: "TAX", amountNetCents: 40 }),
    charge({ trackingNumber: "B2", chargeClass: "FRT", amountNetCents: 950 }),
    charge({ trackingNumber: "B2", chargeClass: "FSC", amountNetCents: 95 }),
    charge({ trackingNumber: "B2", chargeClass: "TAX", amountNetCents: 45 }),
    charge({ trackingNumber: "B3", chargeClass: "FRT", amountNetCents: 800 }),
    charge({ trackingNumber: "B3", chargeClass: "FSC", amountNetCents: 80 }),
  ],
);
// Unrelated route BE->NL, single tracking, below the inconsistency-detection threshold.
const invC = invoice(
  "C",
  "2025-12-10",
  [result({ trackingNumber: "C1", originIso2: "BE", destinationIso2: "NL" })],
  [
    charge({ trackingNumber: "C1", chargeClass: "FRT", amountNetCents: 2000 }),
    charge({ trackingNumber: "C1", chargeClass: "ACC", amountNetCents: 10 }),
  ],
);

describe("chargeCategory", () => {
  const cc = (chargeClass: string, description: string | null = null) => chargeCategory({ chargeClass: chargeClass as never, description });

  it("maps FRT/FSC/TAX/CUS to their category by chargeClass alone", () => {
    expect(cc("FRT")).toBe("rates");
    expect(cc("FSC")).toBe("fuel");
    expect(cc("TAX")).toBe("aduanas");
    expect(cc("CUS")).toBe("aduanas");
  });

  it("the synthetic ACC/BRK/EXM/OTHER classes fall back to other with no description", () => {
    expect(cc("ACC")).toBe("other");
    expect(cc("BRK")).toBe("other");
    expect(cc("EXM")).toBe("other");
    expect(cc("OTHER")).toBe("other");
  });

  it("'Etiqueta Impresa' is its own category regardless of chargeClass", () => {
    expect(cc("ACC", "Etiqueta Impresa")).toBe("label");
    expect(cc("OTHER", "etiqueta impresa")).toBe("label"); // case-insensitive
  });

  it("customs-adjacent descriptions (disbursement, inspection) fold into aduanas even off TAX/CUS", () => {
    expect(cc("BRK", "Cargo desembolso anticip.")).toBe("aduanas");
    expect(cc("BRK", "Un Tercero Cargo desembolso anticip.")).toBe("aduanas");
    expect(cc("OTHER", "Inspección aduanas")).toBe("aduanas");
  });

  it("accessorial surcharge descriptions (remote area, oversize, handling, residential, DDP) map to surcharges", () => {
    expect(cc("OTHER", "Rec. área no metropolitana- Destino")).toBe("surcharges");
    expect(cc("OTHER", "Rec. recogida no metropol.- Origen")).toBe("surcharges");
    expect(cc("OTHER", "Cargo paquete tamaño especial")).toBe("surcharges");
    expect(cc("OTHER", "Supera el tamaño máximo")).toBe("surcharges");
    expect(cc("BRK", "Manipulacion Esp.")).toBe("surcharges");
    expect(cc("OTHER", "Recargo alta demanda: paq. grande")).toBe("surcharges");
    expect(cc("OTHER", "Particulares")).toBe("surcharges");
    expect(cc("OTHER", "Cargo Por Entrega Libre de")).toBe("surcharges");
  });

  it("an unmatched description on a synthetic class is the genuine 'other' residual", () => {
    expect(cc("OTHER", "Almacenaje")).toBe("other");
    expect(cc("OTHER", "Total Ajustes EUR")).toBe("other");
    expect(cc("ACC", null)).toBe("other");
  });
});

describe("splitCharges", () => {
  it("buckets amounts by category and totals them", () => {
    const s = splitCharges([
      charge({ chargeClass: "FRT", amountNetCents: 1000 }),
      charge({ chargeClass: "FSC", amountNetCents: 100 }),
      charge({ chargeClass: "CUS", amountNetCents: 50 }),
      charge({ chargeClass: "ACC", amountNetCents: 20 }),
      charge({ chargeClass: "ACC", description: "Etiqueta Impresa", amountNetCents: 30 }),
    ]);
    expect(s).toEqual({ ratesCents: 1000, fuelCents: 100, aduanasCents: 50, labelCents: 30, surchargesCents: 0, otherCents: 20, totalCents: 1200 });
  });
});

describe("computeChargeAnalytics", () => {
  it("byInvoice sums each invoice's own charges, sorted by date", () => {
    const a = computeChargeAnalytics([invB, invA, invC]); // deliberately out of order
    expect(a.byInvoice.map((i) => i.id)).toEqual(["C", "A", "B"]);
    const invAsplit = a.byInvoice.find((i) => i.id === "A")!;
    expect(invAsplit.ratesCents).toBe(2200); // 1000 + 1200
    expect(invAsplit.fuelCents).toBe(220); // 100 + 120
    expect(invAsplit.aduanasCents).toBe(50);
    expect(invAsplit.trackingCount).toBe(2);
  });

  it("byMonth buckets invoices by month, chronological", () => {
    const a = computeChargeAnalytics([invA, invB, invC]);
    expect(a.byMonth.map((p) => p.key)).toEqual(["2025-12", "2026-01"]);
    const jan = a.byMonth.find((p) => p.key === "2026-01")!;
    expect(jan.label).toBe("January 2026");
    expect(jan.invoiceCount).toBe(2);
    expect(jan.ratesCents).toBe(2200 + 900 + 950 + 800);
    expect(jan.fuelCents).toBe(220 + 90 + 95 + 80);
    expect(jan.aduanasCents).toBe(50 + 40 + 45);
  });

  it("overall cross-foots with the sum of byInvoice", () => {
    const a = computeChargeAnalytics([invA, invB, invC]);
    const sum = a.byInvoice.reduce((acc, i) => acc + i.totalCents, 0);
    expect(a.overall.totalCents).toBe(sum);
    expect(a.overall.ratesCents).toBe(2200 + 900 + 950 + 800 + 2000);
  });

  it("byRoute aggregates across invoices and joins via the tracking's audit result", () => {
    const a = computeChargeAnalytics([invA, invB, invC]);
    const esfr = a.byRoute.find((r) => r.key === "ES->FR")!;
    expect(esfr.trackingCount).toBe(5);
    expect(esfr.ratesCents).toBe(2200 + 900 + 950 + 800);
    expect(esfr.presence.fuel).toEqual({ count: 5, pct: 100 });
    expect(esfr.presence.aduanas).toEqual({ count: 3, pct: 60 });

    const benl = a.byRoute.find((r) => r.key === "BE->NL")!;
    expect(benl.trackingCount).toBe(1);
  });

  it("flags ES->FR aduanas as inconsistent (3 of 5 shipments charged it) but not fuel (5 of 5)", () => {
    const a = computeChargeAnalytics([invA, invB, invC]);
    const esfr = a.inconsistentRoutes.filter((r) => r.route === "ES->FR");
    expect(esfr).toEqual([
      { route: "ES->FR", category: "aduanas", trackingCount: 5, withCharge: 3, withoutCharge: 2, withPct: 60 },
    ]);
  });

  it("does not flag BE->NL — below the minimum-tracking threshold for inconsistency detection", () => {
    const a = computeChargeAnalytics([invA, invB, invC]);
    expect(a.inconsistentRoutes.some((r) => r.route === "BE->NL")).toBe(false);
  });

  it("counts the same tracking number in two different invoices as two separate occurrences, never merged", () => {
    // Matches the rest of the app's convention (see server.test.ts: a re-billed
    // tracking across two invoices counts twice, not once) — a route join keyed
    // on bare trackingNumber would incorrectly collapse these into one.
    const rebill1 = invoice(
      "X",
      "2026-02-01",
      [result({ trackingNumber: "SAME1", originIso2: "IT", destinationIso2: "IT" })],
      [charge({ trackingNumber: "SAME1", chargeClass: "FRT", amountNetCents: 500 })],
    );
    const rebill2 = invoice(
      "Y",
      "2026-02-10",
      [result({ trackingNumber: "SAME1", originIso2: "IT", destinationIso2: "IT" })],
      [
        charge({ trackingNumber: "SAME1", chargeClass: "FRT", amountNetCents: 600 }),
        charge({ trackingNumber: "SAME1", chargeClass: "FSC", amountNetCents: 60 }),
      ],
    );
    const a = computeChargeAnalytics([rebill1, rebill2]);
    const itit = a.byRoute.find((r) => r.key === "IT->IT")!;
    expect(itit.trackingCount).toBe(2); // not deduped to 1
    expect(itit.ratesCents).toBe(1100); // 500 + 600, not merged into one split
    expect(itit.presence.fuel).toEqual({ count: 1, pct: 50 }); // only rebill2 had fuel
  });

  it("handles zero invoices without throwing", () => {
    const a = computeChargeAnalytics([]);
    expect(a.overall.totalCents).toBe(0);
    expect(a.byInvoice).toEqual([]);
    expect(a.byMonth).toEqual([]);
    expect(a.byRoute).toEqual([]);
    expect(a.inconsistentRoutes).toEqual([]);
  });
});
