import { describe, it, expect } from "vitest";
import { auditSurcharges, discoverSurcharges, importSurchargeSchedule, parseRuleValue, surchargeKey, mergeAudits, type SurchargeRule } from "./surcharges.js";
import { builtInAnswer } from "./assistant.js";
import { parseDelimited } from "./tabular.js";
import type { InvoiceCharge } from "../types.js";
import type { StoredInvoice } from "../store.js";

const line = (t: string, cls: InvoiceCharge["chargeClass"], description: string, cents: number, kg = 2): InvoiceCharge => ({
  trackingNumber: t, chargeClass: cls, description, amountNetCents: cents, originIso2: "ES", destinationIso2: "FR", billedWeightKg: kg, destinatarioCompany: null,
});

// 4 shipments: freight 1000 each; fuel 15% (one at 20%); residential fixed 2.10 (one at 2.50); VAT pass-through; one mystery fee
const charges: InvoiceCharge[] = [];
for (const [i, fuel, resi] of [[1, 150, 210], [2, 150, 210], [3, 200, 250], [4, 150, null]] as const) {
  const t = `T${i}`;
  charges.push(line(t, "FRT", "Freight", 1000), line(t, "FSC", "Fuel surcharge", fuel));
  if (resi !== null) charges.push(line(t, "ACC", "Residential surcharge", resi));
}
charges.push(line("T1", "TAX", "VAT 21%", 210), line("T2", "OTHER", "Handling fee", 300), line("T3", "OTHER", "Handling fee", 300));

const inv = { id: "INV1", invoiceNumber: "INV1", invoiceDate: "2026-09-30", uploadedAt: "", sourceFormat: "csv", lineCount: charges.length, reconciled: true, results: [], charges, summary: {} } as unknown as StoredInvoice;

describe("surchargeKey", () => {
  it("normalizes case, accents, digits and %", () => {
    expect(surchargeKey("Recargo  Combustible 14,5%")).toBe("recargo combustible");
    expect(surchargeKey("VAT 21%")).toBe("vat");
  });
});

describe("discoverSurcharges", () => {
  it("finds each extra-charge type and infers how it's charged", () => {
    const d = Object.fromEntries(discoverSurcharges(charges).map((x) => [x.key, x]));
    expect(d["fuel surcharge"]!.suggestion).toMatchObject({ basis: "percent_of_freight", value: 15 });
    expect(d["residential surcharge"]!.suggestion).toMatchObject({ basis: "fixed", value: 210 });
    expect(d["vat"]!.suggestion.basis).toBe("pass_through");
    expect(d["handling fee"]).toMatchObject({ lines: 2, shipments: 2, totalCents: 600 });
    expect(d["freight"]).toBeUndefined(); // transport isn't an extra charge
  });
});

describe("auditSurcharges", () => {
  const rules: SurchargeRule[] = [
    { key: "fuel surcharge", label: "Fuel surcharge", basis: "percent_of_freight", value: 10, byMonth: { "2026-09": 15 } },
    { key: "residential surcharge", label: "Residential surcharge", basis: "fixed", value: 210 },
    { key: "vat", label: "VAT", basis: "pass_through", value: 0 },
  ];
  it("audits each line against the agreed rate (monthly override wins)", () => {
    const a = auditSurcharges(inv, rules, 1);
    expect(a.auditedLines).toBe(7); // 4 fuel + 3 residential
    expect(a.overchargeCents).toBe(50 + 40); // fuel 200 vs 150, residential 250 vs 210
    expect(a.byType.find((t) => t.key === "fuel surcharge")).toMatchObject({ overchargeCents: 50, overLines: 1, value: 15 });
    expect(a.passThroughCents).toBe(210);
    expect(a.pending.map((p) => p.key)).toEqual(["handling fee"]);
    expect(a.topIssues[0]).toMatchObject({ tracking: "T3", label: "Fuel surcharge", deltaCents: 50 });
  });
  it("flags a not-allowed fee in full", () => {
    const a = auditSurcharges(inv, [...rules, { key: "handling fee", label: "Handling fee", basis: "not_allowed", value: 0 }], 1);
    expect(a.overchargeCents).toBe(90 + 600);
    expect(a.pending).toHaveLength(0);
  });
  it("merges audits across invoices", () => {
    const m = mergeAudits([auditSurcharges(inv, rules, 1), auditSurcharges(inv, rules, 1)]);
    expect(m.overchargeCents).toBe(180);
    expect(m.pending[0]).toMatchObject({ key: "handling fee", lines: 4 });
  });
});

describe("price-list import", () => {
  it("reads basis from the value's shape", () => {
    expect(parseRuleValue("14.5%")).toEqual({ basis: "percent_of_freight", value: 14.5 });
    expect(parseRuleValue("€2,10")).toEqual({ basis: "fixed", value: 210 });
    expect(parseRuleValue("0.35/kg")).toEqual({ basis: "per_kg", value: 35 });
    expect(parseRuleValue("", "not allowed")).toEqual({ basis: "not_allowed", value: 0 });
    expect(parseRuleValue("", "at cost")).toEqual({ basis: "pass_through", value: 0 });
  });
  it("turns monthly rows into byMonth overrides", () => {
    const csv = "Surcharge,Value,Month\nFuel surcharge,13.5%,2026-08\nFuel surcharge,14.25%,2026-09\nResidential surcharge,1.80,\n";
    const { rules } = importSurchargeSchedule(parseDelimited(csv));
    const fuel = rules.find((r) => r.key === "fuel surcharge")!;
    expect(fuel).toMatchObject({ basis: "percent_of_freight", byMonth: { "2026-08": 13.5, "2026-09": 14.25 } });
    expect(rules.find((r) => r.key === "residential surcharge")).toMatchObject({ basis: "fixed", value: 180 });
  });
});

describe("built-in assistant", () => {
  it("answers carrier comparisons from the scorecard without an API key", () => {
    const a = builtInAnswer(
      { scope: "All carriers", currency: "EUR", metrics: null, carrierRules: [], scorecard: [
        { name: "GLS", grade: "C", score: 70, avgCostPerShipmentCents: 800, overchargeCents: 1000, accuracyPct: 80 },
        { name: "SEUR", grade: "B", score: 85, avgCostPerShipmentCents: 600, overchargeCents: 200, accuracyPct: 90 },
      ] },
      "Which carrier is cheapest?",
    );
    expect(a).toContain("Cheapest per shipment: **SEUR**");
  });
});
