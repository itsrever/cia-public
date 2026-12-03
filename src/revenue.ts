// Revenue side of unit economics: "what we charged the merchant", keyed by UPS
// tracking number. Built once from the monthly breakdown.xlsx invoices (see
// scripts/ingest-revenue.ts) into data/revenue.json and loaded at startup like
// the rate card. Money is integer cents. charged = label + reweigh adjustment.

import { readFileSync, existsSync } from "node:fs";

export interface RevenueSource {
  merchant: string;
  period: string;
  customer: string;
  labelCents: number;
  adjustmentCents: number;
}
export interface RevenueEntry {
  trackingNumber: string;
  labelCents: number; // Σ Label Cost (what we billed the merchant for the label)
  adjustmentCents: number; // Σ reweigh Adjusted Amount billed to the merchant
  country: string | null;
  method: string | null;
  sources: RevenueSource[]; // which breakdown(s) this tracking was billed in
}

/**
 * The read side of "what we charged the merchant", keyed by tracking. Both the
 * static RevenueStore (seed from file/DB) and the live BreakdownStore aggregate
 * (uploaded breakdowns) implement it, so the audit endpoints can take either.
 */
export interface RevenueLookup {
  get(tracking: string): RevenueEntry | undefined;
  chargedCents(tracking: string): number | null;
  readonly size: number;
}

/**
 * Merge one entry into a tracking-keyed aggregate: sum label + adjustment,
 * keep the first known country/method, and concat provenance. Shared by the
 * ingest script and the BreakdownStore aggregate so both fold identically.
 */
export function mergeRevenueEntry(agg: Map<string, RevenueEntry>, e: RevenueEntry): void {
  const cur = agg.get(e.trackingNumber);
  if (!cur) {
    agg.set(e.trackingNumber, { ...e, sources: [...e.sources] });
    return;
  }
  cur.labelCents += e.labelCents;
  cur.adjustmentCents += e.adjustmentCents;
  if (!cur.country && e.country) cur.country = e.country;
  if (!cur.method && e.method) cur.method = e.method;
  cur.sources.push(...e.sources);
}

export class RevenueStore implements RevenueLookup {
  private readonly map: Map<string, RevenueEntry>;
  constructor(map: Map<string, RevenueEntry> = new Map()) {
    this.map = map;
  }

  static fromFile(path: string): RevenueStore {
    if (!existsSync(path)) return new RevenueStore();
    const obj = JSON.parse(readFileSync(path, "utf8")) as Record<string, RevenueEntry>;
    const map = new Map<string, RevenueEntry>();
    for (const [t, e] of Object.entries(obj)) map.set(t, e);
    return new RevenueStore(map);
  }

  get size(): number {
    return this.map.size;
  }

  /** Every (tracking, entry) pair — lets the BreakdownStore seed its aggregate. */
  entries(): IterableIterator<[string, RevenueEntry]> {
    return this.map.entries();
  }

  get(tracking: string): RevenueEntry | undefined {
    return this.map.get(tracking);
  }

  /** Total charged to the merchant for a tracking (label + reweigh adjustment), or null if not billed. */
  chargedCents(tracking: string): number | null {
    const e = this.map.get(tracking);
    return e ? e.labelCents + e.adjustmentCents : null;
  }
}
