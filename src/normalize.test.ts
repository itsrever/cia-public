import { describe, it, expect } from "vitest";
import {
  parseAmountToCents,
  centsToEuroString,
  excelSerialToISODate,
  parseInvoiceNumber,
  countryToIso2,
  parseWeightKg,
  parseDecimal,
  chargeClass,
  isTransport,
} from "./normalize.js";

describe("parseAmountToCents", () => {
  it("export dot-decimal", () => {
    expect(parseAmountToCents("135.79")).toBe(13579);
    expect(parseAmountToCents("0.0")).toBe(0);
    expect(parseAmountToCents("18.63")).toBe(1863);
  });
  it("Spanish/PDF comma-decimal with dot thousands", () => {
    expect(parseAmountToCents("135,79")).toBe(13579);
    expect(parseAmountToCents("1.062,63")).toBe(106263);
    expect(parseAmountToCents("224,10")).toBe(22410);
  });
  it("credits: leading and trailing minus", () => {
    expect(parseAmountToCents("-5,00")).toBe(-500);
    expect(parseAmountToCents("22.683,54-")).toBe(-2268354);
  });
  it("plain integer euros and numeric input", () => {
    expect(parseAmountToCents("220")).toBe(22000);
    expect(parseAmountToCents(135.79)).toBe(13579);
  });
  it("rejects empty / garbage", () => {
    expect(() => parseAmountToCents("")).toThrow();
    expect(() => parseAmountToCents("abc")).toThrow();
  });
});

describe("centsToEuroString (display edge only)", () => {
  it("formats", () => {
    expect(centsToEuroString(13579)).toBe("135.79");
    expect(centsToEuroString(5)).toBe("0.05");
    expect(centsToEuroString(-2268354)).toBe("-22683.54");
    expect(centsToEuroString(0)).toBe("0.00");
  });
});

describe("excelSerialToISODate", () => {
  it("real invoice date: 46083 -> 2026-03-02", () => {
    expect(excelSerialToISODate(46083)).toBe("2026-03-02");
    expect(excelSerialToISODate("46083.0")).toBe("2026-03-02");
  });
  it("drops fractional time", () => {
    expect(excelSerialToISODate(46083.75)).toBe("2026-03-02");
  });
  it("rejects garbage", () => {
    expect(() => excelSerialToISODate("nope")).toThrow();
  });
});

describe("parseInvoiceNumber", () => {
  it("undoes scientific notation", () => {
    expect(parseInvoiceNumber("1.23456789012E11")).toBe("123456789012");
  });
  it("strips trailing .0 and passes through plain", () => {
    expect(parseInvoiceNumber("123456789012.0")).toBe("123456789012");
    expect(parseInvoiceNumber("123456789012")).toBe("123456789012");
  });
  it("numeric input", () => {
    expect(parseInvoiceNumber(123456789012)).toBe("123456789012");
  });
});

describe("countryToIso2", () => {
  it("passes through ISO-2 (any case)", () => {
    expect(countryToIso2("US")).toBe("US");
    expect(countryToIso2("es")).toBe("ES");
  });
  it("maps Spanish names (accent-insensitive)", () => {
    expect(countryToIso2("ESPAÑA")).toBe("ES");
    expect(countryToIso2("ESTADOS UNIDOS")).toBe("US");
    expect(countryToIso2("Francia")).toBe("FR");
    expect(countryToIso2("ALEMANIA")).toBe("DE");
    expect(countryToIso2("Andorra")).toBe("AD");
  });
  it("null for unknown / empty", () => {
    expect(countryToIso2("Narnia")).toBeNull();
    expect(countryToIso2("")).toBeNull();
    expect(countryToIso2(null)).toBeNull();
  });
});

describe("parseWeightKg", () => {
  it("single value, comma or dot", () => {
    expect(parseWeightKg("25.0")).toEqual({ actualKg: 25, billedKg: 25 });
    expect(parseWeightKg("25,0")).toEqual({ actualKg: 25, billedKg: 25 });
  });
  it("dual actual/billed -> billed is the second", () => {
    expect(parseWeightKg("1,0/5,0")).toEqual({ actualKg: 1, billedKg: 5 });
  });
  it("converts pounds when unit is L", () => {
    const { billedKg } = parseWeightKg("10", "L");
    expect(billedKg).toBeCloseTo(4.5359237, 5);
  });
});

describe("parseDecimal", () => {
  it("comma and dot", () => {
    expect(parseDecimal("1.062,63")).toBeCloseTo(1062.63, 2);
    expect(parseDecimal("135.79")).toBeCloseTo(135.79, 2);
  });
});

describe("chargeClass / isTransport", () => {
  it("maps codes; FRT is the transport line", () => {
    expect(chargeClass("FRT")).toBe("FRT");
    expect(chargeClass("frt")).toBe("FRT");
    expect(chargeClass("FSC")).toBe("FSC");
    expect(chargeClass("CUS")).toBe("CUS"); // customs duty — must not fall into OTHER
    expect(chargeClass("XYZ")).toBe("OTHER");
    expect(isTransport("FRT")).toBe(true);
    expect(isTransport("FSC")).toBe(false);
  });
});
