// Charge-TYPE cost breakdown — a different cut from analytics.ts (which splits
// by billed/expected/over/undercharge). This splits by WHAT was billed: rates
// (transport) vs fuel surcharge vs aduanas (customs duty + import VAT) vs
// everything else — per invoice, per month, and per route. It also flags
// routes where a charge category shows up on some shipments but not others of
// the SAME route (e.g. fuel surcharge present on 60% of ES->FR shipments) —
// that's a billing-consistency signal, distinct from the per-shipment price
// audit in reconcile.ts.

import { routeKey } from "./report.js";
import { invMonthKey, MONTH_NAMES, type StoredInvoice } from "./store.js";
import type { ChargeClass, InvoiceCharge } from "./types.js";

export type ChargeCategory = "rates" | "fuel" | "aduanas" | "label" | "surcharges" | "other";

export const CHARGE_CATEGORIES: ChargeCategory[] = ["rates", "fuel", "aduanas", "label", "surcharges", "other"];

// TAX/CUS are UPS's own customs charge-CLASS codes, but on real invoices the
// biggest customs-adjacent fees don't carry those codes at all -- they come
// through as ACC/BRK/OTHER with a Spanish DESCRIPTION instead ("Cargo
// desembolso anticip." = customs disbursement fee, "Inspección aduanas" =
// customs inspection). Matched here so "aduanas" reflects the real cost
// instead of reading as ~€0 while these hide in "other".
const DESC_ADUANAS = /desembolso anticip|inspecci[oó]n aduanas|\bdut(y|ies)\b|\bcustoms\b|\bbrokerage\b|\bclearance\b|\bdisbursement\b/i;
// "Etiqueta Impresa" (label print fee) is consistently the single largest
// component of what used to be "other" -- large
// and specific enough on its own to deserve a named category rather than
// being folded into a catch-all.
const DESC_LABEL = /^etiqueta impresa$/i;
// Accessorial surcharges -- extra fees for a specific delivery circumstance
// (remote/non-metropolitan area, oversize/special-size package, residential
// delivery, extra handling, delivery-duty-paid) rather than genuine
// miscellaneous noise. Collectively the next-largest chunk of "other" after
// label/aduanas.
const DESC_SURCHARGE = /no metropol|tama.o (m.ximo|especial)|manipulaci.n|recargo alta demanda|^particulares$|entrega libre de|surcharge|residential|remote area|extended area|delivery area|oversize|additional handling|peak|large package|address correction|signature|saturday/i;
// Label / documentation fees in English (generic carriers).
const DESC_LABEL_EN = /\b(label|print(ed)? label|return label)\b/i;

/** Categorize a charge line. Depends on chargeClass first, then (for the
 * synthetic ACC/BRK/OTHER classes) the free-text description -- a single
 * chargeClass value covers many distinct real fee types. */
export function chargeCategory(charge: Pick<InvoiceCharge, "chargeClass" | "description">): ChargeCategory {
  const { chargeClass, description } = charge;
  if (chargeClass === "FRT") return "rates";
  if (chargeClass === "FSC") return "fuel";
  if (chargeClass === "TAX" || chargeClass === "CUS") return "aduanas";
  const desc = (description ?? "").trim();
  if (DESC_LABEL.test(desc) || DESC_LABEL_EN.test(desc)) return "label";
  if (DESC_ADUANAS.test(desc)) return "aduanas";
  if (DESC_SURCHARGE.test(desc)) return "surcharges";
  return "other";
}

export interface ChargeSplit {
  ratesCents: number;
  fuelCents: number;
  aduanasCents: number;
  labelCents: number;
  surchargesCents: number;
  otherCents: number;
  totalCents: number;
}

function emptySplit(): ChargeSplit {
  return { ratesCents: 0, fuelCents: 0, aduanasCents: 0, labelCents: 0, surchargesCents: 0, otherCents: 0, totalCents: 0 };
}

function addCharge(split: ChargeSplit, charge: InvoiceCharge): void {
  const amt = charge.amountNetCents;
  switch (chargeCategory(charge)) {
    case "rates":
      split.ratesCents += amt;
      break;
    case "fuel":
      split.fuelCents += amt;
      break;
    case "aduanas":
      split.aduanasCents += amt;
      break;
    case "label":
      split.labelCents += amt;
      break;
    case "surcharges":
      split.surchargesCents += amt;
      break;
    case "other":
      split.otherCents += amt;
      break;
  }
  split.totalCents += amt;
}

/** Sum a set of charge lines (any tracking, any class) into one split. */
export function splitCharges(charges: InvoiceCharge[]): ChargeSplit {
  const split = emptySplit();
  for (const c of charges) addCharge(split, c);
  return split;
}

function mergeSplit(into: ChargeSplit, from: ChargeSplit): void {
  into.ratesCents += from.ratesCents;
  into.fuelCents += from.fuelCents;
  into.aduanasCents += from.aduanasCents;
  into.labelCents += from.labelCents;
  into.surchargesCents += from.surchargesCents;
  into.otherCents += from.otherCents;
  into.totalCents += from.totalCents;
}

export interface InvoiceChargeSplit extends ChargeSplit {
  id: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  trackingCount: number;
}

export interface PeriodChargeSplit extends ChargeSplit {
  key: string; // "2026-03" or "2026"
  label: string; // "March 2026" or "2026"
  invoiceCount: number;
}

export interface RouteChargeSplit extends ChargeSplit {
  key: string; // "ES->FR"
  trackingCount: number;
  /** Per category: how many of this route's trackings carried ANY charge in it. */
  presence: Record<ChargeCategory, { count: number; pct: number }>;
}

/** A route+category where some shipments were charged it and others weren't. */
export interface RouteInconsistency {
  route: string;
  category: ChargeCategory;
  trackingCount: number;
  withCharge: number;
  withoutCharge: number;
  withPct: number; // 0-100, one decimal
}

export interface ChargeAnalytics {
  overall: ChargeSplit;
  byInvoice: InvoiceChargeSplit[]; // chronological ascending
  byMonth: PeriodChargeSplit[]; // chronological ascending
  byRoute: RouteChargeSplit[]; // sorted by tracking volume desc
  /** Routes/categories worth a look — sorted closest-to-50/50 (most mixed) first. */
  inconsistentRoutes: RouteInconsistency[];
}

function monthLabel(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  return m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : ym;
}

// Below this many shipments on a route, presence-mix is just small-sample noise.
const MIN_ROUTE_TRACKINGS_FOR_INCONSISTENCY = 5;

export function computeChargeAnalytics(invoices: StoredInvoice[]): ChargeAnalytics {
  const invoiceSplits: InvoiceChargeSplit[] = invoices.map((inv) => ({
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    invoiceDate: inv.invoiceDate,
    trackingCount: inv.results.length,
    ...splitCharges(inv.charges),
  }));

  const overall = emptySplit();
  for (const s of invoiceSplits) mergeSplit(overall, s);

  const byInvoice = [...invoiceSplits].sort((a, b) => {
    const da = a.invoiceDate ?? "";
    const db = b.invoiceDate ?? "";
    return da < db ? -1 : da > db ? 1 : 0;
  });

  const monthBuckets = new Map<string, StoredInvoice[]>();
  for (const inv of invoices) {
    const key = invMonthKey(inv);
    const arr = monthBuckets.get(key);
    if (arr) arr.push(inv);
    else monthBuckets.set(key, [inv]);
  }
  const byMonth: PeriodChargeSplit[] = [...monthBuckets.entries()]
    .map(([key, invs]) => {
      const split = emptySplit();
      for (const inv of invs) mergeSplit(split, splitCharges(inv.charges));
      return { key, label: monthLabel(key), invoiceCount: invs.length, ...split };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // Join charges -> route via the tracking's audit result (route lives there,
  // not reliably on InvoiceCharge — many charge lines carry null origin/dest).
  // Keyed by "invoiceId::trackingNumber", NOT bare trackingNumber: the same
  // tracking can legitimately appear in two different invoices (a re-bill), and
  // the rest of the app counts that as two occurrences, not one merged one.
  const routeByKey = new Map<string, string>();
  const splitByKey = new Map<string, ChargeSplit>();
  for (const inv of invoices) {
    for (const r of inv.results) routeByKey.set(`${inv.id}::${r.trackingNumber}`, routeKey(r));
    for (const c of inv.charges) {
      const key = `${inv.id}::${c.trackingNumber}`;
      let s = splitByKey.get(key);
      if (!s) {
        s = emptySplit();
        splitByKey.set(key, s);
      }
      addCharge(s, c);
    }
  }

  const routeGroups = new Map<string, { split: ChargeSplit; keys: Set<string> }>();
  for (const [key, route] of routeByKey) {
    let g = routeGroups.get(route);
    if (!g) {
      g = { split: emptySplit(), keys: new Set() };
      routeGroups.set(route, g);
    }
    g.keys.add(key);
    const s = splitByKey.get(key);
    if (s) mergeSplit(g.split, s);
  }

  const byRoute: RouteChargeSplit[] = [];
  const inconsistentRoutes: RouteInconsistency[] = [];
  for (const [route, g] of routeGroups) {
    const trackingCount = g.keys.size;
    const presence = {
      rates: { count: 0, pct: 0 },
      fuel: { count: 0, pct: 0 },
      aduanas: { count: 0, pct: 0 },
      label: { count: 0, pct: 0 },
      surcharges: { count: 0, pct: 0 },
      other: { count: 0, pct: 0 },
    };
    for (const key of g.keys) {
      const s = splitByKey.get(key);
      if (!s) continue;
      if (s.ratesCents !== 0) presence.rates.count++;
      if (s.fuelCents !== 0) presence.fuel.count++;
      if (s.aduanasCents !== 0) presence.aduanas.count++;
      if (s.labelCents !== 0) presence.label.count++;
      if (s.surchargesCents !== 0) presence.surcharges.count++;
      if (s.otherCents !== 0) presence.other.count++;
    }
    for (const cat of CHARGE_CATEGORIES) {
      presence[cat].pct = trackingCount ? Math.round((presence[cat].count / trackingCount) * 1000) / 10 : 0;
    }

    byRoute.push({ key: route, trackingCount, presence, ...g.split });

    if (trackingCount >= MIN_ROUTE_TRACKINGS_FOR_INCONSISTENCY) {
      for (const cat of CHARGE_CATEGORIES) {
        const withCharge = presence[cat].count;
        const withoutCharge = trackingCount - withCharge;
        if (withCharge > 0 && withoutCharge > 0) {
          inconsistentRoutes.push({ route, category: cat, trackingCount, withCharge, withoutCharge, withPct: presence[cat].pct });
        }
      }
    }
  }

  byRoute.sort((a, b) => b.trackingCount - a.trackingCount);
  inconsistentRoutes.sort((a, b) => Math.abs(50 - a.withPct) - Math.abs(50 - b.withPct) || b.trackingCount - a.trackingCount);

  return { overall, byInvoice, byMonth, byRoute, inconsistentRoutes };
}
