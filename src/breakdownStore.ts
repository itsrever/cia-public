// Persisted store of uploaded REVER breakdowns — the "what we charged the
// merchant" side of unit economics, the twin of InvoiceStore. Each upload is one
// merchant-period breakdown, persisted as <persistDir>/<id>.json and reloaded on
// restart. The store also maintains a LIVE tracking-keyed aggregate implementing
// RevenueLookup, so the existing audit endpoints read uploaded revenue with no
// change: a static seed (revenue.json / DB table) is unioned in, but any seed
// (merchant, period) that an upload re-supplies is shadowed to avoid double count.

import { readdir, readFile, writeFile, unlink, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  RevenueStore,
  mergeRevenueEntry,
  type RevenueEntry,
  type RevenueLookup,
} from "./revenue.js";
import type { ParsedBreakdown, BreakdownProvenance } from "./ingest/breakdown.js";

export class DuplicateBreakdownError extends Error {
  constructor(public readonly merchant: string, public readonly period: string, public readonly uploadedAt?: string) {
    super(
      `A breakdown for ${merchant} / ${period} was already uploaded` +
        (uploadedAt ? ` on ${uploadedAt}` : "") +
        ". Delete the prior upload to replace it (e.g. a corrected breakdown).",
    );
    this.name = "DuplicateBreakdownError";
  }
}

export interface StoredBreakdown {
  id: string; // sanitized `${merchant}__${period}`
  merchant: string;
  period: string;
  customer: string | null;
  sourceFormat: string; // "xlsx"
  lineCount: number;
  trackingCount: number;
  labelCents: number;
  adjustmentCents: number;
  uploadedAt: string;
  entries: RevenueEntry[]; // per-tracking charged for THIS breakdown
}

/** The (merchant, period) key an upload shadows in the seed. */
const provKey = (merchant: string, period: string): string => `${merchant}|${period}`;

export class BreakdownStore implements RevenueLookup {
  private readonly byId = new Map<string, StoredBreakdown>();
  private agg = new Map<string, RevenueEntry>(); // live aggregate: seed ⊕ uploads (feeds the UPS view)
  private uAgg = new Map<string, RevenueEntry>(); // uploads only (feeds the REVER view — what you uploaded)

  constructor(
    // Baseline revenue (file/DB). Uploads shadow any (merchant, period) it also
    // supplies, so re-uploading a period already in the seed never double-counts.
    private readonly seed?: RevenueStore,
    private readonly now: () => string = () => new Date().toISOString(),
    // When set, breakdowns persist as <persistDir>/<id>.json and reload on restart.
    private readonly persistDir?: string,
  ) {
    this.rebuildAggregate();
  }

  private fileFor(id: string): string {
    return join(this.persistDir!, `${id.replace(/[^\w.-]/g, "_")}.json`);
  }

  /** Reload persisted breakdowns from disk. Call once at startup. Returns the count. */
  async restore(): Promise<number> {
    if (!this.persistDir) return 0;
    await mkdir(this.persistDir, { recursive: true });
    const files = (await readdir(this.persistDir)).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      try {
        const b = JSON.parse(await readFile(join(this.persistDir, f), "utf8")) as StoredBreakdown;
        if (b?.id) this.byId.set(b.id, b);
      } catch {
        /* skip a corrupt file rather than fail startup */
      }
    }
    this.rebuildAggregate();
    return this.byId.size;
  }

  /** Store a parsed breakdown. Throws DuplicateBreakdownError on re-upload of the same merchant+period. */
  async add(parsed: ParsedBreakdown, prov: BreakdownProvenance): Promise<StoredBreakdown> {
    const id = provKey(prov.merchant, prov.period);
    const existing = this.byId.get(id);
    if (existing) throw new DuplicateBreakdownError(prov.merchant, prov.period, existing.uploadedAt);

    const stored: StoredBreakdown = {
      id,
      merchant: prov.merchant,
      period: prov.period,
      customer: prov.customer,
      sourceFormat: "xlsx",
      lineCount: parsed.lineCount,
      trackingCount: parsed.entries.length,
      labelCents: parsed.labelCents,
      adjustmentCents: parsed.adjustmentCents,
      uploadedAt: this.now(),
      entries: parsed.entries,
    };
    this.byId.set(id, stored);
    if (this.persistDir) {
      await mkdir(this.persistDir, { recursive: true });
      await writeFile(this.fileFor(id), JSON.stringify(stored));
    }
    this.rebuildAggregate();
    return stored;
  }

  list(): Array<Omit<StoredBreakdown, "entries">> {
    return [...this.byId.values()]
      .map(({ entries: _e, ...rest }) => rest)
      .sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
  }

  getBreakdown(id: string): StoredBreakdown | undefined {
    return this.byId.get(id);
  }

  delete(id: string): boolean {
    const existed = this.byId.delete(id);
    if (existed) {
      if (this.persistDir) unlink(this.fileFor(id)).catch(() => {});
      this.rebuildAggregate();
    }
    return existed;
  }

  /** Number of uploaded breakdowns (not trackings — that's `size`). */
  get breakdownCount(): number {
    return this.byId.size;
  }

  // --- RevenueLookup (the live seed ⊕ uploads aggregate) ---------------------

  get(tracking: string): RevenueEntry | undefined {
    return this.agg.get(tracking);
  }

  chargedCents(tracking: string): number | null {
    const e = this.agg.get(tracking);
    return e ? e.labelCents + e.adjustmentCents : null;
  }

  get size(): number {
    return this.agg.size;
  }

  /** Every aggregated (tracking, entry), seed ⊕ uploads. */
  aggregateEntries(): IterableIterator<[string, RevenueEntry]> {
    return this.agg.entries();
  }

  // --- Uploads-only view (the REVER dashboard) -------------------------------
  // Scoped to the breakdowns actually uploaded, so the REVER view reflects what
  // you dropped in — not the whole seed. Charged here is the uploaded amount.

  /** Uploads-only entries — powers the REVER unit-economics view. */
  uploadedEntries(): IterableIterator<[string, RevenueEntry]> {
    return this.uAgg.entries();
  }

  uploadedGet(tracking: string): RevenueEntry | undefined {
    return this.uAgg.get(tracking);
  }

  /** Distinct trackings across all uploaded breakdowns. */
  get uploadedSize(): number {
    return this.uAgg.size;
  }

  /**
   * Recompute the tracking-keyed aggregate from scratch: the seed with any
   * upload-supplied (merchant, period) sources removed, then every uploaded
   * breakdown folded in. Cheap relative to upload frequency (breakdowns are
   * monthly), so a full rebuild on each mutation keeps the logic obvious.
   */
  private rebuildAggregate(): void {
    const agg = new Map<string, RevenueEntry>();
    const shadowed = new Set<string>();
    for (const b of this.byId.values()) shadowed.add(provKey(b.merchant, b.period));

    if (this.seed) {
      for (const [, e] of this.seed.entries()) {
        // Keep only seed sources whose (merchant, period) no upload replaces,
        // then rebuild the entry's totals from what survives (per-source amounts
        // sum to the entry totals by construction).
        const keep = e.sources.filter((s) => !shadowed.has(provKey(s.merchant, s.period)));
        if (keep.length === e.sources.length) {
          mergeRevenueEntry(agg, { ...e, sources: [...e.sources] });
          continue;
        }
        if (keep.length === 0) continue; // fully shadowed
        mergeRevenueEntry(agg, {
          trackingNumber: e.trackingNumber,
          labelCents: keep.reduce((s, x) => s + x.labelCents, 0),
          adjustmentCents: keep.reduce((s, x) => s + x.adjustmentCents, 0),
          country: e.country,
          method: e.method,
          sources: keep.map((s) => ({ ...s })),
        });
      }
    }

    const uAgg = new Map<string, RevenueEntry>();
    for (const b of this.byId.values()) {
      for (const e of b.entries) {
        mergeRevenueEntry(agg, e);
        mergeRevenueEntry(uAgg, e);
      }
    }
    this.agg = agg;
    this.uAgg = uAgg;
  }
}
