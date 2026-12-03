// In-memory invoice store. Stands in for the app DB (Prisma) until the live DB is configured wires
// Postgres: same shape, same dup-guard, same reconcile-on-add. Merchant + method
// are resolved PER INVOICE (only this invoice's trackings) via an injected
// resolver — a static map in CSV/demo mode, a live process_info fetch in DB mode.

import { readdir, readFile, writeFile, unlink, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { reconcileInvoice, summarize, type InvoiceSummary } from "./reconcile.js";
import { assertNotDuplicate } from "./dedupe.js";
import type { RateCard } from "./rates.js";
import type { AuditResult, ChargeClass, InvoiceCharge, ShipmentMeta } from "./types.js";
import type { InvoiceParseResult } from "./ingest/source.js";

export type MetaResolver = (trackings: string[]) => Promise<Map<string, ShipmentMeta>> | Map<string, ShipmentMeta>;

/**
 * Picks the rate card for an invoice's carrier. Return undefined to fall back
 * to the store's default card (the company-DB / demo card). Lets one store
 * audit invoices from many carriers, each against its own uploaded card.
 */
export type RateCardResolver = (carrierId: string | undefined) => RateCard | undefined;

export interface AddOptions {
  carrier?: string; // carrier profile id (generic mode); undefined => default card
  sourceName?: string; // original filename, for display
}

/** One tracking's UPS transport audit folded across every invoice (see auditIndex). */
export interface TrackingAudit {
  billedNetCents: number; // audited transport net (FRT only)
  totalChargesCents: number; // every charge line (transport + fuel + aduanas + label + surcharges + other)
  expectedCents: number | null;
  merchant: string | null;
  method: string | null;
  originIso2: string | null;
  destinationIso2: string | null;
  billedWeightKg: number | null;
  invoiceIds: string[];
}

export interface StoredInvoice {
  id: string;
  carrier?: string; // carrier profile id; absent => default (UPS / company DB) card
  sourceName?: string; // original uploaded filename
  invoiceNumber: string;
  invoiceDate: string | null;
  sourceFormat: string;
  lineCount: number;
  reconciled: boolean; // PDF parse-reconciliation guard
  uploadedAt: string;
  results: AuditResult[];
  charges: InvoiceCharge[]; // every charge line (all classes), for per-tracking detail
  summary: InvoiceSummary;
}

export const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** YYYY-MM bucket for an invoice — invoiceDate first, uploadedAt fallback (matches the sidebar). */
export function invMonthKey(i: StoredInvoice): string {
  const m = String(i.invoiceDate || i.uploadedAt || "").match(/(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : "0000-00";
}
/** YYYY bucket for an invoice — same date source as invMonthKey, coarser grain. */
export function invYearKey(i: StoredInvoice): string {
  const m = String(i.invoiceDate || i.uploadedAt || "").match(/(\d{4})/);
  return m ? `${m[1]}` : "0000";
}

export class InvoiceStore {
  private readonly byId = new Map<string, StoredInvoice>();
  private seq = 0;

  constructor(
    private readonly rateCard: RateCard,
    private readonly resolveMeta: MetaResolver,
    private readonly now: () => string = () => new Date().toISOString(),
    // When set, invoices persist as <persistDir>/<id>.json and are reloaded on
    // restart (so the team sees previously uploaded invoices). The reconciled
    // results are self-contained — no DB needed to restore them.
    private readonly persistDir?: string,
  ) {}

  private rateCardResolver: RateCardResolver | undefined;
  private toleranceResolver: ((carrierId: string | undefined) => number | undefined) | undefined;

  /** Per-carrier MATCH tolerance (cents); undefined => the global default. */
  setToleranceResolver(fn: ((carrierId: string | undefined) => number | undefined) | undefined): void {
    this.toleranceResolver = fn;
  }
  private metaResolverOverride: MetaResolver | undefined;

  /** Install a per-carrier rate-card resolver (generic multi-carrier mode). */
  setRateCardResolver(fn: RateCardResolver | undefined): void {
    this.rateCardResolver = fn;
  }

  /** Swap the merchant/method resolver at runtime (e.g. after connecting a DB from the UI). */
  setMetaResolver(fn: MetaResolver | undefined): void {
    this.metaResolverOverride = fn;
  }

  /** The rate card an invoice of this carrier is audited against. */
  rateCardFor(carrierId: string | undefined): RateCard {
    return this.rateCardResolver?.(carrierId) ?? this.rateCard;
  }

  private tol(carrierId: string | undefined): [] | [number] {
    const t = this.toleranceResolver?.(carrierId);
    return t === undefined ? [] : [t];
  }

  private meta(trackings: string[]): Promise<Map<string, ShipmentMeta>> | Map<string, ShipmentMeta> {
    return (this.metaResolverOverride ?? this.resolveMeta)(trackings);
  }

  /** Filename for an invoice id (ids are invoice numbers / no-number-N; sanitize anyway). */
  private fileFor(id: string): string {
    return join(this.persistDir!, `${id.replace(/[^\w.-]/g, "_")}.json`);
  }

  /** Reload persisted invoices from disk. Call once at startup. Returns the count. */
  async restore(): Promise<number> {
    if (!this.persistDir) return 0;
    await mkdir(this.persistDir, { recursive: true });
    const files = (await readdir(this.persistDir)).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      try {
        const inv = JSON.parse(await readFile(join(this.persistDir, f), "utf8")) as StoredInvoice;
        // Recompute rather than trust the persisted summary blob: InvoiceSummary
        // has grown fields over time (e.g. totalUnderchargeCents), and a file
        // written by an older version of the app won't have them, silently
        // producing `undefined` (-> "NaN.NaN" once formatted) downstream.
        if (inv?.id) this.byId.set(inv.id, { ...inv, summary: summarize(inv.results) });
      } catch {
        /* skip a corrupt file rather than fail startup */
      }
    }
    // Avoid no-number-N id collisions with restored invoices.
    this.seq = [...this.byId.keys()].reduce((m, id) => {
      const n = /^no-number-(\d+)$/.exec(id);
      return n ? Math.max(m, Number(n[1])) : m;
    }, 0);
    return this.byId.size;
  }

  /** Reconcile + store a parsed invoice. Throws DuplicateInvoiceError on re-upload. */
  async add(parsed: InvoiceParseResult, opts: AddOptions = {}): Promise<StoredInvoice> {
    const invoiceNumber = parsed.invoiceNumber ?? `no-number-${++this.seq}`;
    assertNotDuplicate(
      invoiceNumber,
      [...this.byId.values()].map((i) => ({ invoiceNumber: i.invoiceNumber, importedAt: i.uploadedAt })),
    );

    const trackings = [...new Set(parsed.charges.map((c) => c.trackingNumber))];
    const meta = await this.meta(trackings);

    const results = reconcileInvoice(parsed.charges, meta, this.rateCardFor(opts.carrier), ...this.tol(opts.carrier));
    const stored: StoredInvoice = {
      id: invoiceNumber,
      ...(opts.carrier ? { carrier: opts.carrier } : {}),
      ...(opts.sourceName ? { sourceName: opts.sourceName } : {}),
      invoiceNumber,
      invoiceDate: parsed.invoiceDate,
      sourceFormat: parsed.sourceFormat,
      lineCount: parsed.charges.length,
      reconciled: parsed.reconciled ?? true,
      uploadedAt: this.now(),
      results,
      charges: parsed.charges,
      summary: summarize(results),
    };
    this.byId.set(stored.id, stored);
    if (this.persistDir) {
      await mkdir(this.persistDir, { recursive: true });
      await writeFile(this.fileFor(stored.id), JSON.stringify(stored));
    }
    return stored;
  }

  list(): Array<Omit<StoredInvoice, "results" | "charges">> {
    return [...this.byId.values()]
      .map(({ results: _r, charges: _c, ...rest }) => rest)
      .sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
  }

  /** Every real (non-rollup) stored invoice, full data — for cross-invoice analytics. */
  allInvoices(): StoredInvoice[] {
    return [...this.byId.values()];
  }

  /**
   * Per-tracking UPS transport audit, folded across EVERY stored invoice — the
   * join the REVER (breakdown) view uses to answer "what did UPS bill / what
   * should it have billed for this tracking". `billedNetCents` sums across every
   * appearance (a re-bill legitimately appears twice); `expectedCents` is the
   * single-shipment contract price (not summed), taken from the first priced
   * appearance. `invoiceIds` lists every invoice the tracking shows up in.
   */
  auditIndex(): Map<string, TrackingAudit> {
    const idx = new Map<string, TrackingAudit>();
    for (const inv of this.byId.values()) {
      for (const r of inv.results) {
        let e = idx.get(r.trackingNumber);
        if (!e) {
          e = {
            billedNetCents: 0, totalChargesCents: 0, expectedCents: r.expectedCents,
            merchant: r.merchant, method: r.method,
            originIso2: r.originIso2, destinationIso2: r.destinationIso2,
            billedWeightKg: r.billedWeightKg, invoiceIds: [],
          };
          idx.set(r.trackingNumber, e);
        }
        e.billedNetCents += r.billedNetCents;
        if (e.expectedCents === null && r.expectedCents !== null) e.expectedCents = r.expectedCents;
        if (!e.merchant && r.merchant) e.merchant = r.merchant;
        if (!e.invoiceIds.includes(inv.id)) e.invoiceIds.push(inv.id);
      }
      // Same tracking's OTHER charge lines (fuel, aduanas, label, surcharges,
      // other) -- this invoice's own trackings are already in idx from the
      // results loop just above, so every lookup here hits.
      for (const c of inv.charges) {
        const e = idx.get(c.trackingNumber);
        if (e) e.totalChargesCents += c.amountNetCents;
      }
    }
    return idx;
  }

  get(id: string): StoredInvoice | undefined {
    // "month:YYYY-MM" / "year:YYYY" are virtual invoices aggregating every real
    // invoice in that period, so all the per-invoice endpoints work on them unchanged.
    if (id.startsWith("month:")) return this.getMonth(id.slice("month:".length));
    if (id.startsWith("year:")) return this.getYear(id.slice("year:".length));
    if (id.startsWith("carrier:")) return this.getCarrier(id.slice("carrier:".length));
    return this.byId.get(id);
  }

  /**
   * Synthesize a StoredInvoice combining every invoice in a YYYY-MM month.
   * Each invoice's already-reconciled results/charges are concatenated (a
   * tracking billed in two invoices legitimately appears twice) and re-summarized.
   */
  getMonth(ym: string): StoredInvoice | undefined {
    const invs = [...this.byId.values()].filter((i) => invMonthKey(i) === ym);
    if (invs.length === 0) return undefined;
    const m = ym.match(/^(\d{4})-(\d{2})$/);
    const label = m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : ym;
    return this.aggregateRollup(`month:${ym}`, label, invs);
  }

  /** Same idea as getMonth, but bucketed by calendar year (coarser rollup). */
  getYear(y: string): StoredInvoice | undefined {
    const invs = [...this.byId.values()].filter((i) => invYearKey(i) === y);
    if (invs.length === 0) return undefined;
    return this.aggregateRollup(`year:${y}`, y, invs);
  }

  /** Every invoice of one carrier profile ("default" = invoices with no carrier), as one virtual invoice. */
  getCarrier(carrierId: string): StoredInvoice | undefined {
    const invs = [...this.byId.values()].filter((i) => (i.carrier ?? "default") === carrierId);
    if (invs.length === 0) return undefined;
    const agg = this.aggregateRollup(`carrier:${carrierId}`, carrierId, invs);
    return carrierId === "default" ? agg : { ...agg, carrier: carrierId };
  }

  /** Shared aggregation behind getMonth/getYear: concat results+charges, re-summarize. */
  private aggregateRollup(id: string, label: string, invs: StoredInvoice[]): StoredInvoice {
    const results = invs.flatMap((i) => i.results);
    const charges = invs.flatMap((i) => i.charges);
    return {
      id,
      invoiceNumber: label,
      invoiceDate: null,
      sourceFormat: `${invs.length} invoice${invs.length === 1 ? "" : "s"}`,
      lineCount: charges.length,
      reconciled: invs.every((i) => i.reconciled),
      uploadedAt: invs.map((i) => i.uploadedAt).sort().at(-1) ?? "",
      results,
      charges,
      summary: summarize(results),
    };
  }

  /**
   * Global tracking search across ALL stored invoices. Matches a tracking
   * exactly (case-insensitive) or, for queries >= 4 chars, as a substring — so a
   * partial tail like "1234" finds every tracking ending in it. Returns one hit
   * per (invoice, tracking) coincidence, newest invoice first.
   */
  searchTracking(query: string): Array<{
    invoiceId: string;
    invoiceNumber: string;
    invoiceDate: string | null;
    uploadedAt: string;
    tracking: string;
    result: AuditResult | undefined;
    charges: InvoiceCharge[];
  }> {
    const q = query.trim().toUpperCase();
    if (!q) return [];
    const substr = q.length >= 4; // shorter queries must match a whole tracking
    const hit = (t: string) => (substr ? t.toUpperCase().includes(q) : t.toUpperCase() === q);
    const out: ReturnType<InvoiceStore["searchTracking"]> = [];
    for (const inv of this.byId.values()) {
      // A tracking can appear in results and/or raw charge lines; collect once.
      const matched = new Set<string>();
      for (const r of inv.results) if (hit(r.trackingNumber)) matched.add(r.trackingNumber);
      for (const c of inv.charges) if (hit(c.trackingNumber)) matched.add(c.trackingNumber);
      for (const t of matched) {
        out.push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          invoiceDate: inv.invoiceDate,
          uploadedAt: inv.uploadedAt,
          tracking: t,
          result: inv.results.find((r) => r.trackingNumber === t),
          charges: inv.charges.filter((c) => c.trackingNumber === t),
        });
      }
    }
    out.sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
    return out;
  }

  delete(id: string): boolean {
    const existed = this.byId.delete(id);
    if (existed && this.persistDir) unlink(this.fileFor(id)).catch(() => {});
    return existed;
  }

  /**
   * Re-run reconciliation for an already-stored invoice against the CURRENT
   * rate card + a fresh merchant/method lookup, and persist the refreshed
   * result. Needed because `add()` reconciles once at upload time — an
   * invoice's expected/delta/classification otherwise stay frozen at whatever
   * the rate card was when it was uploaded, even after the rate card is
   * corrected and the app restarted. Returns undefined if the id doesn't exist.
   */
  async reaudit(id: string): Promise<StoredInvoice | undefined> {
    const inv = this.byId.get(id);
    if (!inv) return undefined;
    const trackings = [...new Set(inv.charges.map((c) => c.trackingNumber))];
    const meta = await this.meta(trackings);
    const results = reconcileInvoice(inv.charges, meta, this.rateCardFor(inv.carrier), ...this.tol(inv.carrier));
    const updated: StoredInvoice = { ...inv, results, summary: summarize(results) };
    this.byId.set(id, updated);
    if (this.persistDir) await writeFile(this.fileFor(id), JSON.stringify(updated));
    return updated;
  }

  /**
   * Apply a charge classifier to the stored charge lines and re-audit the
   * invoices it changed. `classify` returns the class a line should have, or
   * null to leave it as it is. Returns how many lines and invoices changed.
   */
  async reclassify(classify: (c: InvoiceCharge) => ChargeClass | null): Promise<{ lines: number; invoices: string[] }> {
    let lines = 0;
    const invoices: string[] = [];
    for (const inv of [...this.byId.values()]) {
      let changed = 0;
      const charges = inv.charges.map((c) => {
        const cls = classify(c);
        if (!cls || cls === c.chargeClass) return c;
        changed++;
        return { ...c, chargeClass: cls };
      });
      if (changed === 0) continue;
      this.byId.set(inv.id, { ...inv, charges });
      await this.reaudit(inv.id);
      lines += changed;
      invoices.push(inv.id);
    }
    return { lines, invoices };
  }

  /** Re-audit every stored invoice (see `reaudit`). Returns per-invoice before/after overcharge totals. */
  async reauditAll(): Promise<Array<{ id: string; beforeOverchargeCents: number; afterOverchargeCents: number }>> {
    const out: Array<{ id: string; beforeOverchargeCents: number; afterOverchargeCents: number }> = [];
    for (const id of [...this.byId.keys()]) {
      const before = this.byId.get(id)!.summary.totalOverchargeCents;
      const updated = await this.reaudit(id);
      out.push({ id, beforeOverchargeCents: before, afterOverchargeCents: updated!.summary.totalOverchargeCents });
    }
    return out;
  }
}
