// Rate lookup for one route: contracted rate card price per kg tier vs the
// rate UPS is ACTUALLY, consistently billing on real shipments. The "actual"
// side is the MODE (most frequent exact billed amount) per tier — the
// question isn't "what's the average" (noisy, drowns out a real pattern) but
// "is there a single de-facto rate being applied, and does it match contract".

import type { AuditResult, InvoiceCharge } from "./types.js";
import type { RateCard } from "./rates.js";
import { splitCharges, type ChargeSplit } from "./chargeAnalytics.js";
import { csvLine } from "./report.js";
import { centsToEuroString } from "./normalize.js";

export interface RateTierRow {
  kg: number;
  contractedCents: number | null; // null => this tier isn't on the rate card at all
  tier1Cents: number | null; // UPS's standard published TIER1 price for this tier -- a benchmark, not what we pay
  sampleCount: number; // shipments observed at this tier, on this route+method
  modeCents: number | null; // most frequent exact billed amount (null if sampleCount === 0)
  modeCount: number; // how many of sampleCount billed exactly modeCents
  modePct: number; // modeCount / sampleCount * 100, rounded (0 if no sample)
  minCents: number | null;
  maxCents: number | null;
  medianCents: number | null;
  deltaCents: number | null; // modeCents - contractedCents (null if either side is unknown)
  breakdown: ChargeSplit; // composition (rates/fuel/aduanas/label/other) of every charge line on shipments in this bucket
  avgFullCostCents: number | null; // breakdown.totalCents / sampleCount -- the FULL average cost per shipment (every charge line, not just the transport line modeCents compares)
}

export interface RateLookupResult {
  origin: string;
  destination: string;
  method: string;
  tiers: RateTierRow[];
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

function mode(values: number[]): { value: number | null; count: number } {
  if (values.length === 0) return { value: null, count: 0 };
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: number | null = null;
  let bestCount = 0;
  for (const [v, c] of counts) {
    // Tie-break on the smaller amount, so the reported "de-facto rate" is
    // deterministic across runs rather than depending on Map iteration order.
    if (c > bestCount || (c === bestCount && (best === null || v < best))) {
      best = v;
      bestCount = c;
    }
  }
  return { value: best, count: bestCount };
}

/** Average FULL cost per shipment (every charge line, not just transport) for a bucket. */
function avgFullCost(breakdown: ChargeSplit, sampleCount: number): number | null {
  return sampleCount > 0 ? Math.round(breakdown.totalCents / sampleCount) : null;
}

/**
 * Contracted (kg 1..maxKg) vs actual billed amounts observed on real
 * shipments, for one route+method. A shipment buckets into the integer kg it
 * rounds up to (0.6kg -> "kg 1", 1.4kg -> "kg 2", matching the bands printed
 * on any carrier rate card); the contracted price for that same integer kg
 * comes from RateCard's own ceiling-tier match (rateForCents), so a bin and
 * its contracted price always refer to the same real pricing tier even
 * across a gap in the ladder. tier1Card is the SAME kind of ceiling lookup
 * against UPS's standard published TIER1 card -- a benchmark of what we'd pay
 * without our negotiated INTERNAL rate, not a price we're actually billed.
 *
 * `charges` (every charge line, any class, for the same invoices `results`
 * came from) is joined back to a bucket via trackingNumber, so `breakdown`
 * shows the full rates/fuel/aduanas/other composition of shipments in that
 * bucket -- not just the FRT-only amount the mode/contract columns compare.
 */
export function computeRateLookup(
  results: AuditResult[],
  charges: InvoiceCharge[],
  rateCard: RateCard,
  tier1Card: RateCard,
  origin: string,
  destination: string,
  method: string,
  maxKg: number,
): RateLookupResult {
  const o = origin.toUpperCase();
  const d = destination.toUpperCase();

  const billedByBin = new Map<number, number[]>();
  const binByTracking = new Map<string, number>();
  for (const r of results) {
    if (r.originIso2 !== o || r.destinationIso2 !== d || r.method !== method) continue;
    if (r.billedWeightKg == null) continue;
    const bin = Math.ceil(r.billedWeightKg);
    if (bin < 1 || bin > maxKg) continue;
    const arr = billedByBin.get(bin);
    if (arr) arr.push(r.billedNetCents);
    else billedByBin.set(bin, [r.billedNetCents]);
    binByTracking.set(r.trackingNumber, bin);
  }

  const chargesByBin = new Map<number, InvoiceCharge[]>();
  for (const c of charges) {
    const bin = binByTracking.get(c.trackingNumber);
    if (bin === undefined) continue;
    const arr = chargesByBin.get(bin);
    if (arr) arr.push(c);
    else chargesByBin.set(bin, [c]);
  }

  const tiers: RateTierRow[] = [];
  for (let kg = 1; kg <= maxKg; kg++) {
    const contractedCents = rateCard.rateForCents(o, d, method, kg);
    const billed = billedByBin.get(kg) ?? [];
    const sorted = [...billed].sort((a, b) => a - b);
    const { value: modeCents, count: modeCount } = mode(billed);
    const breakdown = splitCharges(chargesByBin.get(kg) ?? []);
    tiers.push({
      kg,
      contractedCents,
      tier1Cents: tier1Card.rateForCents(o, d, method, kg),
      sampleCount: billed.length,
      modeCents,
      modeCount,
      modePct: billed.length > 0 ? Math.round((modeCount / billed.length) * 100) : 0,
      minCents: sorted.length > 0 ? sorted[0]! : null,
      maxCents: sorted.length > 0 ? sorted[sorted.length - 1]! : null,
      medianCents: median(sorted),
      deltaCents: modeCents !== null && contractedCents !== null ? modeCents - contractedCents : null,
      breakdown,
      avgFullCostCents: avgFullCost(breakdown, billed.length),
    });
  }

  return { origin: o, destination: d, method, tiers };
}

export interface OriginRateRow {
  origin: string;
  contractedCents: number | null;
  tier1Cents: number | null;
  sampleCount: number;
  modeCents: number | null;
  modeCount: number;
  modePct: number;
  minCents: number | null;
  maxCents: number | null;
  medianCents: number | null;
  deltaCents: number | null;
  breakdown: ChargeSplit;
  avgFullCostCents: number | null;
}

export interface RateLookupByDestinationResult {
  destination: string;
  method: string;
  kg: number;
  origins: OriginRateRow[];
}

/**
 * Every origin shipping into one destination, at a single kg tier (default 1)
 * -- "what do we pay coming INTO this country, from everywhere", the same
 * contracted/tier1/mode/breakdown shape as computeRateLookup but with rows
 * keyed by ORIGIN instead of kg. Origins come from the union of both rate
 * cards' own lanes and any real shipment traffic at this kg, so an
 * uncontracted origin with real shipments still surfaces (delta null) --
 * same rule computeRateLookup uses for an uncontracted kg tier.
 */
export function computeRateLookupByDestination(
  results: AuditResult[],
  charges: InvoiceCharge[],
  rateCard: RateCard,
  tier1Card: RateCard,
  destination: string,
  method: string,
  kg: number,
): RateLookupByDestinationResult {
  const d = destination.toUpperCase();

  const origins = new Set<string>([...rateCard.originsFor(d, method), ...tier1Card.originsFor(d, method)]);
  const billedByOrigin = new Map<string, number[]>();
  const originByTracking = new Map<string, string>();
  for (const r of results) {
    if (r.destinationIso2 !== d || r.method !== method) continue;
    if (r.billedWeightKg == null || r.originIso2 == null) continue;
    if (Math.ceil(r.billedWeightKg) !== kg) continue;
    origins.add(r.originIso2);
    const arr = billedByOrigin.get(r.originIso2);
    if (arr) arr.push(r.billedNetCents);
    else billedByOrigin.set(r.originIso2, [r.billedNetCents]);
    originByTracking.set(r.trackingNumber, r.originIso2);
  }

  const chargesByOrigin = new Map<string, InvoiceCharge[]>();
  for (const c of charges) {
    const origin = originByTracking.get(c.trackingNumber);
    if (origin === undefined) continue;
    const arr = chargesByOrigin.get(origin);
    if (arr) arr.push(c);
    else chargesByOrigin.set(origin, [c]);
  }

  const rows: OriginRateRow[] = [...origins].map((origin) => {
    const contractedCents = rateCard.rateForCents(origin, d, method, kg);
    const billed = billedByOrigin.get(origin) ?? [];
    const sorted = [...billed].sort((a, b) => a - b);
    const { value: modeCents, count: modeCount } = mode(billed);
    const breakdown = splitCharges(chargesByOrigin.get(origin) ?? []);
    return {
      origin,
      contractedCents,
      tier1Cents: tier1Card.rateForCents(origin, d, method, kg),
      sampleCount: billed.length,
      modeCents,
      modeCount,
      modePct: billed.length > 0 ? Math.round((modeCount / billed.length) * 100) : 0,
      minCents: sorted.length > 0 ? sorted[0]! : null,
      maxCents: sorted.length > 0 ? sorted[sorted.length - 1]! : null,
      medianCents: median(sorted),
      deltaCents: modeCents !== null && contractedCents !== null ? modeCents - contractedCents : null,
      breakdown,
      avgFullCostCents: avgFullCost(breakdown, billed.length),
    };
  });

  // Most real traffic first (the lanes that matter); untraveled origins alphabetical at the end.
  rows.sort((a, b) => b.sampleCount - a.sampleCount || a.origin.localeCompare(b.origin));

  return { destination: d, method, kg, origins: rows };
}

/** CSV export for computeRateLookupByDestination -- one row per origin. */
export function rateLookupByDestinationCsv(result: RateLookupByDestinationResult): string {
  const eur = (c: number | null) => (c === null ? "" : centsToEuroString(c));
  const lines = [
    csvLine([
      "origin",
      "contracted_eur",
      "tier1_eur",
      "actual_mode_eur",
      "sample_count",
      "consistency_pct",
      "min_eur",
      "max_eur",
      "delta_eur",
      "full_cost_avg_eur",
      "rates_eur",
      "aduanas_eur",
      "fuel_eur",
      "label_eur",
      "surcharges_eur",
      "other_eur",
    ]),
  ];
  for (const o of result.origins) {
    lines.push(
      csvLine([
        o.origin,
        eur(o.contractedCents),
        eur(o.tier1Cents),
        eur(o.modeCents),
        o.sampleCount,
        o.modePct,
        eur(o.minCents),
        eur(o.maxCents),
        eur(o.deltaCents),
        eur(o.avgFullCostCents),
        eur(o.breakdown.ratesCents),
        eur(o.breakdown.aduanasCents),
        eur(o.breakdown.fuelCents),
        eur(o.breakdown.labelCents),
        eur(o.breakdown.surchargesCents),
        eur(o.breakdown.otherCents),
      ]),
    );
  }
  return lines.join("\n") + "\n";
}
