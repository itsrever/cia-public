// Carrier-agnostic invoice metrics: everything a logistics / finance team
// wants from one carrier invoice (or a rollup), computed from the reconciled
// results + raw charge lines. Integer cents throughout; the API layer formats.
//
// Sections:
//   overview      volume, spend, cost per shipment / per kg
//   audit         contract coverage, accuracy, over/undercharge, recoverable €
//   charges       spend by charge category + top charge descriptions + ratios
//   weight        weight distribution, reweighs (billed > declared) and their € impact
//   breakdowns    by service / route / destination / merchant
//   exceptions    duplicates, credits, zero-cost, uncovered lanes, top overcharges
//   score         a 0-100 invoice health score with the drivers behind it

import { chargeCategory, type ChargeCategory } from "../chargeAnalytics.js";
import type { RateCard } from "../rates.js";
import type { StoredInvoice } from "../store.js";
import type { AuditResult, Classification, InvoiceCharge } from "../types.js";
import type { SurchargeAudit } from "./surcharges.js";

export interface GroupMetric {
  key: string;
  shipments: number;
  billedCents: number; // every charge line
  transportCents: number;
  overchargeCents: number;
  undercharge: number;
  avgCostCents: number;
  sharePct: number; // share of total spend
}

export interface InvoiceMetrics {
  invoiceId: string;
  carrier: string | null;
  currency: string;
  overview: {
    shipments: number;
    chargeLines: number;
    totalSpendCents: number;
    transportSpendCents: number;
    avgCostPerShipmentCents: number | null;
    medianCostPerShipmentCents: number | null;
    totalBilledWeightKg: number;
    avgWeightKg: number | null;
    costPerKgCents: number | null;
    services: number;
    routes: number;
    destinations: number;
  };
  audit: {
    byClassification: Record<Classification, number>;
    pricedShipments: number;
    coveragePct: number; // priced / shipments
    accuracyPct: number | null; // MATCH / priced
    overchargeRatePct: number | null; // OVERCHARGE / priced
    billedPricedCents: number;
    expectedCents: number;
    varianceCents: number; // billed - expected over priced
    variancePct: number | null;
    overchargeCents: number;
    underchargeCents: number;
    recoverableCents: number; // transport overcharge + extra-charge overcharge: what a dispute would claim
    transportOverchargeCents: number;
    avgOverchargeCents: number | null;
    maxOverchargeCents: number | null;
  };
  charges: {
    byCategory: Array<{ category: ChargeCategory; amountCents: number; sharePct: number; shipments: number }>;
    topDescriptions: Array<{ description: string; category: ChargeCategory; amountCents: number; lines: number; shipments: number }>;
    fuelPctOfTransport: number | null;
    surchargesPerShipmentCents: number | null;
    accessorialShipmentsPct: number | null; // shipments with any surcharge line
    discountCents: number;
    effectiveDiscountPct: number | null; // discount / gross on transport
  };
  weight: {
    histogram: Array<{ band: string; shipments: number; avgCostCents: number | null }>;
    reweighedShipments: number;
    reweighedPct: number | null;
    extraKg: number;
    reweighImpactCents: number | null; // contract price at billed vs declared weight (null if no rate card coverage)
  };
  breakdowns: {
    byService: GroupMetric[];
    byRoute: GroupMetric[];
    byDestination: GroupMetric[];
    byMerchant: GroupMetric[];
  };
  exceptions: {
    duplicateTrackings: Array<{ tracking: string; invoices: string[] }>;
    duplicateLineCount: number; // identical charge line repeated within this invoice
    creditLines: { count: number; amountCents: number };
    zeroCostShipments: number;
    uncoveredLanes: Array<{ lane: string; shipments: number; billedCents: number }>;
    missingData: number;
    topOvercharges: Array<{ tracking: string; route: string; service: string | null; weightKg: number | null; billedCents: number; expectedCents: number | null; deltaCents: number | null; merchant: string | null }>;
  };
  score: { value: number; grade: "A" | "B" | "C" | "D" | "E"; drivers: string[] };
  /** Extra charges audited against the carrier's agreed rates (null when not computed). */
  surcharges: SurchargeAudit | null;
}

const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

const WEIGHT_BANDS: Array<[string, number]> = [
  ["≤0.5 kg", 0.5], ["0.5–1 kg", 1], ["1–2 kg", 2], ["2–5 kg", 5], ["5–10 kg", 10], ["10–20 kg", 20], ["20–30 kg", 30], [">30 kg", Infinity],
];

export interface MetricsContext {
  rateCard?: RateCard;
  /** Every stored invoice, for cross-invoice duplicate detection. */
  allInvoices?: StoredInvoice[];
  currency?: string;
  /** Extra-charge audit for this invoice/rollup (computed per real invoice, then merged). */
  surchargeAudit?: SurchargeAudit;
}

export function computeInvoiceMetrics(inv: StoredInvoice, ctx: MetricsContext = {}): InvoiceMetrics {
  const results = inv.results;
  const charges = inv.charges;
  const shipments = results.length;

  // --- per-tracking totals --------------------------------------------------
  const spendByTracking = new Map<string, number>();
  const catsByTracking = new Map<string, Set<ChargeCategory>>();
  for (const c of charges) {
    spendByTracking.set(c.trackingNumber, (spendByTracking.get(c.trackingNumber) ?? 0) + c.amountNetCents);
    if (c.amountNetCents !== 0) {
      let s = catsByTracking.get(c.trackingNumber);
      if (!s) catsByTracking.set(c.trackingNumber, (s = new Set()));
      s.add(chargeCategory(c));
    }
  }
  const totalSpend = [...spendByTracking.values()].reduce((a, b) => a + b, 0);
  const transportSpend = charges.filter((c) => c.chargeClass === "FRT").reduce((a, c) => a + c.amountNetCents, 0);
  const weights = results.map((r) => r.billedWeightKg).filter((w): w is number => w != null && w > 0);
  const totalKg = weights.reduce((a, b) => a + b, 0);
  const routeOf = (r: AuditResult) => `${r.originIso2 ?? "?"}->${r.destinationIso2 ?? "?"}`;

  // --- audit -----------------------------------------------------------------
  const byClassification: Record<Classification, number> = { OVERCHARGE: 0, MATCH: 0, UNDERCHARGE: 0, NO_CONTRACT_RATE: 0, CUSTOMS: 0, MISSING_FIELDS: 0 };
  let billedPriced = 0, expected = 0, over = 0, under = 0, maxOver: number | null = null;
  for (const r of results) {
    byClassification[r.classification]++;
    if (r.expectedCents !== null) {
      billedPriced += r.billedNetCents;
      expected += r.expectedCents;
    }
    if (r.classification === "OVERCHARGE" && r.deltaCents !== null) {
      over += r.deltaCents;
      maxOver = Math.max(maxOver ?? 0, r.deltaCents);
    }
    if (r.classification === "UNDERCHARGE" && r.deltaCents !== null) under += -r.deltaCents;
  }
  const priced = byClassification.OVERCHARGE + byClassification.MATCH + byClassification.UNDERCHARGE;
  const auditable = shipments - byClassification.CUSTOMS;

  // --- charges -----------------------------------------------------------------
  const catTotals = new Map<ChargeCategory, { cents: number; trackings: Set<string> }>();
  const descTotals = new Map<string, { category: ChargeCategory; cents: number; lines: number; trackings: Set<string> }>();
  let discount = 0, transportGross = 0;
  for (const c of charges) {
    const cat = chargeCategory(c);
    const ct = catTotals.get(cat) ?? { cents: 0, trackings: new Set<string>() };
    ct.cents += c.amountNetCents;
    if (c.amountNetCents !== 0) ct.trackings.add(c.trackingNumber);
    catTotals.set(cat, ct);
    const d = (c.description ?? c.chargeClass).trim() || c.chargeClass;
    const dt = descTotals.get(d) ?? { category: cat, cents: 0, lines: 0, trackings: new Set<string>() };
    dt.cents += c.amountNetCents;
    dt.lines++;
    dt.trackings.add(c.trackingNumber);
    descTotals.set(d, dt);
    if (c.chargeClass === "FRT") {
      discount += c.discountCents ?? 0;
      transportGross += c.grossCents ?? c.amountNetCents;
    }
  }
  const fuel = catTotals.get("fuel")?.cents ?? 0;
  const surcharges = catTotals.get("surcharges");
  const byCategory = [...catTotals.entries()]
    .map(([category, v]) => ({ category, amountCents: v.cents, sharePct: pct(v.cents, totalSpend) ?? 0, shipments: v.trackings.size }))
    .sort((a, b) => b.amountCents - a.amountCents);
  const topDescriptions = [...descTotals.entries()]
    .map(([description, v]) => ({ description, category: v.category, amountCents: v.cents, lines: v.lines, shipments: v.trackings.size }))
    .sort((a, b) => b.amountCents - a.amountCents)
    .slice(0, 15);

  // --- weight --------------------------------------------------------------------
  const bandStats = WEIGHT_BANDS.map(([band]) => ({ band, n: 0, cost: 0 }));
  for (const r of results) {
    if (r.billedWeightKg == null) continue;
    const i = WEIGHT_BANDS.findIndex(([, max]) => r.billedWeightKg! <= max);
    const b = bandStats[i]!;
    b.n++;
    b.cost += spendByTracking.get(r.trackingNumber) ?? 0;
  }
  const declaredByTracking = new Map<string, number>();
  for (const c of charges) {
    if (c.declaredWeightKg != null && c.declaredWeightKg > 0 && !declaredByTracking.has(c.trackingNumber)) declaredByTracking.set(c.trackingNumber, c.declaredWeightKg);
  }
  let reweighed = 0, extraKg = 0, impact = 0, impactKnown = false;
  for (const r of results) {
    const dec = declaredByTracking.get(r.trackingNumber);
    if (dec == null || r.billedWeightKg == null || r.billedWeightKg <= dec + 0.01) continue;
    reweighed++;
    extraKg += r.billedWeightKg - dec;
    if (ctx.rateCard) {
      const atBilled = ctx.rateCard.rateForCents(r.originIso2, r.destinationIso2, r.method, r.billedWeightKg);
      const atDeclared = ctx.rateCard.rateForCents(r.originIso2, r.destinationIso2, r.method, dec);
      if (atBilled !== null && atDeclared !== null) {
        impact += atBilled - atDeclared;
        impactKnown = true;
      }
    }
  }

  // --- breakdowns --------------------------------------------------------------------
  const group = (keyOf: (r: AuditResult) => string): GroupMetric[] => {
    const m = new Map<string, GroupMetric>();
    for (const r of results) {
      const key = keyOf(r);
      const g = m.get(key) ?? { key, shipments: 0, billedCents: 0, transportCents: 0, overchargeCents: 0, undercharge: 0, avgCostCents: 0, sharePct: 0 };
      g.shipments++;
      g.billedCents += spendByTracking.get(r.trackingNumber) ?? r.billedNetCents;
      g.transportCents += r.classification === "CUSTOMS" ? 0 : r.billedNetCents;
      if (r.classification === "OVERCHARGE" && r.deltaCents) g.overchargeCents += r.deltaCents;
      if (r.classification === "UNDERCHARGE" && r.deltaCents) g.undercharge += -r.deltaCents;
      m.set(key, g);
    }
    return [...m.values()]
      .map((g) => ({ ...g, avgCostCents: Math.round(g.billedCents / g.shipments), sharePct: pct(g.billedCents, totalSpend) ?? 0 }))
      .sort((a, b) => b.billedCents - a.billedCents)
      .slice(0, 25);
  };

  // --- exceptions --------------------------------------------------------------------
  const duplicateTrackings: Array<{ tracking: string; invoices: string[] }> = [];
  if (ctx.allInvoices && !inv.id.includes(":")) {
    const mine = new Set(results.map((r) => r.trackingNumber));
    const seen = new Map<string, string[]>();
    for (const other of ctx.allInvoices) {
      if (other.id === inv.id) continue;
      for (const r of other.results) {
        if (!mine.has(r.trackingNumber) || r.classification === "CUSTOMS") continue;
        const arr = seen.get(r.trackingNumber) ?? [];
        if (!arr.includes(other.id)) arr.push(other.id);
        seen.set(r.trackingNumber, arr);
      }
    }
    for (const [tracking, invoices] of seen) {
      const own = results.find((r) => r.trackingNumber === tracking);
      if (own && own.classification !== "CUSTOMS") duplicateTrackings.push({ tracking, invoices });
    }
  }
  const lineKey = (c: InvoiceCharge) => `${c.trackingNumber}|${c.chargeClass}|${c.description ?? ""}|${c.amountNetCents}`;
  const lineCounts = new Map<string, number>();
  for (const c of charges) if (c.amountNetCents > 0) lineCounts.set(lineKey(c), (lineCounts.get(lineKey(c)) ?? 0) + 1);
  const duplicateLineCount = [...lineCounts.values()].filter((n) => n > 1).reduce((a, n) => a + n - 1, 0);
  const credits = charges.filter((c) => c.amountNetCents < 0);
  const uncovered = new Map<string, { shipments: number; billedCents: number }>();
  for (const r of results) {
    if (r.classification !== "NO_CONTRACT_RATE") continue;
    const lane = `${routeOf(r)} · ${r.method ?? "any service"}`;
    const u = uncovered.get(lane) ?? { shipments: 0, billedCents: 0 };
    u.shipments++;
    u.billedCents += r.billedNetCents;
    uncovered.set(lane, u);
  }
  const topOvercharges = results
    .filter((r) => r.classification === "OVERCHARGE")
    .sort((a, b) => (b.deltaCents ?? 0) - (a.deltaCents ?? 0))
    .slice(0, 25)
    .map((r) => ({ tracking: r.trackingNumber, route: routeOf(r), service: r.service ?? r.method, weightKg: r.billedWeightKg, billedCents: r.billedNetCents, expectedCents: r.expectedCents, deltaCents: r.deltaCents, merchant: r.merchant }));

  // --- health score ----------------------------------------------------------------------
  // Start at 100; deduct for leakage (variance), low accuracy, poor contract
  // coverage, duplicates and reweighs. Capped deductions keep it interpretable.
  const drivers: string[] = [];
  let score = 100;
  const overPct = pct(over, billedPriced) ?? 0;
  if (overPct > 0) {
    const d = Math.min(40, overPct * 4);
    score -= d;
    drivers.push(`Overcharged ${overPct}% of priced transport spend (−${Math.round(d)})`);
  }
  const acc = pct(byClassification.MATCH, priced);
  if (acc !== null && acc < 95) {
    const d = Math.min(20, (95 - acc) / 2);
    score -= d;
    drivers.push(`Only ${acc}% of priced shipments match the contract (−${Math.round(d)})`);
  }
  const cov = pct(priced, auditable) ?? 0;
  if (auditable > 0 && cov < 90) {
    const d = Math.min(20, (90 - cov) / 3);
    score -= d;
    drivers.push(`Only ${cov}% of shipments could be priced against the rate card (−${Math.round(d)})`);
  }
  if (duplicateTrackings.length > 0 || duplicateLineCount > 0) {
    const d = Math.min(10, duplicateTrackings.length + duplicateLineCount);
    score -= d;
    drivers.push(`${duplicateTrackings.length} tracking(s) billed on another invoice, ${duplicateLineCount} repeated charge line(s) (−${Math.round(d)})`);
  }
  const rwPct = pct(reweighed, shipments) ?? 0;
  if (rwPct > 5) {
    const d = Math.min(10, rwPct / 3);
    score -= d;
    drivers.push(`${rwPct}% of shipments reweighed upward (−${Math.round(d)})`);
  }
  const sa = ctx.surchargeAudit;
  if (sa && sa.overchargeCents > 0) {
    const sPct = pct(sa.overchargeCents, sa.billedCents) ?? 0;
    const d = Math.min(15, Math.max(2, sPct / 2));
    score -= d;
    drivers.push(`Extra charges billed above the agreed rate: ${(sa.overchargeCents / 100).toFixed(2)} (${sPct}% of audited extra charges) (−${Math.round(d)})`);
  }
  if (sa && sa.pending.length > 0) {
    const d = Math.min(8, sa.pending.length * 2);
    score -= d;
    drivers.push(`${sa.pending.length} extra-charge type(s) have no agreed rate, so they can't be checked (−${Math.round(d)})`);
  }
  const value = Math.max(0, Math.round(score));
  const grade = value >= 90 ? "A" : value >= 75 ? "B" : value >= 60 ? "C" : value >= 40 ? "D" : "E";
  if (drivers.length === 0) drivers.push("No leakage signals detected.");

  return {
    invoiceId: inv.id,
    carrier: inv.carrier ?? null,
    currency: ctx.currency ?? charges.find((c) => c.currency)?.currency ?? "EUR",
    overview: {
      shipments,
      chargeLines: charges.length,
      totalSpendCents: totalSpend,
      transportSpendCents: transportSpend,
      avgCostPerShipmentCents: shipments ? Math.round(totalSpend / shipments) : null,
      medianCostPerShipmentCents: median([...spendByTracking.values()]),
      totalBilledWeightKg: round3(totalKg),
      avgWeightKg: weights.length ? round3(totalKg / weights.length) : null,
      costPerKgCents: totalKg > 0 ? Math.round(totalSpend / totalKg) : null,
      services: new Set(results.map((r) => r.service ?? r.method).filter(Boolean)).size,
      routes: new Set(results.map(routeOf)).size,
      destinations: new Set(results.map((r) => r.destinationIso2).filter(Boolean)).size,
    },
    audit: {
      byClassification,
      pricedShipments: priced,
      coveragePct: pct(priced, auditable) ?? 0,
      accuracyPct: pct(byClassification.MATCH, priced),
      overchargeRatePct: pct(byClassification.OVERCHARGE, priced),
      billedPricedCents: billedPriced,
      expectedCents: expected,
      varianceCents: billedPriced - expected,
      variancePct: pct(billedPriced - expected, expected),
      overchargeCents: over,
      underchargeCents: under,
      recoverableCents: over + (ctx.surchargeAudit?.overchargeCents ?? 0),
      transportOverchargeCents: over,
      avgOverchargeCents: byClassification.OVERCHARGE ? Math.round(over / byClassification.OVERCHARGE) : null,
      maxOverchargeCents: maxOver,
    },
    charges: {
      byCategory,
      topDescriptions,
      fuelPctOfTransport: pct(fuel, transportSpend),
      surchargesPerShipmentCents: shipments && surcharges ? Math.round(surcharges.cents / shipments) : shipments ? 0 : null,
      accessorialShipmentsPct: pct([...catsByTracking.values()].filter((s) => s.has("surcharges")).length, shipments),
      discountCents: discount,
      effectiveDiscountPct: charges.some((c) => c.chargeClass === "FRT" && c.discountCents !== undefined) ? pct(discount, transportGross) : null,
    },
    weight: {
      histogram: bandStats.filter((b) => b.n > 0).map((b) => ({ band: b.band, shipments: b.n, avgCostCents: b.n ? Math.round(b.cost / b.n) : null })),
      reweighedShipments: reweighed,
      reweighedPct: pct(reweighed, shipments),
      extraKg: round3(extraKg),
      reweighImpactCents: impactKnown ? impact : null,
    },
    breakdowns: {
      byService: group((r) => r.service ?? r.method ?? "—"),
      byRoute: group(routeOf),
      byDestination: group((r) => r.destinationIso2 ?? "?"),
      byMerchant: group((r) => r.merchant ?? "—"),
    },
    exceptions: {
      duplicateTrackings: duplicateTrackings.slice(0, 100),
      duplicateLineCount,
      creditLines: { count: credits.length, amountCents: credits.reduce((a, c) => a + c.amountNetCents, 0) },
      zeroCostShipments: [...spendByTracking.values()].filter((v) => v === 0).length,
      uncoveredLanes: [...uncovered.entries()].map(([lane, v]) => ({ lane, ...v })).sort((a, b) => b.shipments - a.shipments).slice(0, 25),
      missingData: byClassification.MISSING_FIELDS,
      topOvercharges,
    },
    score: { value, grade, drivers },
    surcharges: ctx.surchargeAudit ?? null,
  };
}

/** Dispute-ready CSV: every overcharged shipment (transport) plus every extra charge billed above the agreed rate. */
export function disputeCsv(inv: StoredInvoice, fmt: (cents: number) => string, extraIssues: SurchargeAudit["topIssues"] = []): string {
  const esc = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [["invoice", "tracking", "charge", "origin", "destination", "service", "billed_weight_kg", "billed", "agreed", "overcharge", "merchant"].join(",")];
  for (const r of inv.results.filter((x) => x.classification === "OVERCHARGE").sort((a, b) => (b.deltaCents ?? 0) - (a.deltaCents ?? 0))) {
    lines.push(
      [inv.invoiceNumber, r.trackingNumber, "Transport", r.originIso2, r.destinationIso2, r.service ?? r.method, r.billedWeightKg, fmt(r.billedNetCents), r.expectedCents === null ? "" : fmt(r.expectedCents), r.deltaCents === null ? "" : fmt(r.deltaCents), r.merchant]
        .map(esc)
        .join(","),
    );
  }
  const byTracking = new Map(inv.results.map((r) => [r.trackingNumber, r]));
  for (const x of extraIssues) {
    const r = byTracking.get(x.tracking);
    lines.push([x.invoiceId, x.tracking, x.label, r?.originIso2, r?.destinationIso2, r?.service ?? r?.method, r?.billedWeightKg, fmt(x.billedCents), fmt(x.expectedCents), fmt(x.deltaCents), r?.merchant].map(esc).join(","));
  }
  return lines.join("\n") + "\n";
}

/** One scorecard row per carrier across every stored invoice. */
export function carrierScorecard(
  invoices: StoredInvoice[],
  nameOf: (id: string) => string,
  auditFor?: (invs: StoredInvoice[], carrier: string) => SurchargeAudit,
) {
  const by = new Map<string, StoredInvoice[]>();
  for (const i of invoices) {
    const k = i.carrier ?? "default";
    by.set(k, [...(by.get(k) ?? []), i]);
  }
  return [...by.entries()].map(([carrier, invs]) => {
    const merged = {
      id: `carrier:${carrier}`,
      invoiceNumber: carrier,
      invoiceDate: null,
      sourceFormat: "",
      lineCount: 0,
      reconciled: true,
      uploadedAt: "",
      results: invs.flatMap((i) => i.results),
      charges: invs.flatMap((i) => i.charges),
      summary: invs[0]!.summary,
    } as StoredInvoice;
    const sa = auditFor?.(invs, carrier);
    const m = computeInvoiceMetrics(merged, sa ? { surchargeAudit: sa } : {});
    return {
      carrier,
      name: nameOf(carrier),
      invoices: invs.length,
      shipments: m.overview.shipments,
      totalSpendCents: m.overview.totalSpendCents,
      avgCostPerShipmentCents: m.overview.avgCostPerShipmentCents,
      costPerKgCents: m.overview.costPerKgCents,
      coveragePct: m.audit.coveragePct,
      accuracyPct: m.audit.accuracyPct,
      overchargeCents: m.audit.recoverableCents,
      transportOverchargeCents: m.audit.overchargeCents,
      extraChargeOverchargeCents: sa?.overchargeCents ?? 0,
      pendingExtraCharges: sa?.pending.length ?? 0,
      underchargeCents: m.audit.underchargeCents,
      fuelPctOfTransport: m.charges.fuelPctOfTransport,
      score: m.score.value,
      grade: m.score.grade,
    };
  }).sort((a, b) => b.totalSpendCents - a.totalSpendCents);
}
