// Drill-down aggregations + CSV export. Powers the dashboard (by merchant, by
// route, per tracking) and the export. Totals must cross-foot: the sum of any
// drill-down's overcharge equals the invoice summary's total overcharge.

import { centsToEuroString } from "./normalize.js";
import { isNoDiscount, isAccountMismatch } from "./reconcile.js";
import type { AuditResult } from "./types.js";

export interface GroupTotals {
  key: string;
  trackingCount: number;
  overchargeCount: number;
  underchargeCount: number;
  noDiscountCount: number; // billed with €0 tier discount despite a positive gross
  accountMismatchCount: number; // billed under a different UPS account than the routing table calls for
  billedCents: number; // priced trackings only -- audited transport net (FRT only)
  totalChargesCents: number; // priced trackings only -- every charge line (transport + fuel + aduanas + label + surcharges + other)
  expectedCents: number;
  overchargeCents: number; // sum of positive deltas on OVERCHARGE
  underchargeCents: number; // sum of |negative deltas| on UNDERCHARGE (positive number)
  services: string[]; // distinct UPS service levels seen in this group, alphabetical (empty if none/CSV-sourced)
}

// `totalChargesByTracking` (tracking -> sum of every charge line for it) is
// optional so existing callers keep working; when omitted, totalChargesCents
// just falls back to the transport-only billedNetCents (same number as
// billedCents) rather than silently under-reporting.
function aggregate(results: AuditResult[], keyFn: (r: AuditResult) => string, totalChargesByTracking?: Map<string, number>): GroupTotals[] {
  const map = new Map<string, GroupTotals>();
  const servicesByKey = new Map<string, Set<string>>();
  for (const r of results) {
    const key = keyFn(r);
    let g = map.get(key);
    if (!g) {
      g = { key, trackingCount: 0, overchargeCount: 0, underchargeCount: 0, noDiscountCount: 0, accountMismatchCount: 0, billedCents: 0, totalChargesCents: 0, expectedCents: 0, overchargeCents: 0, underchargeCents: 0, services: [] };
      map.set(key, g);
      servicesByKey.set(key, new Set());
    }
    g.trackingCount += 1;
    if (r.expectedCents !== null) {
      g.billedCents += r.billedNetCents;
      g.totalChargesCents += totalChargesByTracking?.get(r.trackingNumber) ?? r.billedNetCents;
      g.expectedCents += r.expectedCents;
    }
    if (r.classification === "OVERCHARGE" && r.deltaCents !== null) {
      g.overchargeCount += 1;
      g.overchargeCents += r.deltaCents;
    }
    if (r.classification === "UNDERCHARGE" && r.deltaCents !== null) {
      g.underchargeCount += 1;
      g.underchargeCents += -r.deltaCents;
    }
    if (isNoDiscount(r)) {
      g.noDiscountCount += 1;
    }
    if (isAccountMismatch(r)) {
      g.accountMismatchCount += 1;
    }
    if (r.service) servicesByKey.get(key)!.add(r.service);
  }
  for (const g of map.values()) g.services = [...servicesByKey.get(g.key)!].sort();
  // Highest overcharge first — that's what the user wants to see.
  return [...map.values()].sort((a, b) => b.overchargeCents - a.overchargeCents);
}

export function byMerchant(results: AuditResult[], totalChargesByTracking?: Map<string, number>): GroupTotals[] {
  return aggregate(results, (r) => r.merchant ?? "UNMAPPED_MERCHANT", totalChargesByTracking);
}

/** Canonical "ORIGIN->DEST" route key, with "?" for an unknown end. Shared by
 *  the route drill-down and every route label the API emits. */
export function routeKey(r: Pick<AuditResult, "originIso2" | "destinationIso2">): string {
  return `${r.originIso2 ?? "?"}->${r.destinationIso2 ?? "?"}`;
}

export function byRoute(results: AuditResult[], totalChargesByTracking?: Map<string, number>): GroupTotals[] {
  return aggregate(results, routeKey, totalChargesByTracking);
}

/** Per-tracking sum of EVERY charge line (transport + fuel + aduanas + label +
 *  surcharges + other) -- the true full cost of a shipment, vs. billedCents'
 *  transport-only figure. Shared by anything that needs a "full cost" column. */
export function totalChargesByTrackingMap(charges: { trackingNumber: string; amountNetCents: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of charges) m.set(c.trackingNumber, (m.get(c.trackingNumber) ?? 0) + c.amountNetCents);
  return m;
}

// --- CSV export (edge: cents -> €X.XX) ---------------------------------------

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(cells: (string | number)[]): string {
  return cells.map(csvCell).join(",");
}

export function groupCsv(groups: GroupTotals[]): string {
  const lines = [
    csvLine(["key", "trackings", "overcharged", "undercharged", "no_tier_discount", "billed_eur", "total_ups_charges_eur", "expected_eur", "overcharge_eur", "undercharge_eur"]),
  ];
  for (const g of groups) {
    lines.push(
      csvLine([
        g.key,
        g.trackingCount,
        g.overchargeCount,
        g.underchargeCount,
        g.noDiscountCount,
        centsToEuroString(g.billedCents),
        centsToEuroString(g.totalChargesCents),
        centsToEuroString(g.expectedCents),
        centsToEuroString(g.overchargeCents),
        centsToEuroString(g.underchargeCents),
      ]),
    );
  }
  return lines.join("\n") + "\n";
}

export function trackingCsv(results: AuditResult[]): string {
  const lines = [
    csvLine([
      "tracking",
      "merchant",
      "origin",
      "destination",
      "method",
      "billed_kg",
      "billed_eur",
      "expected_eur",
      "delta_eur",
      "classification",
    ]),
  ];
  for (const r of results) {
    lines.push(
      csvLine([
        r.trackingNumber,
        r.merchant ?? "",
        r.originIso2 ?? "",
        r.destinationIso2 ?? "",
        r.method ?? "",
        r.billedWeightKg ?? "",
        centsToEuroString(r.billedNetCents),
        r.expectedCents === null ? "" : centsToEuroString(r.expectedCents),
        r.deltaCents === null ? "" : centsToEuroString(r.deltaCents),
        r.classification,
      ]),
    );
  }
  return lines.join("\n") + "\n";
}
