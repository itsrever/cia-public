// Reconciliation core: audit grain is PER TRACKING, sign-aware.
//
// 1. Group a tracking's FRT (transport) charge lines and sum signed cents
//    (credits/voids net out; multi-package collapses to one billed amount).
// 2. Look up the expected cost from the rate card (method-aware, kg-tier ceiling).
// 3. Classify the delta in integer cents.
//
// Non-FRT lines (fuel, label, surge, brokerage, tax) are captured upstream but
// NOT audited in v1.

import type {
  AuditResult,
  Classification,
  InvoiceCharge,
  ShipmentMeta,
} from "./types.js";
import type { RateCard } from "./rates.js";

/**
 * Tolerance band (cents): |billed - expected| <= EPSILON => MATCH. UPS rarely
 * bills the contract to the exact cent, so a material threshold (e.g. 50 = €0.50)
 * keeps cent-noise out of the over/under split. Configurable via
 * OVERCHARGE_TOLERANCE_CENTS; defaults to 1 (strict) so tests are deterministic.
 */
export const EPSILON_CENTS = Number(process.env.OVERCHARGE_TOLERANCE_CENTS ?? 1);

export function classify(
  billedNetCents: number,
  expectedCents: number | null,
  epsilonCents: number = EPSILON_CENTS,
): Classification {
  if (expectedCents === null) return "NO_CONTRACT_RATE";
  const delta = billedNetCents - expectedCents;
  if (delta > epsilonCents) return "OVERCHARGE";
  if (delta < -epsilonCents) return "UNDERCHARGE";
  return "MATCH";
}

/** Sum signed cents over a tracking's FRT lines (charges +, credits/voids -). */
export function netTransportCents(charges: InvoiceCharge[]): number {
  return charges
    .filter((c) => c.chargeClass === "FRT")
    .reduce((sum, c) => sum + c.amountNetCents, 0);
}

/**
 * Reconcile a single tracking. `charges` are ALL charge lines for that tracking
 * (any class); only FRT lines drive the audit. `meta` supplies method (required
 * to price) and merchant.
 */
export function reconcileTracking(
  trackingNumber: string,
  charges: InvoiceCharge[],
  meta: ShipmentMeta,
  rateCard: RateCard,
  epsilonCents: number = EPSILON_CENTS,
): AuditResult {
  const frt = charges.filter((c) => c.chargeClass === "FRT");

  // Customs/duties returns (e.g. WW Express Saver imports) carry no transport
  // line — only the UPS-billed customs duty (Aranceles). Load that as the billed
  // amount and tag CUSTOMS; we don't price it (not on the rate card) or margin it.
  if (frt.length === 0) {
    // Duty (CUS) and/or import VAT (TAX) with no transport line = a customs shipment.
    const customs = charges.filter((c) => c.chargeClass === "CUS" || c.chargeClass === "TAX");
    if (customs.length > 0) {
      const ref = charges.find((c) => c.chargeClass === "CUS") ?? customs[0]!;
      return {
        trackingNumber,
        merchant: meta.merchant ?? ref.destinatarioCompany ?? null,
        processId: meta.processId ?? null,
        originIso2: ref.originIso2 ?? null,
        destinationIso2: ref.destinationIso2 ?? null,
        method: meta.method,
        billedWeightKg: ref.billedWeightKg ?? null,
        service: ref.service ?? null,
        // What UPS bills for this shipment = the block's printed "Total Cargos"
        // (duty + import VAT), so the total matches the invoice's "Total a Pagar".
        // Fall back to summing the captured charge lines if the total wasn't read.
        billedNetCents: ref.blockTotalCents ?? charges.reduce((s, c) => s + c.amountNetCents, 0),
        expectedCents: null,
        deltaCents: null,
        classification: "CUSTOMS",
      };
    }
  }

  const billedNetCents = frt.reduce((s, c) => s + c.amountNetCents, 0);
  // Discount data only exists when the source carries it (UPS always does; a
  // generic invoice only with a discount/gross column). Without it, leave the
  // fields off so "no tier discount" doesn't fire on every generic shipment.
  const hasDiscountData = frt.some((c) => c.discountCents !== undefined);
  const transportGrossCents = frt.reduce((s, c) => s + (c.grossCents ?? c.amountNetCents), 0);
  const transportDiscountCents = frt.reduce((s, c) => s + (c.discountCents ?? 0), 0);

  // Representative shipment attributes (FRT line if present, else first charge).
  const ref = frt[0] ?? charges[0];
  const originIso2 = ref?.originIso2 ?? null;
  const destinationIso2 = ref?.destinationIso2 ?? null;
  const billedWeightKg = ref?.billedWeightKg ?? null;
  const service = ref?.service ?? null;
  // Method: the company DB (process_info) wins; a generic carrier invoice may
  // carry its own service/method column as the fallback.
  const method = meta.method ?? ref?.method ?? null;
  const merchant = meta.merchant ?? ref?.destinatarioCompany ?? null;
  const zone = ref?.zone ?? null;

  const base = {
    trackingNumber,
    merchant,
    processId: meta.processId ?? null,
    originIso2,
    destinationIso2,
    method,
    billedWeightKg,
    service,
    billedNetCents,
    ...(hasDiscountData ? { transportGrossCents, transportDiscountCents } : {}),
  };

  // Can't price without a weight.
  if (billedWeightKg == null) {
    return { ...base, expectedCents: null, deltaCents: null, classification: "MISSING_FIELDS" };
  }

  // Look up by destination country first, then by carrier zone (zone-priced
  // cards). Wildcard ("*") lanes let a generic card price with fewer fields.
  const expectedCents =
    rateCard.rateForCents(originIso2, destinationIso2, method, billedWeightKg) ??
    (zone ? rateCard.rateForCents(originIso2, zone, method, billedWeightKg) : null);

  // A missing match-key field with no wildcard lane to absorb it => MISSING_FIELDS
  // (not NO_CONTRACT_RATE): the shipment is unpriceable for lack of data, not lack of contract.
  if (expectedCents === null && (!originIso2 || (!destinationIso2 && !zone) || !method)) {
    return { ...base, expectedCents: null, deltaCents: null, classification: "MISSING_FIELDS" };
  }
  const classification = classify(billedNetCents, expectedCents, epsilonCents);
  const deltaCents = expectedCents === null ? null : billedNetCents - expectedCents;

  return { ...base, expectedCents, deltaCents, classification };
}

/**
 * Reconcile a whole invoice: group charges by tracking, reconcile each.
 * `metaByTracking` is the deduped process_info lookup (one row per tracking).
 */
export function reconcileInvoice(
  charges: InvoiceCharge[],
  metaByTracking: Map<string, ShipmentMeta>,
  rateCard: RateCard,
  epsilonCents: number = EPSILON_CENTS,
): AuditResult[] {
  const byTracking = new Map<string, InvoiceCharge[]>();
  for (const c of charges) {
    const arr = byTracking.get(c.trackingNumber);
    if (arr) arr.push(c);
    else byTracking.set(c.trackingNumber, [c]);
  }

  const results: AuditResult[] = [];
  for (const [tracking, lines] of byTracking) {
    const meta = metaByTracking.get(tracking) ?? { merchant: null, method: null };
    results.push(reconcileTracking(tracking, lines, meta, rateCard, epsilonCents));
  }
  return results;
}

// ---------------------------------------------------------------------------
// Aggregation for the dashboard summary (overcharge totals, by classification).
// ---------------------------------------------------------------------------

/** A tracking billed with a €0 tier discount despite a positive gross — i.e. the negotiated discount wasn't applied. */
export const isNoDiscount = (r: AuditResult): boolean =>
  r.transportDiscountCents !== undefined && r.transportDiscountCents === 0 && (r.transportGrossCents ?? 0) > 0;

// Account routing (optional, UPS): which shipper account a shipment SHOULD be
// billed under. Shipments whose origin == destination and whose destination is
// in the domestic list belong to the domestic account; everything else to the
// main account. A shipment billed under a different account usually misses the
// negotiated discount. Configured privately via env so no account numbers live
// in the repo; unset => the check is off (no shipment is flagged).
//   UPS_MAIN_ACCOUNT=XXXXXX  UPS_DOMESTIC_ACCOUNT=YYYYYY  UPS_DOMESTIC_ACCOUNT_DESTINATIONS=IT,FR,DE,NL
export interface AccountRouting {
  main: string;
  domestic: string | null;
  domesticDestinations: Set<string>;
}

function routingFromEnv(): AccountRouting | null {
  const main = process.env.UPS_MAIN_ACCOUNT?.trim().toUpperCase();
  if (!main) return null;
  const domestic = process.env.UPS_DOMESTIC_ACCOUNT?.trim().toUpperCase() || null;
  const dests = (process.env.UPS_DOMESTIC_ACCOUNT_DESTINATIONS ?? "").split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  return { main, domestic, domesticDestinations: new Set(dests) };
}

let routing: AccountRouting | null = routingFromEnv();

/** Override the account routing (tests, or a future settings UI). null turns the check off. */
export function setAccountRouting(r: { main: string; domestic?: string | null; domesticDestinations?: string[] } | null): void {
  routing = r ? { main: r.main.toUpperCase(), domestic: r.domestic?.toUpperCase() ?? null, domesticDestinations: new Set((r.domesticDestinations ?? []).map((x) => x.toUpperCase())) } : null;
}

export function expectedAccount(originIso2: string | null, destinationIso2: string | null): string | null {
  if (!routing || !originIso2 || !destinationIso2) return null;
  if (routing.domestic && originIso2 === destinationIso2 && routing.domesticDestinations.has(destinationIso2)) return routing.domestic;
  return routing.main;
}

// UPS tracking number format: "1Z" + 6-char shipper/account code + 2-char
// service + 7-digit package id — the account actually billed is embedded
// right in the tracking number, no separate "account" field needed.
export function actualAccount(trackingNumber: string): string | null {
  if (!/^1Z/i.test(trackingNumber) || trackingNumber.length < 8) return null;
  return trackingNumber.slice(2, 8).toUpperCase();
}

/** True when a shipment was billed under a different UPS account than the routing table calls for. */
export const isAccountMismatch = (r: AuditResult): boolean => {
  const exp = expectedAccount(r.originIso2, r.destinationIso2);
  const act = actualAccount(r.trackingNumber);
  return exp !== null && act !== null && exp !== act;
};

export interface InvoiceSummary {
  trackingCount: number;
  byClassification: Record<Classification, number>;
  totalBilledCents: number; // billed over priced trackings (OVERCHARGE/MATCH/UNDERCHARGE)
  totalExpectedCents: number;
  totalOverchargeCents: number; // sum of positive deltas on OVERCHARGE
  totalUnderchargeCents: number; // sum of |negative deltas| on UNDERCHARGE (positive number)
  totalCustomsCents: number; // UPS-billed customs duty over CUSTOMS trackings (not audited)
  noDiscountCount: number; // billed with €0 tier discount despite a positive gross
  // Split of totalOverchargeCents by whether the overcharge co-occurs with a missing
  // tier discount (the two are separate signals, but noDiscount is the single biggest
  // explainable cause of overcharge, so it's broken out from "everything else").
  overchargeNoDiscountCents: number;
  overchargeNoDiscountCount: number;
  overchargeOtherCents: number;
  overchargeOtherCount: number;
  accountMismatchCount: number; // billed under a different UPS account than the routing table calls for
  // Same overcharge split, but by account-compliance instead of no-discount --
  // a wrong account is the single biggest explainable cause of a missing
  // tier discount, but the two are tracked (and shown) as distinct signals.
  overchargeAccountMismatchCents: number;
  overchargeAccountMismatchCount: number;
  overchargeAccountOtherCents: number;
  overchargeAccountOtherCount: number;
}

export function summarize(results: AuditResult[]): InvoiceSummary {
  const byClassification: Record<Classification, number> = {
    OVERCHARGE: 0,
    MATCH: 0,
    UNDERCHARGE: 0,
    NO_CONTRACT_RATE: 0,
    CUSTOMS: 0,
    MISSING_FIELDS: 0,
  };
  let totalBilledCents = 0;
  let totalExpectedCents = 0;
  let totalOverchargeCents = 0;
  let totalUnderchargeCents = 0;
  let totalCustomsCents = 0;
  let noDiscountCount = 0;
  let overchargeNoDiscountCents = 0;
  let overchargeNoDiscountCount = 0;
  let overchargeOtherCents = 0;
  let overchargeOtherCount = 0;
  let accountMismatchCount = 0;
  let overchargeAccountMismatchCents = 0;
  let overchargeAccountMismatchCount = 0;
  let overchargeAccountOtherCents = 0;
  let overchargeAccountOtherCount = 0;

  for (const r of results) {
    byClassification[r.classification] += 1;
    if (r.expectedCents !== null) {
      totalBilledCents += r.billedNetCents;
      totalExpectedCents += r.expectedCents;
    }
    if (r.classification === "OVERCHARGE" && r.deltaCents !== null) {
      totalOverchargeCents += r.deltaCents;
      if (isNoDiscount(r)) {
        overchargeNoDiscountCents += r.deltaCents;
        overchargeNoDiscountCount += 1;
      } else {
        overchargeOtherCents += r.deltaCents;
        overchargeOtherCount += 1;
      }
      if (isAccountMismatch(r)) {
        overchargeAccountMismatchCents += r.deltaCents;
        overchargeAccountMismatchCount += 1;
      } else {
        overchargeAccountOtherCents += r.deltaCents;
        overchargeAccountOtherCount += 1;
      }
    }
    if (r.classification === "UNDERCHARGE" && r.deltaCents !== null) {
      totalUnderchargeCents += -r.deltaCents;
    }
    if (r.classification === "CUSTOMS") {
      totalCustomsCents += r.billedNetCents;
    }
    if (isNoDiscount(r)) {
      noDiscountCount += 1;
    }
    if (isAccountMismatch(r)) {
      accountMismatchCount += 1;
    }
  }

  return {
    trackingCount: results.length,
    byClassification,
    totalBilledCents,
    totalExpectedCents,
    totalOverchargeCents,
    totalUnderchargeCents,
    totalCustomsCents,
    noDiscountCount,
    overchargeNoDiscountCents,
    overchargeNoDiscountCount,
    overchargeOtherCents,
    overchargeOtherCount,
    accountMismatchCount,
    overchargeAccountMismatchCents,
    overchargeAccountMismatchCount,
    overchargeAccountOtherCents,
    overchargeAccountOtherCount,
  };
}
