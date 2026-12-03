import { describe, it, expect } from "vitest";
import { importRateCard, parseWeightBound, normalizePlace } from "./rateCardImport.js";
import { RateCard } from "../rates.js";
import { parseDelimited } from "./tabular.js";

describe("parseWeightBound", () => {
  it("takes the upper bound of a band", () => {
    expect(parseWeightBound("1")).toBe(1);
    expect(parseWeightBound("0-1")).toBe(1);
    expect(parseWeightBound("0,5 - 2 kg")).toBe(2);
    expect(parseWeightBound("<= 5")).toBe(5);
    expect(parseWeightBound("up to 10kg")).toBe(10);
    expect(parseWeightBound("30+")).toBeNull();
    expect(parseWeightBound("")).toBeNull();
  });
});

describe("normalizePlace", () => {
  it("maps country names to ISO-2, zones to labels, blanks to *", () => {
    expect(normalizePlace("Spain")).toBe("ES");
    expect(normalizePlace("fr")).toBe("FR");
    expect(normalizePlace("Zone 3")).toBe("3");
    expect(normalizePlace("")).toBe("*");
    expect(normalizePlace("all")).toBe("*");
  });
});

describe("importRateCard", () => {
  it("long format with decimal prices and a service column", () => {
    const csv = "Origin;Destination;Service;Weight (kg);Price EUR\nES;FR;Standard;1;5,20\nES;FR;Standard;2;6,10\nES;DE;Express;1;9.99\n";
    const r = importRateCard(parseDelimited(csv));
    expect(r.format).toBe("long");
    expect(r.priceUnit).toBe("major");
    expect(r.rows).toContainEqual({ origin: "ES", destination: "FR", method: "STANDARD", kg: 1, logisticsCostCents: 520 });
    expect(r.stats.lanes).toBe(2);
    const card = new RateCard(r.rows);
    expect(card.rateForCents("ES", "FR", "STANDARD", 1.4)).toBe(610);
  });

  it("long format without origin/service -> wildcards", () => {
    const csv = "country,kg,rate\nFrance,1,4.00\nFrance,5,7.50\nGermany,1,5.00\n";
    const r = importRateCard(parseDelimited(csv));
    const card = new RateCard(r.rows);
    expect(card.rateForCents("ES", "FR", null, 3)).toBe(750);
    expect(card.rateForCents(null, "DE", "ANY_SERVICE", 0.5)).toBe(500);
    expect(card.rateForCents("ES", "IT", null, 1)).toBeNull();
  });

  it("logistics_cost header is integer cents (company schema)", () => {
    const csv = "origin,destination,method,kg,logistics_cost\nAT,DE,DROP_OFF_POINT,1,220\n";
    const r = importRateCard(parseDelimited(csv));
    expect(r.priceUnit).toBe("cents");
    expect(r.rows[0]!.logisticsCostCents).toBe(220);
  });

  it("matrix: weight rows x zone columns", () => {
    const csv = "Rate card 2026\n\nWeight,Zone 1,Zone 2,Zone 3\n1,4.10,5.20,7.00\n2,4.60,5.90,8.10\n5,6.00,7.40,10.50\n";
    const r = importRateCard(parseDelimited(csv));
    expect(r.format).toBe("matrix");
    expect(r.stats.destinations).toEqual(["1", "2", "3"]);
    const card = new RateCard(r.rows);
    expect(card.rateForCents(null, "2", null, 1.5)).toBe(590);
  });

  it("transposed: destination rows x weight-band columns", () => {
    const csv = "Destination,0-1 kg,1-2 kg,2-5 kg\nSpain,3.5,4.0,5.5\nPortugal,4.5,5.0,6.5\n";
    const r = importRateCard(parseDelimited(csv));
    expect(r.format).toBe("transposed");
    const card = new RateCard(r.rows);
    expect(card.rateForCents("FR", "PT", "X", 3)).toBe(650);
    expect(card.rateForCents("FR", "ES", null, 0.2)).toBe(350);
  });

  it("explicit mapping override wins", () => {
    const csv = "a,b,c\nES,1,2.00\n";
    const r = importRateCard(parseDelimited(csv), { mapping: { destination: "a", weight: "b", price: "c" } });
    expect(r.rows).toEqual([{ origin: "*", destination: "ES", method: "*", kg: 1, logisticsCostCents: 200 }]);
  });

  it("explains an unrecognisable layout", () => {
    expect(() => importRateCard(parseDelimited("foo,bar\nx,y\n"))).toThrow(/Could not recognise/);
  });
});
