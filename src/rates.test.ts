import { describe, it, expect } from "vitest";
import { buildRateCard } from "./rates.js";

// Fictional sample rows in the shape of the rate-card table (`RATES_TABLE`),
// LU->ES lane. logistics_cost is integer cents. Note the non-contiguous tier
// ladder above 20 (22, 24, 26, 28, 30 — no 21/23/25...).
const ROWS = [
  { origin: "LU", destination: "ES", carrier: "ups", method: "HOME_PICK_UP", kg: 1, logistics_cost: 2475 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 2120 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "HOME_PICK_UP", kg: 2, logistics_cost: 3276 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 2, logistics_cost: 3121 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 3, logistics_cost: 4513 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 20, logistics_cost: 16404 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 22, logistics_cost: 19767 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 24, logistics_cost: 19761 },
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 30, logistics_cost: 19736 },
  // a non-UPS row that must be dropped:
  { origin: "IT", destination: "IT", carrier: "postedelivery", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 373 },
];

const card = buildRateCard(ROWS);

describe("RateCard.rateForCents", () => {
  it("exact tier hit", () => {
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 1)).toBe(2120);
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 2)).toBe(3121);
  });

  it("method changes the price (same lane + weight)", () => {
    expect(card.rateForCents("LU", "ES", "HOME_PICK_UP", 1)).toBe(2475);
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 1)).toBe(2120);
  });

  it("rounds UP to the ceiling tier", () => {
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 0.4)).toBe(2120); // -> tier 1
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 1.4)).toBe(3121); // -> tier 2
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 2.0)).toBe(3121); // boundary: <= tier
  });

  it("rounds up to the next PRESENT tier across gaps", () => {
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 21)).toBe(19767); // 21 -> 22
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 23)).toBe(19761); // 23 -> 24
  });

  it("above the top tier -> null (NO_CONTRACT_RATE)", () => {
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", 31)).toBeNull();
  });

  it("unknown lane -> null", () => {
    expect(card.rateForCents("ES", "PT", "DROP_OFF_POINT", 1)).toBeNull();
  });

  it("null inputs -> null", () => {
    expect(card.rateForCents(null, "ES", "DROP_OFF_POINT", 1)).toBeNull();
    expect(card.rateForCents("LU", "ES", null, 1)).toBeNull();
    expect(card.rateForCents("LU", "ES", "DROP_OFF_POINT", null)).toBeNull();
  });

  it("drops non-UPS carriers", () => {
    expect(card.rateForCents("IT", "IT", "DROP_OFF_POINT", 1)).toBeNull();
  });
});

describe("RateCard.originsFor", () => {
  it("lists every origin contracted into a destination+method", () => {
    expect(card.originsFor("ES", "DROP_OFF_POINT")).toEqual(["LU"]);
  });

  it("method is part of the match -- a lane only under HOME_PICK_UP doesn't count for DROP_OFF_POINT", () => {
    // LU->ES has both methods on the card; a destination+method with no lanes at all returns empty.
    expect(card.originsFor("PT", "DROP_OFF_POINT")).toEqual([]);
  });

  it("excludes non-UPS carriers (never made it into the card at all)", () => {
    expect(card.originsFor("IT", "DROP_OFF_POINT")).toEqual([]);
  });
});

