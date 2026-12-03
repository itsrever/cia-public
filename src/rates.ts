// Rate-card lookup. The card (the rate-card table (`RATES_TABLE`), tier=INTERNAL,
// version=4, carrier=ups) is small (few hundred rows) so it lives in an
// in-memory Map. logistics_cost is integer cents.
//
// Match key: (origin ISO2, destination ISO2, method, kg-tier).
// kg tiers are CEILINGS: a shipment of weight w maps to the smallest PRESENT
// tier >= w. Tiers are NOT contiguous (e.g. 36 -> 38), so we sort the real
// ladder and never assume kg+1. Above the top tier (or unknown lane) => null
// => caller classifies NO_CONTRACT_RATE.

import type { RateRow } from "./types.js";

function laneKey(origin: string, destination: string, method: string): string {
  return `${origin.toUpperCase()}|${destination.toUpperCase()}|${method}`;
}

export class RateCard {
  private readonly costByLaneTier = new Map<string, number>();
  private readonly tiersByLane = new Map<string, number[]>();

  constructor(rows: RateRow[]) {
    for (const r of rows) {
      const lane = laneKey(r.origin, r.destination, r.method);
      this.costByLaneTier.set(`${lane}|${r.kg}`, r.logisticsCostCents);
      const tiers = this.tiersByLane.get(lane);
      if (tiers) tiers.push(r.kg);
      else this.tiersByLane.set(lane, [r.kg]);
    }
    for (const tiers of this.tiersByLane.values()) {
      tiers.sort((a, b) => a - b);
      // de-dupe (a repeated row for the same lane+kg keeps the last price)
      for (let i = tiers.length - 1; i > 0; i--) if (tiers[i] === tiers[i - 1]) tiers.splice(i, 1);
    }
  }

  /**
   * Expected transport cost in cents, or null if no contract rate applies.
   *
   * Lanes may use "*" as a wildcard for origin / destination / method (generic
   * carrier rate cards often price by destination+weight only, or by weight
   * only). The most specific lane wins: exact values are tried before
   * wildcards, so a card with no "*" lanes (the UPS/company-DB card) behaves
   * exactly as an exact-match lookup. A null field can only match a "*" lane.
   */
  rateForCents(
    origin: string | null,
    destination: string | null,
    method: string | null,
    billedWeightKg: number | null,
  ): number | null {
    if (billedWeightKg == null) return null;
    const lane = this.resolveLane(origin, destination, method);
    if (!lane) return null;
    const tiers = this.tiersByLane.get(lane)!;
    const tier = tiers.find((t) => billedWeightKg <= t + 1e-9); // ceiling: smallest tier >= weight
    if (tier === undefined) return null; // exceeds the top tier
    return this.costByLaneTier.get(`${lane}|${tier}`) ?? null;
  }

  /** The most specific lane key present for (origin, destination, method), honouring "*" wildcards. */
  private resolveLane(origin: string | null, destination: string | null, method: string | null): string | null {
    const os = origin ? [origin, "*"] : ["*"];
    const ds = destination ? [destination, "*"] : ["*"];
    const ms = method ? [method, "*"] : ["*"];
    // Destination specificity matters most (price is driven by where it goes),
    // then method, then origin.
    for (const d of ds) {
      for (const m of ms) {
        for (const o of os) {
          const lane = laneKey(o, d, m);
          if (this.tiersByLane.has(lane)) return lane;
        }
      }
    }
    return null;
  }

  /** Every lane with its kg ladder and prices -- for previews / the setup UI. */
  lanes(): Array<{ origin: string; destination: string; method: string; tiers: Array<{ kg: number; cents: number }> }> {
    const out: Array<{ origin: string; destination: string; method: string; tiers: Array<{ kg: number; cents: number }> }> = [];
    for (const [lane, tiers] of this.tiersByLane) {
      const [origin, destination, method] = lane.split("|") as [string, string, string];
      out.push({ origin, destination, method, tiers: tiers.map((kg) => ({ kg, cents: this.costByLaneTier.get(`${lane}|${kg}`)! })) });
    }
    return out;
  }

  get rowCount(): number {
    return this.costByLaneTier.size;
  }

  get laneCount(): number {
    return this.tiersByLane.size;
  }

  /** Every origin with a contracted lane into this destination+method (for "all origins into X" lookups). */
  originsFor(destination: string, method: string): string[] {
    const d = destination.toUpperCase();
    const origins = new Set<string>();
    for (const lane of this.tiersByLane.keys()) {
      const [o, dest, m] = lane.split("|");
      if (dest === d && m === method) origins.add(o!);
    }
    return [...origins];
  }
}

/**
 * Build a RateCard from raw rate-card rows. Pass rows already
 * filtered to tier=INTERNAL, version=4. Non-UPS carriers are dropped here.
 * `logistics_cost` is taken as integer cents verbatim.
 */
export function buildRateCard(
  rows: Array<{
    origin: string;
    destination: string;
    carrier: string;
    method: string;
    kg: string | number;
    logistics_cost: string | number;
  }>,
): RateCard {
  const rate: RateRow[] = [];
  for (const r of rows) {
    if (r.carrier.trim().toLowerCase() !== "ups") continue;
    const kg = typeof r.kg === "number" ? r.kg : Number(String(r.kg).trim());
    const cost =
      typeof r.logistics_cost === "number"
        ? r.logistics_cost
        : Number(String(r.logistics_cost).trim());
    if (!Number.isFinite(kg) || !Number.isFinite(cost)) continue;
    rate.push({
      origin: r.origin.trim().toUpperCase(),
      destination: r.destination.trim().toUpperCase(),
      method: r.method.trim(),
      kg,
      logisticsCostCents: Math.round(cost),
    });
  }
  return new RateCard(rate);
}
