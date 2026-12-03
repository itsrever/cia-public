import { describe, it, expect } from "vitest";
import { classifyCharge, importGenericInvoice, parseDateCell } from "./invoiceImport.js";
import { parseAnyInvoice, looksLikeUpsExport } from "./parseAny.js";
import { parseDelimited } from "./tabular.js";
import { importRateCard } from "./rateCardImport.js";
import { RateCard } from "../rates.js";
import { reconcileInvoice, summarize } from "../reconcile.js";

describe("classifyCharge", () => {
  it("uses known codes, then multilingual keywords", () => {
    expect(classifyCharge("FRT", "whatever")).toBe("FRT");
    expect(classifyCharge(null, "Fuel surcharge")).toBe("FSC");
    expect(classifyCharge(null, "Recargo combustible")).toBe("FSC");
    expect(classifyCharge(null, "Residential surcharge")).toBe("ACC");
    expect(classifyCharge(null, "Import duties")).toBe("CUS");
    expect(classifyCharge(null, "VAT 21%")).toBe("TAX");
    expect(classifyCharge(null, "Express Worldwide")).toBe("FRT");
    expect(classifyCharge(null, "Mystery")).toBe("OTHER");
  });
});

describe("parseDateCell", () => {
  it("handles ISO, EU, serial and compact dates", () => {
    expect(parseDateCell("2026-03-02")).toBe("2026-03-02");
    expect(parseDateCell("02/03/2026")).toBe("2026-03-02");
    expect(parseDateCell("12/31/2026")).toBe("2026-12-31");
    expect(parseDateCell("46083")).toBe("2026-03-02");
    expect(parseDateCell("20260302")).toBe("2026-03-02");
  });
});

const LINES_CSV = [
  "Invoice No;Invoice Date;Waybill;Product;Origin Country;Destination Country;Chargeable Weight;Charge Description;Net Amount;Currency",
  "INV-77;01/10/2026;JD001;Economy;ES;FR;1,4;Freight;6,50;EUR",
  "INV-77;01/10/2026;JD001;Economy;ES;FR;1,4;Fuel surcharge;0,80;EUR",
  "INV-77;01/10/2026;JD002;Economy;ES;DE;0,5;Freight;5,00;EUR",
  "INV-77;01/10/2026;JD002;Economy;ES;DE;0,5;Remote area surcharge;2,00;EUR",
  "INV-77;01/10/2026;JD003;Economy;ES;IT;9;Freight;20,00;EUR",
].join("\n");

describe("importGenericInvoice — line layout", () => {
  it("maps columns, classifies charges and reads invoice metadata", () => {
    const r = importGenericInvoice(parseDelimited(LINES_CSV));
    expect(r.layout).toBe("lines");
    expect(r.invoiceNumber).toBe("INV-77");
    expect(r.invoiceDate).toBe("2026-10-01");
    expect(r.currency).toBe("EUR");
    expect(r.charges).toHaveLength(5);
    expect(r.charges[1]).toMatchObject({ trackingNumber: "JD001", chargeClass: "FSC", amountNetCents: 80, billedWeightKg: 1.4, method: "ECONOMY", destinationIso2: "FR" });
    expect(r.charges[3]!.chargeClass).toBe("ACC");
  });

  it("reconciles end-to-end against a generic rate card", () => {
    const card = new RateCard(importRateCard(parseDelimited("destination,kg,price\nFR,1,5.00\nFR,2,6.00\nDE,1,5.00\n")).rows);
    const inv = importGenericInvoice(parseDelimited(LINES_CSV));
    const results = reconcileInvoice(inv.charges, new Map(), card, 1);
    const by = Object.fromEntries(results.map((r) => [r.trackingNumber, r]));
    expect(by.JD001).toMatchObject({ billedNetCents: 650, expectedCents: 600, deltaCents: 50, classification: "OVERCHARGE" });
    expect(by.JD002).toMatchObject({ classification: "MATCH" });
    expect(by.JD003!.classification).toBe("NO_CONTRACT_RATE");
    expect(summarize(results).totalOverchargeCents).toBe(50);
  });
});

describe("importGenericInvoice — shipment layout", () => {
  it("turns each amount column into a classified charge line, ignoring the total", () => {
    const csv = "Tracking Number,Ship Date,Zone,Weight (lbs),Freight Charge,Fuel Surcharge,Residential Surcharge,Total\n1A,2026-09-30,Zone 2,2.2,10.00,1.50,3.00,14.50\n";
    const r = importGenericInvoice(parseDelimited(csv), { fallbackInvoiceNumber: "fedex-sept" });
    expect(r.layout).toBe("shipments");
    expect(r.invoiceNumber).toBe("fedex-sept");
    expect(r.invoiceDate).toBe("2026-09-30");
    expect(r.charges.map((c) => c.chargeClass)).toEqual(["FRT", "FSC", "ACC"]);
    expect(r.charges[0]!.zone).toBe("2");
    expect(r.charges[0]!.billedWeightKg).toBeCloseTo(0.998, 2);
    // zone-priced card reconciles via the zone fallback
    const card = new RateCard(importRateCard(parseDelimited("Weight,Zone 1,Zone 2\n1,8.00,9.00\n")).rows);
    const [res] = reconcileInvoice(r.charges, new Map(), card, 1);
    expect(res).toMatchObject({ expectedCents: 900, deltaCents: 100, classification: "OVERCHARGE" });
  });

  it("keeps alphanumeric invoice numbers that contain an E", () => {
    const r = importGenericInvoice(parseDelimited("Invoice No,AWB Number,Amount\nDHL-ES-202608,1,5.00\n"));
    expect(r.invoiceNumber).toBe("DHL-ES-202608");
    const sci = importGenericInvoice(parseDelimited("Invoice No,AWB Number,Amount\n1.23456789012E11,1,5.00\n"));
    expect(sci.invoiceNumber).toBe("123456789012");
  });

  it("explains a missing tracking column", () => {
    expect(() => importGenericInvoice(parseDelimited("a,b\n1,2\n"))).toThrow(/tracking/);
  });
});

describe("parseAnyInvoice", () => {
  it("detects the UPS export header", () => {
    expect(looksLikeUpsExport([["Número de seguimiento", "Cantidad neta"]])).toBe(true);
    expect(looksLikeUpsExport([["Waybill", "Amount"]])).toBe(false);
  });

  it("routes a non-UPS CSV through the generic importer", async () => {
    const out = await parseAnyInvoice(Buffer.from(LINES_CSV), "dhl.csv");
    expect(out.parser).toBe("generic");
    expect(out.parsed.charges).toHaveLength(5);
  });
});
