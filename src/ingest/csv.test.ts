import { describe, it, expect } from "vitest";
import { parseCsv, chargesFromRows } from "./csv.js";

const CSV = [
  "Número de seguimiento,País del remitente,País del destinatario,Peso facturado,Unidad de medida de peso facturado,Código de clasificación de cargo,Cantidad neta,Nombre de la empresa del destinatario,Número de factura,Fecha de factura",
  "1ZTRACK1,US,ES,25.0,K,FRT,135.79,ACME SL,1.23456789012E11,46083.0",
  "1ZTRACK1,,,,,FSC,18.63,ACME SL,,",
  '1ZTRACK2,LU,ES,1.0,K,FRT,"25.00","ACME, SL",,',
].join("\n");

describe("parseCsv", () => {
  it("handles quoted fields with embedded commas", () => {
    const rows = parseCsv('a,b\n"x,y",z\n');
    expect(rows[1]).toEqual(["x,y", "z"]);
  });
});

describe("chargesFromRows (UPS billing export)", () => {
  const result = chargesFromRows(parseCsv(CSV));

  it("extracts invoice number (sci-notation) and date (excel serial)", () => {
    expect(result.invoiceNumber).toBe("123456789012");
    expect(result.invoiceDate).toBe("2026-03-02");
  });

  it("parses all charge lines", () => {
    expect(result.charges).toHaveLength(3);
  });

  it("FRT transport line: cents, ISO2, billed weight", () => {
    const frt = result.charges[0]!;
    expect(frt.trackingNumber).toBe("1ZTRACK1");
    expect(frt.chargeClass).toBe("FRT");
    expect(frt.amountNetCents).toBe(13579);
    expect(frt.originIso2).toBe("US");
    expect(frt.destinationIso2).toBe("ES");
    expect(frt.billedWeightKg).toBe(25);
  });

  it("fuel line: classified FSC, empty country/weight -> null", () => {
    const fsc = result.charges[1]!;
    expect(fsc.chargeClass).toBe("FSC");
    expect(fsc.amountNetCents).toBe(1863);
    expect(fsc.originIso2).toBeNull();
    expect(fsc.billedWeightKg).toBeNull();
  });

  it("quoted merchant name with comma survives", () => {
    expect(result.charges[2]!.destinatarioCompany).toBe("ACME, SL");
  });
});
