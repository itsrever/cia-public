import { describe, it, expect } from "vitest";
import { parsePdfLines } from "./pdfParse.js";

// Synthetic lines in the layout of a UPS Returns detail page: two shipment blocks.
const REAL_PAGE_2 = [
  "12 Nov 1ZAB12348630973427 WW Express Saver",
  "25,0",
  "AB1234CTBWM",
  "1",
  "PKG",
  "Descripción Valor Moneda Número de DUA Tipo Cambio",
  "LEATHER BAG 214,07 EUR 26ES000000I00000001 1,00000000",
  "Enviado Desde: JANE DOE DALLAS 75201 ESTADOS UNIDOS",
  "Devuelto a: ACME SL MADRID 28001 ESPAÑA",
  "Requerido Por: EXAMPLE RETURNS SL BARCELONA 08001 ESPAÑA",
  "Cargos no Cargos Basico/",
  "Pagador Descripción sujetos a IVA sujetos a IVA Descuento Tier Cargos neto",
  "Destinatario Transporte 782,81 647,02 135,79",
  "Cargo Combustible 257,18 238,55 18,63",
  "Etiqueta Impresa 1,75 1,75",
  "Surge Fee - Comercial 10,00 10,00",
  "Cargo desembolso anticip. 18,45 9,23 9,22",
  "Manipulacion Esp. 65,75 47,34 18,41",
  "Total Cargos EUR 1.051,74 84,20 953,89 182,05",
  "21,00 % IVA 5,81",
  "VAT: Art.144 - Dir 2006/112/EC 165,31",
  "26 Ene 1ZAB12348602125002 WW Express Saver",
  "1,0/5,0",
  "AB12343K7G7",
  "1",
  "PKG",
  "Descripción Valor Moneda Número de DUA Tipo Cambio",
  "SWEATPANS (100% COTTON) 62,00 EUR 26ES000000I00000002 1,00000000",
  "Enviado Desde: JOHN ROE AUSTIN 78701 ESTADOS UNIDOS",
  "Devuelto a: GLOBEX SL VALENCIA 46001 ESPAÑA",
  "Requerido Por: EXAMPLE RETURNS SL BARCELONA 08001 ESPAÑA",
  "Cargos no Cargos Basico/",
  "Pagador Descripción sujetos a IVA sujetos a IVA Descuento Tier Cargos neto",
  "Destinatario Transporte 297,95 271,61 26,34",
  "Cargo Combustible 90,73 87,54 3,19",
  "Etiqueta Impresa 1,90 1,90",
  "Total Cargos EUR 392,58 18,45 372,28 38,75",
  "21,00 % IVA 1,94",
];

describe("parsePdfLines (UPS Returns detail)", () => {
  const r = parsePdfLines(REAL_PAGE_2);
  const frt = r.charges.filter((c) => c.chargeClass === "FRT");

  it("parses both shipment blocks and retains every charge line", () => {
    expect(r.blockCount).toBe(2);
    expect(frt).toHaveLength(2);
    expect(r.charges.length).toBe(6 + 3); // block1 6 lines + block2 3 lines
    expect(r.reconciled).toBe(true);
    expect(r.unreconciledBlocks).toHaveLength(0);
  });

  it("retains non-transport lines with their descriptions", () => {
    const fuel = r.charges.find((c) => c.chargeClass === "FSC");
    expect(fuel?.description).toContain("Combustible");
    expect(fuel?.amountNetCents).toBe(1863); // 18,63
  });

  it("'Etiqueta Impresa X,XX X,XX' (2 equal numbers, no explicit net column) is a fully-waived label fee, not a €X,XX charge", () => {
    // Real lines from this same fixture: "Etiqueta Impresa 1,75 1,75" / "1,90 1,90".
    // UPS's PDF omits the (zero) "Cargos neto" column here rather than print
    // "0,00" -- confirmed from production data, where the same fee sometimes
    // DOES print all 3 columns explicitly (gross, discount, net=0), and in
    // every one of those discount == gross (never a partial discount).
    const labels = r.charges.filter((c) => c.description === "Etiqueta Impresa");
    expect(labels).toHaveLength(2);
    expect(labels[0]).toMatchObject({ grossCents: 175, discountCents: 175, amountNetCents: 0 });
    expect(labels[1]).toMatchObject({ grossCents: 190, discountCents: 190, amountNetCents: 0 });
  });

  it("block 1: transport line carries route, billed weight, neto, merchant, service", () => {
    const c = frt[0]!;
    expect(c.trackingNumber).toBe("1ZAB12348630973427");
    expect(c.originIso2).toBe("US");
    expect(c.destinationIso2).toBe("ES");
    expect(c.billedWeightKg).toBe(25);
    expect(c.amountNetCents).toBe(13579); // Transporte neto 135,79
    expect(c.destinatarioCompany).toBe("ACME SL");
    expect(c.service).toBe("WW Express Saver"); // captured from the block-start line, weight on its own next line
  });

  it("block 2: dual weight uses the billed (second) value", () => {
    const c = frt[1]!;
    expect(c.trackingNumber).toBe("1ZAB12348602125002");
    expect(c.billedWeightKg).toBe(5); // "1,0/5,0" -> billed 5
    expect(c.amountNetCents).toBe(2634); // 26,34
  });
});

describe("inline weight + extended country map", () => {
  const lines = [
    "29 Ene 1ZAB12349101329598 TB Standard 1,0/3,0", // weight inline on tracking line
    "AB12343DMQV",
    "1",
    "PKG",
    "Descripción Valor Moneda Número de DUA Tipo Cambio",
    "SHIRT 10,00 EUR 26ES000000I00XXXX0 1,00000000",
    "Enviado Desde: FOO BAR LONDON EC1A REINO UNIDO",
    "Devuelto a: ACME SL MADRID 28001 ESPAÑA",
    "Cargos no Cargos Basico/",
    "Pagador Descripción sujetos a IVA sujetos a IVA Descuento Tier Cargos neto",
    "Destinatario Transporte 50,00 30,00 20,00",
    "Total Cargos EUR 50,00 0,00 30,00 20,00",
  ];
  const r = parsePdfLines(lines);
  it("captures inline weight and maps REINO UNIDO -> GB", () => {
    expect(r.charges).toHaveLength(1);
    const c = r.charges[0]!;
    expect(c.billedWeightKg).toBe(3); // 1,0/3,0 -> billed 3
    expect(c.originIso2).toBe("GB"); // postcode EC1A is non-numeric; n-gram country match
    expect(c.destinationIso2).toBe("ES");
    expect(c.amountNetCents).toBe(2000);
    expect(r.reconciled).toBe(true);
    expect(c.service).toBe("TB Standard"); // captured from the block-start line, weight inline on the same line
  });
});

describe("service+weight on a separate line (block-start has no trailing service)", () => {
  const lines = [
    "03 Mar 1Z8888888888888888", // no trailing service text on the block-start line
    "Dom. Express Saver 6,0", // service AND weight together, on the next line
    "Cargos neto",
    "Destinatario Transporte 40,00 40,00",
    "Total Cargos EUR 40,00 0,00 40,00",
  ];
  const r = parsePdfLines(lines);
  it("captures both the service and the weight from the combined line", () => {
    expect(r.charges).toHaveLength(1);
    const c = r.charges[0]!;
    expect(c.billedWeightKg).toBe(6);
    expect(c.service).toBe("Dom. Express Saver");
  });
});

describe("parse-reconciliation guard", () => {
  it("flags a charge line whose neto != base - discount", () => {
    const bad = [
      "01 Jan 1Z9999999999999999 WW Express Saver",
      "2,0",
      "Cargos neto",
      "Destinatario Transporte 100,00 40,00 70,00", // 100-40=60, not 70 -> mis-parse
      "Total Cargos EUR 100,00 0,00 40,00 60,00",
    ];
    const r = parsePdfLines(bad);
    expect(r.reconciled).toBe(false);
    expect(r.unreconciledBlocks[0]!.reason).toContain("did not reconcile");
  });

  it("the all-or-nothing-discount reinterpretation stays scoped to 'Etiqueta Impresa' -- FRT with 2 equal numbers is still 'no discount', not zeroed", () => {
    const lines = [
      "01 Jan 1Z0000000000000000 WW Express Saver",
      "2,0",
      "Cargos neto",
      "Destinatario Transporte 40,00 40,00", // no discount at all -- must stay billed at 40,00, NOT reinterpreted as waived
      "Total Cargos EUR 40,00 0,00 40,00",
    ];
    const r = parsePdfLines(lines);
    const frt = r.charges.find((c) => c.chargeClass === "FRT")!;
    expect(frt.amountNetCents).toBe(4000);
    expect(frt.discountCents).toBe(0);
    expect(r.reconciled).toBe(true);
  });
});
