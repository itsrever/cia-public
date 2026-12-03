// Cross-invoice analytics: trends over time (month/year), per-invoice totals, and
// concentration by merchant/route — aggregated across EVERY stored invoice, not
// just one. Powers the Analytics view. Read-only; never mutates the store.

import { summarize, type InvoiceSummary } from "./reconcile.js";
import { byMerchant, byRoute, totalChargesByTrackingMap, type GroupTotals } from "./report.js";
import { invMonthKey, invYearKey, MONTH_NAMES, type StoredInvoice } from "./store.js";
import type { AuditResult, InvoiceCharge } from "./types.js";

export interface PeriodTotals {
  key: string; // "2026-03" or "2026"
  label: string; // "March 2026" or "2026"
  invoiceCount: number;
  trackingCount: number;
  billedCents: number; // audited transport net (FRT only)
  totalChargesCents: number; // every charge line (transport + fuel + aduanas + label + surcharges + other)
  expectedCents: number;
  overchargeCents: number;
  underchargeCents: number;
  noDiscountCount: number;
}

export interface InvoiceTotals {
  id: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  trackingCount: number;
  billedCents: number; // audited transport net (FRT only)
  totalChargesCents: number; // every charge line (transport + fuel + aduanas + label + surcharges + other)
  expectedCents: number;
  overchargeCents: number;
  underchargeCents: number;
  noDiscountCount: number;
}

export interface Analytics {
  invoiceCount: number;
  overall: InvoiceSummary;
  overallTotalChargesCents: number; // every charge line across every priced tracking (transport-only figure lives on overall.totalBilledCents)
  byMonth: PeriodTotals[]; // chronological ascending
  byYear: PeriodTotals[]; // chronological ascending
  byInvoice: InvoiceTotals[]; // chronological ascending
  byMerchant: GroupTotals[]; // sorted by overcharge desc (report.ts convention)
  byRoute: GroupTotals[];
}

function monthLabel(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  return m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : ym;
}

/** Sum every charge line (not just FRT) over the same "priced trackings only"
 *  set billedCents/expectedCents use -- the true full cost, not just what's
 *  audited against the rate card. */
function totalChargesCentsFor(results: AuditResult[], charges: InvoiceCharge[]): number {
  const byTracking = totalChargesByTrackingMap(charges);
  let sum = 0;
  for (const r of results) {
    if (r.expectedCents !== null) sum += byTracking.get(r.trackingNumber) ?? r.billedNetCents;
  }
  return sum;
}

/** Bucket invoices by a date key, summarizing each bucket's concatenated results. */
function bucketBy(invs: StoredInvoice[], keyFn: (i: StoredInvoice) => string, labelFn: (key: string) => string): PeriodTotals[] {
  const buckets = new Map<string, StoredInvoice[]>();
  for (const inv of invs) {
    const key = keyFn(inv);
    const arr = buckets.get(key);
    if (arr) arr.push(inv);
    else buckets.set(key, [inv]);
  }
  const out: PeriodTotals[] = [];
  for (const [key, bucketInvs] of buckets) {
    const results = bucketInvs.flatMap((i) => i.results);
    const s = summarize(results);
    out.push({
      key,
      label: labelFn(key),
      invoiceCount: bucketInvs.length,
      trackingCount: s.trackingCount,
      billedCents: s.totalBilledCents,
      totalChargesCents: totalChargesCentsFor(results, bucketInvs.flatMap((i) => i.charges)),
      expectedCents: s.totalExpectedCents,
      overchargeCents: s.totalOverchargeCents,
      underchargeCents: s.totalUnderchargeCents,
      noDiscountCount: s.noDiscountCount,
    });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Compute analytics across every real (non-rollup) stored invoice. */
export function computeAnalytics(invs: StoredInvoice[]): Analytics {
  const allResults = invs.flatMap((i) => i.results);
  const allCharges = invs.flatMap((i) => i.charges);
  const overall = summarize(allResults);
  const totalChargesMap = totalChargesByTrackingMap(allCharges);

  const byMonth = bucketBy(invs, invMonthKey, monthLabel);
  const byYear = bucketBy(invs, invYearKey, (y) => y);

  const byInvoice: InvoiceTotals[] = invs
    .map((inv) => {
      const s = summarize(inv.results);
      return {
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: inv.invoiceDate,
        trackingCount: s.trackingCount,
        billedCents: s.totalBilledCents,
        totalChargesCents: totalChargesCentsFor(inv.results, inv.charges),
        expectedCents: s.totalExpectedCents,
        overchargeCents: s.totalOverchargeCents,
        underchargeCents: s.totalUnderchargeCents,
        noDiscountCount: s.noDiscountCount,
      };
    })
    .sort((a, b) => {
      const da = a.invoiceDate ?? "";
      const db = b.invoiceDate ?? "";
      return da < db ? -1 : da > db ? 1 : 0;
    });

  return {
    invoiceCount: invs.length,
    overall,
    overallTotalChargesCents: totalChargesCentsFor(allResults, allCharges),
    byMonth,
    byYear,
    byInvoice,
    byMerchant: byMerchant(allResults, totalChargesMap),
    byRoute: byRoute(allResults, totalChargesMap),
  };
}
