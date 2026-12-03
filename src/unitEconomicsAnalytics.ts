// Unit economics, cross-invoice: revenue (what we charged the merchant) vs UPS
// cost (what UPS billed) -> margin, aggregated by UPS-invoice month, by route,
// and by merchant. Distinct from analytics.ts (which is about the UPS AUDIT —
// over/undercharge vs the rate card) and chargeAnalytics.ts (charge-type split);
// this one is about profitability.
//
// Revenue is looked up ONCE per unique tracking (never per invoice-occurrence):
// a re-billed tracking has its UPS cost summed across every invoice it appears
// in (a real re-bill = real extra/adjusted cost), but the merchant was only
// ever charged once, so revenue must not be double-counted. Month is attributed
// via the EARLIEST UPS invoice the tracking appeared in — the month the
// shipment was originally billed, per the "reuse the UPS invoice month" call.

import { routeKey } from "./report.js";
import type { RevenueLookup } from "./revenue.js";
import { invMonthKey, invYearKey, MONTH_NAMES, type StoredInvoice } from "./store.js";

export interface MarginTotals {
  key: string;
  trackingCount: number;
  covered: number; // has a revenue entry
  uncovered: number; // no revenue entry -> cost known, margin unknown
  belowCost: number; // covered AND margin < 0
  revenueCents: number; // sum over covered trackings only
  costCents: number; // sum over covered trackings only (uncovered cost is real but unpriced against revenue)
  marginCents: number; // revenueCents - costCents
}

export interface PeriodMargin extends MarginTotals {
  key: string; // "2026-03" or "2026"
  label: string; // "March 2026" or "2026"
  invoiceCount: number;
}

export interface UnitEconomicsAnalytics {
  overall: MarginTotals;
  byMonth: PeriodMargin[]; // chronological ascending
  byYear: PeriodMargin[]; // chronological ascending
  byRoute: MarginTotals[]; // sorted worst margin first
  byMerchant: MarginTotals[]; // sorted worst margin first
}

function emptyTotals(key: string): MarginTotals {
  return { key, trackingCount: 0, covered: 0, uncovered: 0, belowCost: 0, revenueCents: 0, costCents: 0, marginCents: 0 };
}

function addTracking(t: MarginTotals, revenueCents: number | null, costCents: number): void {
  t.trackingCount += 1;
  if (revenueCents === null) {
    t.uncovered += 1;
    return;
  }
  t.covered += 1;
  t.revenueCents += revenueCents;
  t.costCents += costCents;
  t.marginCents += revenueCents - costCents;
  if (revenueCents - costCents < 0) t.belowCost += 1;
}

function monthLabel(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  return m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : ym;
}

/** One row per unique tracking across every invoice: cost summed (a real re-bill
 *  is real extra cost), route/merchant from the first-seen result, month from
 *  the earliest invoice date this tracking appeared in. */
interface TrackingRollup {
  merchant: string | null;
  route: string;
  monthKey: string;
  yearKey: string;
  earliestDate: string;
  costCents: number;
  invoiceIds: Set<string>;
}

function rollupTrackings(invs: StoredInvoice[]): Map<string, TrackingRollup> {
  const byTracking = new Map<string, TrackingRollup>();
  for (const inv of invs) {
    const month = invMonthKey(inv);
    const year = invYearKey(inv);
    const date = inv.invoiceDate ?? inv.uploadedAt;
    for (const r of inv.results) {
      let t = byTracking.get(r.trackingNumber);
      if (!t) {
        t = {
          merchant: r.merchant,
          route: routeKey(r),
          monthKey: month,
          yearKey: year,
          earliestDate: date,
          costCents: 0,
          invoiceIds: new Set(),
        };
        byTracking.set(r.trackingNumber, t);
      } else if (date < t.earliestDate) {
        t.earliestDate = date;
        t.monthKey = month;
        t.yearKey = year;
      }
      t.costCents += r.billedNetCents;
      t.invoiceIds.add(inv.id);
    }
  }
  return byTracking;
}

/** Cross-invoice unit economics: revenue vs UPS cost -> margin, by month/year/route/merchant. */
export function computeUnitEconomicsAnalytics(invs: StoredInvoice[], revenue: RevenueLookup): UnitEconomicsAnalytics {
  const byTracking = rollupTrackings(invs);

  const overall = emptyTotals("overall");
  const monthMap = new Map<string, PeriodMargin>();
  const yearMap = new Map<string, PeriodMargin>();
  const routeMap = new Map<string, MarginTotals>();
  const merchantMap = new Map<string, MarginTotals>();
  const monthInvoiceIds = new Map<string, Set<string>>();
  const yearInvoiceIds = new Map<string, Set<string>>();

  for (const [trackingNumber, t] of byTracking) {
    const revenueCents = revenue.chargedCents(trackingNumber);

    addTracking(overall, revenueCents, t.costCents);

    let m = monthMap.get(t.monthKey);
    if (!m) {
      m = { ...emptyTotals(t.monthKey), label: monthLabel(t.monthKey), invoiceCount: 0 };
      monthMap.set(t.monthKey, m);
      monthInvoiceIds.set(t.monthKey, new Set());
    }
    addTracking(m, revenueCents, t.costCents);
    for (const id of t.invoiceIds) monthInvoiceIds.get(t.monthKey)!.add(id);

    let y = yearMap.get(t.yearKey);
    if (!y) {
      y = { ...emptyTotals(t.yearKey), label: t.yearKey, invoiceCount: 0 };
      yearMap.set(t.yearKey, y);
      yearInvoiceIds.set(t.yearKey, new Set());
    }
    addTracking(y, revenueCents, t.costCents);
    for (const id of t.invoiceIds) yearInvoiceIds.get(t.yearKey)!.add(id);

    let r = routeMap.get(t.route);
    if (!r) {
      r = emptyTotals(t.route);
      routeMap.set(t.route, r);
    }
    addTracking(r, revenueCents, t.costCents);

    const merchantKey = t.merchant ?? "UNMAPPED_MERCHANT";
    let g = merchantMap.get(merchantKey);
    if (!g) {
      g = emptyTotals(merchantKey);
      merchantMap.set(merchantKey, g);
    }
    addTracking(g, revenueCents, t.costCents);
  }

  for (const [key, m] of monthMap) m.invoiceCount = monthInvoiceIds.get(key)!.size;
  for (const [key, y] of yearMap) y.invoiceCount = yearInvoiceIds.get(key)!.size;

  const byMonth = [...monthMap.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const byYear = [...yearMap.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Worst margin first (biggest loss / lowest profit) -- what you'd want to see first.
  const byRoute = [...routeMap.values()].sort((a, b) => a.marginCents - b.marginCents);
  const byMerchant = [...merchantMap.values()].sort((a, b) => a.marginCents - b.marginCents);

  return { overall, byMonth, byYear, byRoute, byMerchant };
}
