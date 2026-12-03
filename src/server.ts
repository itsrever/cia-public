// HTTP API + static dashboard. Reference data (rate card + process_info) is
// loaded once at startup from CSVs (env-overridable); the live DB connector
// swaps in behind the same RateCard / merchant-map shape. Invoices live
// in an in-memory InvoiceStore (PrismaInvoiceStore drop-in later).

import express from "express";
import multer from "multer";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseInvoice } from "./ingest/source.js";
import { parseBreakdown } from "./ingest/breakdown.js";
import { buildRateCard } from "./rates.js";
import { InvoiceStore } from "./store.js";
import { BreakdownStore, DuplicateBreakdownError } from "./breakdownStore.js";
import { byMerchant, byRoute, groupCsv, trackingCsv, routeKey, totalChargesByTrackingMap } from "./report.js";
import { isNoDiscount, isAccountMismatch } from "./reconcile.js";
import { computeAnalytics } from "./analytics.js";
import { computeChargeAnalytics, splitCharges, chargeCategory, type ChargeSplit } from "./chargeAnalytics.js";
import { computeUnitEconomicsAnalytics, type MarginTotals } from "./unitEconomicsAnalytics.js";
import { computeRateLookup, computeRateLookupByDestination, rateLookupByDestinationCsv } from "./rateLookup.js";
import { auditWorkbookBuffer } from "./export.js";
import { centsToEuroString } from "./normalize.js";
import { loadRateCard, loadMerchantMap } from "./load.js";
import { dbConfigured, createPoolFromEnv, loadRateCardFromDb, fetchMerchantMapFromDb, loadRevenueFromDb } from "./db.js";
import { RevenueStore, type RevenueEntry, type RevenueLookup } from "./revenue.js";
import { DuplicateInvoiceError } from "./dedupe.js";
import type { MetaResolver, StoredInvoice } from "./store.js";
import type { RateCard } from "./rates.js";
import type { AuditResult, InvoiceCharge } from "./types.js";
import { CarrierRegistry } from "./generic/carriers.js";
import { DbConnection } from "./generic/connection.js";
import { registerGenericRoutes, invoiceParseOptions } from "./generic/routes.js";
import { parseAnyInvoice } from "./generic/parseAny.js";
import { ChargeTypeRegistry } from "./generic/chargeTypes.js";
import { timingSafeEqual } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Optional deep link to an internal back-office page for a shipment: the
// tracking's process_id is appended. Set BACKOFFICE_BASE privately in .env;
// unset => no link is shown.
const backofficeBase = () => process.env.BACKOFFICE_BASE ?? "";

/** Everything createApp needs. Built from the environment by boot(); tests inject their own. */
export interface AppDeps {
  store: InvoiceStore;
  rateCard: RateCard;
  // UPS's standard published TIER1 rate card -- a benchmark reference next to
  // rateCard (our negotiated INTERNAL rate) in the rate-lookup tool. Empty
  // (never null) when the DB isn't configured or the load fails, so lookups
  // just return null rather than needing a presence check at every call site.
  tier1RateCard: RateCard;
  // Live "what we charged" lookup: the BreakdownStore aggregate in prod, or a
  // plain RevenueStore in tests. Endpoints only need the RevenueLookup surface.
  revenue: RevenueLookup;
  // The uploadable breakdown store (present in prod; tests may omit it).
  breakdowns?: BreakdownStore;
  revenueSource: string;
  mode: string;
  // Generic multi-carrier layer (carrier profiles + user-connected DB). Optional
  // so tests can omit them; createApp builds in-memory ones when absent.
  carriers?: CarrierRegistry;
  connection?: DbConnection;
  defaultCarrierName?: string;
  // Charge dictionary (user/LLM-taught charge classes). Optional: in-memory when absent.
  chargeTypes?: ChargeTypeRegistry;
}

/** Build the app's dependencies from the environment (DB or CSV demo). Call once at startup. */
export async function boot(): Promise<AppDeps> {
  const RATES_CSV = process.env.RATES_CSV ?? join(ROOT, "examples/demo-rates.csv");
  const PI_CSV = process.env.PROCESS_INFO_CSV ?? join(ROOT, "examples/demo-process-info.csv");
  // Live DB mode when the company DB is configured; otherwise the CSV demo (so
  // the app runs with zero infra). Both expose the same RateCard + MetaResolver.
  let rateCard: RateCard;
  let tier1RateCard: RateCard = buildRateCard([]); // benchmark-only; empty is a fine default
  let resolveMeta: MetaResolver;
  let mode: string;
  let dbRevenue: RevenueStore | undefined; // populated from the DB table when present

  if (dbConfigured()) {
    const pool = createPoolFromEnv();
    // An idle-client error (e.g. VPN drop) emits 'error' on the pool; without a
    // handler Node crashes the process. Log and keep serving.
    pool.on("error", (e) => console.error("[db] pool error (ignored):", e.message));
    try {
      rateCard = await loadRateCardFromDb(pool);
      resolveMeta = (trackings) => fetchMerchantMapFromDb(pool, trackings);
      mode = "live-db";
    } catch (e) {
      console.error("[db] rate-card load failed:", (e as Error).message);
      rateCard = buildRateCard([]);
      resolveMeta = () => new Map();
      mode = "live-db (DB unreachable — check VPN, then restart)";
    }
    // TIER1 (UPS's standard published rate) is a benchmark next to our
    // negotiated INTERNAL card, not core to the app -- failures here never
    // block boot, just leave the benchmark column blank.
    try {
      tier1RateCard = await loadRateCardFromDb(pool, "TIER1");
    } catch (e) {
      console.error("[db] TIER1 rate-card load failed (benchmark column will be blank):", (e as Error).message);
    }
    // Revenue table is optional — load it if present (falls back to JSON below).
    try {
      const r = await loadRevenueFromDb(pool);
      if (r.size > 0) dbRevenue = r;
    } catch (e) {
      console.error("[db] revenue table not loaded (using file fallback):", (e as Error).message);
    }
  } else {
    rateCard = (() => {
      try {
        return loadRateCard(RATES_CSV);
      } catch {
        return buildRateCard([]);
      }
    })();
    const demoMap = (() => {
      try {
        return loadMerchantMap(PI_CSV);
      } catch {
        return new Map();
      }
    })();
    resolveMeta = () => demoMap;
    mode = "csv-demo";
  }
  // Uploaded invoices persist to disk (so the team sees them after a restart).
  const INVOICES_DIR = process.env.INVOICES_DIR ?? join(ROOT, "data", "invoices");
  const store = new InvoiceStore(rateCard, resolveMeta, undefined, INVOICES_DIR);
  const restored = await store.restore();
  if (restored > 0) console.log(`[store] restored ${restored} invoice(s) from ${INVOICES_DIR}`);

  // Revenue side of unit economics ("what we charged the merchant"), keyed by
  // tracking. The SEED is the DB table (the revenue table (`REVENUE_TABLE`)) or the ingested
  // file (scripts/ingest-revenue.ts); uploaded breakdowns then layer on top,
  // shadowing any (merchant, period) they re-supply so nothing double-counts.
  const REVENUE_JSON = process.env.REVENUE_JSON ?? join(ROOT, "data", "revenue.json");
  const seedRevenue = dbRevenue ?? RevenueStore.fromFile(REVENUE_JSON);
  const seedSource = dbRevenue ? "db" : "file";
  const BREAKDOWNS_DIR = process.env.BREAKDOWNS_DIR ?? join(ROOT, "data", "breakdowns");
  const breakdowns = new BreakdownStore(seedRevenue, undefined, BREAKDOWNS_DIR);
  const restoredB = await breakdowns.restore();
  if (restoredB > 0) console.log(`[breakdowns] restored ${restoredB} breakdown(s) from ${BREAKDOWNS_DIR}`);
  const revenueSource = restoredB > 0 ? `uploads+${seedSource}` : seedSource;

  // Generic layer: carrier profiles (each with its own rate card) + a DB the
  // user connects from the UI. Invoices uploaded with carrier=<id> audit
  // against that carrier's card; the connected DB's metadata query (when set)
  // enriches merchant/method for every invoice, falling back to the env one.
  const carriers = new CarrierRegistry(process.env.CARRIERS_DIR ?? join(ROOT, "data", "carriers"));
  const nCarriers = await carriers.restore();
  if (nCarriers > 0) console.log(`[carriers] restored ${nCarriers} carrier profile(s)`);
  const connection = new DbConnection(process.env.CONNECTION_FILE ?? join(ROOT, "data", "connection.json"));
  if (await connection.restore()) {
    const st = await connection.test();
    console.log(`[connection] ${st.connected ? "connected" : `configured but not reachable (${st.error ?? "?"})`}`);
  }
  wireGeneric(store, carriers, connection, resolveMeta);
  const chargeTypes = new ChargeTypeRegistry(process.env.CHARGE_TYPES_FILE ?? join(ROOT, "data", "charge-types.json"));
  const nTypes = await chargeTypes.restore();
  if (nTypes > 0) console.log(`[charge-types] loaded ${nTypes} charge rule(s)`);

  return { chargeTypes, store, rateCard, tier1RateCard, revenue: breakdowns, breakdowns, revenueSource, mode, carriers, connection, defaultCarrierName: process.env.DEFAULT_CARRIER_NAME ?? "UPS (company DB)" };
}

/** Route per-carrier rate cards + tolerance and the user-connected metadata query into the store. */
function wireGeneric(store: InvoiceStore, carriers: CarrierRegistry, connection: DbConnection, fallbackMeta?: MetaResolver): void {
  store.setRateCardResolver((id) => carriers.rateCardFor(id));
  store.setToleranceResolver((id) => (id ? carriers.get(id)?.toleranceCents : undefined));
  if (fallbackMeta) {
    store.setMetaResolver(async (trackings) => {
      const base = await fallbackMeta(trackings);
      if (!connection.hasMetaQuery) return base;
      try {
        const extra = await connection.resolveMeta(trackings);
        // Connected DB wins where it knows the tracking; env/demo source fills the rest.
        return new Map([...base, ...extra]);
      } catch (e) {
        console.error("[connection] metadata query failed (using fallback):", (e as Error).message);
        return base;
      }
    });
  }
}

const eur = (c: number) => centsToEuroString(c);

// --- Derived-metric helpers (shared across the endpoints) --------------------
// isNoDiscount lives in report.ts (it's also used there, per-group).

/** Count of distinct trackings UPS reweighed (billed a heavier weight than we declared). */
const reweighCount = (charges: InvoiceCharge[]): number =>
  new Set(
    charges
      .filter((ch) => ch.chargeClass === "FRT" && ch.declaredWeightKg != null && ch.billedWeightKg != null && ch.billedWeightKg > (ch.declaredWeightKg ?? 0) + 0.01)
      .map((ch) => ch.trackingNumber),
  ).size;

/** Trackings carrying a nonzero charge in the given cost-breakdown category (rates/fuel/aduanas/label/surcharges/other) — for the "Cost breakdown" chart's click-through. */
const trackingsWithChargeCategory = (charges: InvoiceCharge[], category: string): Set<string> => {
  const set = new Set<string>();
  for (const c of charges) {
    if (c.amountNetCents !== 0 && chargeCategory(c) === category) set.add(c.trackingNumber);
  }
  return set;
};

// kg filter matches the SAME ceiling-bucket rule computeRateLookup(ByDestination)
// uses (Math.ceil(billedWeightKg)) -- so a Rate Lookup row's click-through shows
// exactly the shipments that contributed to that row's sampleCount.
const matchesKgBucket = (r: AuditResult, kg: number): boolean => r.billedWeightKg != null && Math.ceil(r.billedWeightKg) === kg;

// Shared by /trackings, /by-merchant, /by-route and /export.csv -- the same
// filter shape everywhere (classification, merchant, route, method, kg,
// noDiscount, chargeCategory) so an export always matches the view the user
// was just looking at, not the whole invoice.
// noDiscount: "1" = only no-discount trackings; "0" = explicitly exclude them
// (e.g. the Overcharge breakdown's "other overcharge" slice); unset = no filter.
function filterAuditResults(inv: StoredInvoice, req: express.Request): AuditResult[] {
  const classification = req.query.classification as string | undefined;
  const merchant = req.query.merchant as string | undefined;
  const route = req.query.route as string | undefined;
  const method = req.query.method as string | undefined;
  const kg = req.query.kg !== undefined ? Math.floor(Number(req.query.kg)) : undefined;
  const noDiscount = req.query.noDiscount as string | undefined;
  // Same tri-state as noDiscount: "1" = only account-mismatched, "0" = explicitly
  // exclude them (the Account compliance breakdown's "other overcharge" slice).
  const accountMismatch = req.query.accountMismatch as string | undefined;
  const chargeCategoryParam = req.query.chargeCategory as string | undefined;
  const categoryTrackings = chargeCategoryParam ? trackingsWithChargeCategory(inv.charges, chargeCategoryParam) : undefined;
  return inv.results
    .filter((r) => !classification || r.classification === classification)
    .filter((r) => !merchant || (r.merchant ?? "UNMAPPED_MERCHANT") === merchant)
    .filter((r) => !route || routeKey(r) === route)
    .filter((r) => !method || r.method === method)
    .filter((r) => kg === undefined || matchesKgBucket(r, kg))
    .filter((r) => noDiscount !== "1" || isNoDiscount(r))
    .filter((r) => noDiscount !== "0" || !isNoDiscount(r))
    .filter((r) => accountMismatch !== "1" || isAccountMismatch(r))
    .filter((r) => accountMismatch !== "0" || !isAccountMismatch(r))
    .filter((r) => !categoryTrackings || categoryTrackings.has(r.trackingNumber));
}

/** Revenue provenance rows (which merchant/period charged this tracking), formatted for the API. */
const revenueSourceViews = (rev: RevenueEntry | undefined) =>
  rev ? rev.sources.map((s) => ({ merchant: s.merchant, period: s.period, label: eur(s.labelCents), adjustment: s.adjustmentCents ? eur(s.adjustmentCents) : null })) : [];

/**
 * Optional login for the whole app (pages and API): set CIA_BASIC_AUTH=user:password.
 * Unset => no login, so only run it somewhere private (localhost, VPN, behind an
 * authenticating proxy). Use HTTPS in front of it: Basic auth sends the password
 * with every request. /api/health stays open for uptime checks.
 */
export function basicAuthFromEnv(): express.RequestHandler | null {
  const raw = process.env.CIA_BASIC_AUTH?.trim();
  if (!raw) return null;
  if (!raw.includes(":") || raw.endsWith(":")) throw new Error("CIA_BASIC_AUTH must be user:password");
  const expected = Buffer.from(raw);
  return (req, res, next) => {
    if (req.path === "/api/health") return next();
    const header = req.headers.authorization ?? "";
    const given = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64") : Buffer.alloc(0);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.setHeader("WWW-Authenticate", 'Basic realm="CIA", charset="UTF-8"');
    res.status(401).send("Authentication required");
  };
}

export function createApp(deps: AppDeps): express.Express {
  const { store, rateCard, tier1RateCard, revenue, breakdowns, revenueSource, mode } = deps;
  const carriers = deps.carriers ?? new CarrierRegistry();
  const connection = deps.connection ?? new DbConnection();
  wireGeneric(store, carriers, connection); // rate-card + tolerance routing (meta routing is set by boot())
  const app = express();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
  const auth = basicAuthFromEnv();
  if (auth) app.use(auth);
  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(join(ROOT, "public")));
  app.use("/vendor/flag-icons", express.static(join(ROOT, "node_modules/flag-icons")));

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true, mode, rateLanes: rateCard.laneCount,
      revenueTrackings: revenue.size, revenueSource,
      breakdownCount: breakdowns?.breakdownCount ?? 0,
    });
  });

  app.post("/api/invoices/upload", upload.single("file"), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "no file uploaded (field 'file')" });
    // Optional multipart fields: carrier (profile id), parser (auto|ups|generic),
    // mapping (JSON {field: "Column"}), layout (lines|shipments).
    const carrier = req.body?.carrier && req.body.carrier !== "default" ? String(req.body.carrier) : undefined;
    if (carrier && !carriers.get(carrier)) return res.status(400).json({ error: `unknown carrier "${carrier}" — create it first` });
    try {
      const { parsed, parser, generic } = await parseAnyInvoice(req.file.buffer, req.file.originalname, invoiceParseOptions(req.body ?? {}));
      const stored = await store.add(parsed, { ...(carrier ? { carrier } : {}), sourceName: req.file.originalname });
      res.json({ ...summaryView(store, stored.id), parser, warnings: generic?.warnings ?? [], ...(generic ? { mapping: generic.mapping, layout: generic.layout } : {}) });
    } catch (e) {
      if (e instanceof DuplicateInvoiceError) return res.status(409).json({ error: e.message });
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.get("/api/invoices", (_req, res) => res.json(store.list()));

  registerGenericRoutes(app, { store, carriers, connection, defaultRateCard: rateCard, defaultCarrierName: deps.defaultCarrierName ?? "Default (company DB)", ...(deps.chargeTypes ? { chargeTypes: deps.chargeTypes } : {}) });

  // === REVER audit (breakdown side) =========================================
  // The mirror of the UPS audit: upload REVER's monthly merchant breakdowns
  // ("what we charged"), joined by tracking to ALL uploaded UPS invoices ("what
  // UPS billed") and the rate card ("what UPS should have billed") → unit
  // economics. Revenue for the UPS view (the `charged`/`margin` columns) draws
  // from the same uploaded breakdowns, so the two views cross-reference.

  const requireBreakdowns = (res: express.Response): BreakdownStore | null => {
    if (!breakdowns) {
      res.status(503).json({ error: "breakdown uploads are not configured on this server" });
      return null;
    }
    return breakdowns;
  };

  /** Merchant + period from the upload form, falling back to the filename. */
  const deriveProvenance = (originalName: string, body: Record<string, unknown>) => {
    const base = String(originalName || "").replace(/\.(xlsx|xlsm)$/i, "");
    let merchant = String(body.merchant ?? "").trim();
    let period = String(body.period ?? "").trim();
    const customer = String(body.customer ?? "").trim() || null;
    if (!merchant || !period) {
      const m = base.match(/^(.*?)[\s_-]+((?:M\s*)?\d{4}[-_]?\d{2}.*)$/);
      if (m) {
        if (!merchant) merchant = m[1]!.trim();
        if (!period) period = m[2]!.trim();
      }
    }
    return { merchant: merchant || base || "unknown-merchant", period: period || "unspecified", customer };
  };

  const breakdownView = (b: { id: string; merchant: string; period: string; customer: string | null; trackingCount: number; lineCount: number; labelCents: number; adjustmentCents: number; uploadedAt: string }) => ({
    id: b.id,
    merchant: b.merchant,
    period: b.period,
    customer: b.customer,
    trackingCount: b.trackingCount,
    lineCount: b.lineCount,
    label: eur(b.labelCents),
    adjustment: eur(b.adjustmentCents),
    charged: eur(b.labelCents + b.adjustmentCents),
    uploadedAt: b.uploadedAt,
  });

  app.post("/api/breakdowns/upload", upload.single("file"), async (req, res) => {
    const bs = requireBreakdowns(res);
    if (!bs) return;
    if (!req.file) return res.status(400).json({ error: "no file uploaded (field 'file')" });
    const prov = deriveProvenance(req.file.originalname, req.body ?? {});
    const tmp = join(tmpdir(), `cia-bd-${Date.now()}-${req.file.originalname}`);
    try {
      await writeFile(tmp, req.file.buffer);
      const parsed = await parseBreakdown(tmp, prov);
      const stored = await bs.add(parsed, prov);
      res.json(breakdownView(stored));
    } catch (e) {
      if (e instanceof DuplicateBreakdownError) return res.status(409).json({ error: e.message });
      res.status(400).json({ error: (e as Error).message });
    } finally {
      await unlink(tmp).catch(() => {});
    }
  });

  app.get("/api/breakdowns", (_req, res) => {
    const bs = requireBreakdowns(res);
    if (!bs) return;
    res.json(bs.list().map(breakdownView));
  });

  app.delete("/api/breakdowns/:id", (req, res) => {
    const bs = requireBreakdowns(res);
    if (!bs) return;
    res.json({ deleted: bs.delete(req.params.id) });
  });

  // Unit economics across EVERY uploaded breakdown: revenue (what we charged)
  // vs UPS cost (billed across all invoices) → margin, plus a per-merchant P&L.
  // "covered" = the tracking also appears in an uploaded UPS invoice; margin is
  // computed only there. Uncovered revenue (no UPS invoice yet) is reported apart.
  app.get("/api/breakdowns/unit-economics", (_req, res) => {
    const bs = requireBreakdowns(res);
    if (!bs) return;
    const audit = store.auditIndex();
    // "cost"/margin stay defined against the audited transport net (billedNetCents,
    // FRT only) -- unchanged. "totalCharges" is shown ALONGSIDE it (every charge
    // line: transport + fuel + aduanas + label + surcharges + other) so it's
    // visible that margin here doesn't account for non-transport UPS charges,
    // without silently redefining what "Margin" already means to anyone using it.
    interface M { revenue: number; cost: number; totalCharges: number; count: number; covered: number; below: number; overcharge: number; uncoveredRevenue: number }
    const per = new Map<string, M>();
    let revenueC = 0, costC = 0, totalChargesC = 0, covered = 0, uncovered = 0, below = 0, overchargeOnCovered = 0, uncoveredRevenueC = 0;
    for (const [t, e] of bs.uploadedEntries()) {
      const key = e.sources[0]?.merchant ?? audit.get(t)?.merchant ?? "UNKNOWN_MERCHANT";
      let m = per.get(key);
      if (!m) { m = { revenue: 0, cost: 0, totalCharges: 0, count: 0, covered: 0, below: 0, overcharge: 0, uncoveredRevenue: 0 }; per.set(key, m); }
      m.count++;
      const charged = e.labelCents + e.adjustmentCents;
      const a = audit.get(t);
      if (!a) { uncovered++; uncoveredRevenueC += charged; m.uncoveredRevenue += charged; continue; }
      covered++; m.covered++;
      revenueC += charged; costC += a.billedNetCents; totalChargesC += a.totalChargesCents;
      m.revenue += charged; m.cost += a.billedNetCents; m.totalCharges += a.totalChargesCents;
      if (charged - a.billedNetCents < 0) { below++; m.below++; }
      if (a.expectedCents != null) { const d = a.billedNetCents - a.expectedCents; if (d > 0) { overchargeOnCovered += d; m.overcharge += d; } }
    }
    const byMerchant = [...per.entries()]
      .map(([key, m]) => ({
        key, count: m.count, covered: m.covered, below: m.below,
        revenue: eur(m.revenue), cost: eur(m.cost), totalCharges: eur(m.totalCharges),
        margin: eur(m.revenue - m.cost), marginCents: m.revenue - m.cost,
        marginPct: m.revenue > 0 ? Math.round(((m.revenue - m.cost) / m.revenue) * 100) : null,
        overcharge: eur(m.overcharge), uncoveredRevenue: eur(m.uncoveredRevenue),
      }))
      .sort((a, b) => a.marginCents - b.marginCents); // loss-makers first
    res.json({
      breakdownCount: bs.breakdownCount,
      trackingCount: bs.uploadedSize,
      covered, uncovered, belowCost: below,
      coveredRevenue: eur(revenueC),
      uncoveredRevenue: eur(uncoveredRevenueC),
      totalRevenue: eur(revenueC + uncoveredRevenueC),
      totalCost: eur(costC),
      totalCharges: eur(totalChargesC),
      totalMargin: eur(revenueC - costC), // over covered trackings (both sides known)
      marginPct: revenueC > 0 ? Math.round(((revenueC - costC) / revenueC) * 100) : null,
      marginLostToOvercharge: eur(overchargeOnCovered),
      byMerchant,
    });
  });

  // Level 2 (REVER): one row per breakdown tracking — charged vs UPS billed vs
  // rate card → margin. Filterable by merchant; loss-makers first, uncovered last.
  app.get("/api/breakdowns/trackings", (req, res) => {
    const bs = requireBreakdowns(res);
    if (!bs) return;
    const merchant = req.query.merchant as string | undefined;
    const limit = Math.max(1, Math.floor(Number(req.query.limit)) || 1000);
    const audit = store.auditIndex();
    const all: Array<{ sortKey: number; row: Record<string, unknown> }> = [];
    for (const [t, e] of bs.uploadedEntries()) {
      const mkey = e.sources[0]?.merchant ?? audit.get(t)?.merchant ?? "UNKNOWN_MERCHANT";
      if (merchant && mkey !== merchant) continue;
      const charged = e.labelCents + e.adjustmentCents;
      const a = audit.get(t);
      const billed = a ? a.billedNetCents : null;
      const expected = a ? a.expectedCents : null;
      const marginCents = billed === null ? null : charged - billed;
      const marginVsExpectedCents = expected == null ? null : charged - expected;
      all.push({
        sortKey: marginCents === null ? Infinity : marginCents, // covered losses first, uncovered last
        row: {
          tracking: t,
          merchant: mkey,
          method: e.method ?? a?.method ?? null,
          charged: eur(charged),
          billed: billed === null ? null : eur(billed),
          totalCharges: a ? eur(a.totalChargesCents) : null,
          expected: expected == null ? null : eur(expected),
          margin: marginCents === null ? null : eur(marginCents),
          marginVsExpected: marginVsExpectedCents === null ? null : eur(marginVsExpectedCents),
          marginPct: charged !== 0 && marginCents !== null ? Math.round((marginCents / charged) * 100) : null,
          covered: a !== undefined,
        },
      });
    }
    all.sort((x, y) => x.sortKey - y.sortKey);
    res.json({ total: all.length, rows: all.slice(0, limit).map((x) => x.row) });
  });

  // Level 3 (REVER): one breakdown tracking's unit economics + every UPS invoice
  // it appears in, and its revenue provenance.
  app.get("/api/breakdowns/tracking/:tracking", (req, res) => {
    const bs = requireBreakdowns(res);
    if (!bs) return;
    const tracking = req.params.tracking;
    const rev = bs.uploadedGet(tracking);
    if (!rev) return res.status(404).json({ error: "tracking not found in any breakdown" });
    const charged = rev.labelCents + rev.adjustmentCents;
    const a = store.auditIndex().get(tracking);
    const billed = a ? a.billedNetCents : null;
    const expected = a ? a.expectedCents : null;
    const marginCents = billed === null ? null : charged - billed;
    const marginVsExpectedCents = expected == null ? null : charged - expected;
    const invoices = store.searchTracking(tracking).map((h) => ({
      invoiceId: h.invoiceId,
      invoiceNumber: h.invoiceNumber,
      invoiceDate: h.invoiceDate,
      billed: h.result ? eur(h.result.billedNetCents) : null,
      expected: h.result?.expectedCents == null ? null : eur(h.result.expectedCents),
      delta: h.result?.deltaCents == null ? null : eur(h.result.deltaCents),
      classification: h.result?.classification ?? null,
    }));
    res.json({
      tracking,
      merchant: rev.sources[0]?.merchant ?? a?.merchant ?? null,
      country: rev.country,
      method: rev.method ?? a?.method ?? null,
      covered: a !== undefined,
      charged: eur(charged),
      chargedLabel: eur(rev.labelCents),
      chargedAdjustment: rev.adjustmentCents ? eur(rev.adjustmentCents) : null,
      billed: billed === null ? null : eur(billed),
      totalCharges: a ? eur(a.totalChargesCents) : null,
      expected: expected == null ? null : eur(expected),
      margin: marginCents === null ? null : eur(marginCents),
      marginVsExpected: marginVsExpectedCents === null ? null : eur(marginVsExpectedCents),
      marginPct: charged !== 0 && marginCents !== null ? Math.round((marginCents / charged) * 100) : null,
      revenueSources: revenueSourceViews(rev),
      invoices,
    });
  });

  // Cross-invoice analytics: trends by month/year, per-invoice totals, and
  // concentration by merchant/route — aggregated across EVERY stored invoice.
  app.get("/api/analytics", (_req, res) => {
    const a = computeAnalytics(store.allInvoices());
    const s = a.overall;
    const period = (p: (typeof a.byMonth)[number]) => ({
      key: p.key,
      label: p.label,
      invoiceCount: p.invoiceCount,
      trackingCount: p.trackingCount,
      noDiscount: p.noDiscountCount,
      billed: eur(p.billedCents),
      totalCharges: eur(p.totalChargesCents),
      expected: eur(p.expectedCents),
      overcharge: eur(p.overchargeCents),
      overchargeCents: p.overchargeCents,
      undercharge: eur(p.underchargeCents),
      underchargeCents: p.underchargeCents,
    });
    const group = (g: (typeof a.byMerchant)[number]) => ({
      key: g.key,
      trackings: g.trackingCount,
      overcharged: g.overchargeCount,
      undercharged: g.underchargeCount,
      noDiscount: g.noDiscountCount,
      billed: eur(g.billedCents),
      totalCharges: eur(g.totalChargesCents),
      expected: eur(g.expectedCents),
      overcharge: eur(g.overchargeCents),
      overchargeCents: g.overchargeCents,
      undercharge: eur(g.underchargeCents),
      underchargeCents: g.underchargeCents,
    });
    res.json({
      invoiceCount: a.invoiceCount,
      overall: {
        trackingCount: s.trackingCount,
        byClassification: s.byClassification,
        totalBilled: eur(s.totalBilledCents),
        totalCharges: eur(a.overallTotalChargesCents),
        totalExpected: eur(s.totalExpectedCents),
        totalOvercharge: eur(s.totalOverchargeCents),
        totalOverchargeCents: s.totalOverchargeCents,
        totalUndercharge: eur(s.totalUnderchargeCents),
        totalUnderchargeCents: s.totalUnderchargeCents,
        totalCustoms: eur(s.totalCustomsCents),
        noDiscount: s.noDiscountCount,
      },
      byMonth: a.byMonth.map(period),
      byYear: a.byYear.map(period),
      byInvoice: a.byInvoice.map((i) => ({
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        invoiceDate: i.invoiceDate,
        trackingCount: i.trackingCount,
        noDiscount: i.noDiscountCount,
        billed: eur(i.billedCents),
        totalCharges: eur(i.totalChargesCents),
        expected: eur(i.expectedCents),
        overcharge: eur(i.overchargeCents),
        overchargeCents: i.overchargeCents,
        undercharge: eur(i.underchargeCents),
        underchargeCents: i.underchargeCents,
      })),
      byMerchant: a.byMerchant.map(group),
      byRoute: a.byRoute.map(group),
    });
  });

  // Charge-TYPE cost breakdown — rates (transport) vs fuel surcharge vs aduanas
  // (customs duty + import VAT) vs other — per invoice, per month, and per
  // route, plus routes where a category is present on some shipments of the
  // route but not others (a billing-consistency signal, not a price audit).
  app.get("/api/charge-analytics", (_req, res) => {
    const a = computeChargeAnalytics(store.allInvoices());
    res.json({
      overall: chargeSplitView(a.overall),
      byInvoice: a.byInvoice.map((i) => ({
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        invoiceDate: i.invoiceDate,
        trackingCount: i.trackingCount,
        ...chargeSplitView(i),
      })),
      byMonth: a.byMonth.map((p) => ({
        key: p.key,
        label: p.label,
        invoiceCount: p.invoiceCount,
        ...chargeSplitView(p),
      })),
      byRoute: a.byRoute.map((r) => ({
        key: r.key,
        trackingCount: r.trackingCount,
        presence: r.presence,
        ...chargeSplitView(r),
      })),
      inconsistentRoutes: a.inconsistentRoutes,
    });
  });

  // Unit economics, cross-invoice: revenue (charged to merchant) vs UPS cost ->
  // margin, by UPS-invoice month/year, by route, and by merchant. Distinct from
  // the per-invoice /unit-economics endpoint above (merchant-only, one invoice).
  app.get("/api/unit-economics-analytics", (_req, res) => {
    const a = computeUnitEconomicsAnalytics(store.allInvoices(), revenue);
    const view = (t: MarginTotals) => ({
      key: t.key,
      trackingCount: t.trackingCount,
      covered: t.covered,
      uncovered: t.uncovered,
      belowCost: t.belowCost,
      revenue: eur(t.revenueCents),
      revenueCents: t.revenueCents,
      cost: eur(t.costCents),
      costCents: t.costCents,
      margin: eur(t.marginCents),
      marginCents: t.marginCents,
      marginPct: t.revenueCents !== 0 ? Math.round((t.marginCents / t.revenueCents) * 100) : null,
    });
    res.json({
      overall: view(a.overall),
      byMonth: a.byMonth.map((p) => ({ ...view(p), label: p.label, invoiceCount: p.invoiceCount })),
      byYear: a.byYear.map((p) => ({ ...view(p), label: p.label, invoiceCount: p.invoiceCount })),
      byRoute: a.byRoute.map(view),
      byMerchant: a.byMerchant.map(view),
    });
  });

  // Rate lookup for one route+method: contracted rate card price per kg (1..maxKg)
  // vs the MODE (most frequent exact billed amount) actually observed on real
  // shipments -- "is there a consistent de-facto rate, and does it match contract".
  // Shared by the global tool (every invoice) and the per-invoice/month/year one
  // below (scoped to just that invoice's -- or rollup's -- own results).
  const rateLookupView = (result: ReturnType<typeof computeRateLookup>) => ({
    origin: result.origin,
    destination: result.destination,
    method: result.method,
    tiers: result.tiers.map((t) => ({
      kg: t.kg,
      contracted: t.contractedCents === null ? null : eur(t.contractedCents),
      contractedCents: t.contractedCents,
      tier1: t.tier1Cents === null ? null : eur(t.tier1Cents),
      tier1Cents: t.tier1Cents,
      sampleCount: t.sampleCount,
      mode: t.modeCents === null ? null : eur(t.modeCents),
      modeCents: t.modeCents,
      modeCount: t.modeCount,
      modePct: t.modePct,
      min: t.minCents === null ? null : eur(t.minCents),
      max: t.maxCents === null ? null : eur(t.maxCents),
      median: t.medianCents === null ? null : eur(t.medianCents),
      delta: t.deltaCents === null ? null : eur(t.deltaCents),
      deltaCents: t.deltaCents,
      fullCost: t.avgFullCostCents === null ? null : eur(t.avgFullCostCents),
      fullCostCents: t.avgFullCostCents,
      breakdown: chargeSplitView(t.breakdown),
    })),
  });
  const parseRateLookupQuery = (req: express.Request, res: express.Response): { origin: string; destination: string; method: string; maxKg: number } | null => {
    const origin = String(req.query.origin ?? "").trim().toUpperCase();
    const destination = String(req.query.destination ?? "").trim().toUpperCase();
    const method = String(req.query.method ?? "DROP_OFF_POINT").trim();
    const maxKg = Math.max(1, Math.min(50, Math.floor(Number(req.query.maxKg)) || 5));
    if (!/^[A-Z]{2}$/.test(origin) || !/^[A-Z]{2}$/.test(destination)) {
      res.status(400).json({ error: "origin and destination must be 2-letter ISO country codes" });
      return null;
    }
    return { origin, destination, method, maxKg };
  };

  app.get("/api/rate-lookup", (req, res) => {
    const q = parseRateLookupQuery(req, res);
    if (!q) return;
    const allInvoices = store.allInvoices();
    const allResults = allInvoices.flatMap((i) => i.results);
    const allCharges = allInvoices.flatMap((i) => i.charges);
    res.json(rateLookupView(computeRateLookup(allResults, allCharges, rateCard, tier1RateCard, q.origin, q.destination, q.method, q.maxKg)));
  });

  // Same lookup, scoped to one invoice -- or a month:/year: rollup, via the
  // same store.get() special-casing every other /api/invoices/:id endpoint uses.
  app.get("/api/invoices/:id/rate-lookup", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const q = parseRateLookupQuery(req, res);
    if (!q) return;
    res.json(rateLookupView(computeRateLookup(inv.results, inv.charges, rateCard, tier1RateCard, q.origin, q.destination, q.method, q.maxKg)));
  });

  // Same idea, but for "what do we pay coming INTO this destination, from
  // EVERY origin" at a single kg (default 1) -- no origin required. Rows are
  // origins instead of kg tiers; same contracted/tier1/mode/breakdown shape.
  const rateLookupByDestinationView = (result: ReturnType<typeof computeRateLookupByDestination>) => ({
    destination: result.destination,
    method: result.method,
    kg: result.kg,
    origins: result.origins.map((o) => ({
      origin: o.origin,
      contracted: o.contractedCents === null ? null : eur(o.contractedCents),
      contractedCents: o.contractedCents,
      tier1: o.tier1Cents === null ? null : eur(o.tier1Cents),
      tier1Cents: o.tier1Cents,
      sampleCount: o.sampleCount,
      mode: o.modeCents === null ? null : eur(o.modeCents),
      modeCents: o.modeCents,
      modeCount: o.modeCount,
      modePct: o.modePct,
      min: o.minCents === null ? null : eur(o.minCents),
      max: o.maxCents === null ? null : eur(o.maxCents),
      median: o.medianCents === null ? null : eur(o.medianCents),
      delta: o.deltaCents === null ? null : eur(o.deltaCents),
      deltaCents: o.deltaCents,
      fullCost: o.avgFullCostCents === null ? null : eur(o.avgFullCostCents),
      fullCostCents: o.avgFullCostCents,
      breakdown: chargeSplitView(o.breakdown),
    })),
  });
  const parseDestinationLookupQuery = (req: express.Request, res: express.Response): { destination: string; method: string; kg: number } | null => {
    const destination = String(req.query.destination ?? "").trim().toUpperCase();
    const method = String(req.query.method ?? "DROP_OFF_POINT").trim();
    const kg = Math.max(1, Math.min(50, Math.floor(Number(req.query.kg)) || 1));
    if (!/^[A-Z]{2}$/.test(destination)) {
      res.status(400).json({ error: "destination must be a 2-letter ISO country code" });
      return null;
    }
    return { destination, method, kg };
  };

  app.get("/api/rate-lookup-by-destination", (req, res) => {
    const q = parseDestinationLookupQuery(req, res);
    if (!q) return;
    const allInvoices = store.allInvoices();
    const allResults = allInvoices.flatMap((i) => i.results);
    const allCharges = allInvoices.flatMap((i) => i.charges);
    res.json(rateLookupByDestinationView(computeRateLookupByDestination(allResults, allCharges, rateCard, tier1RateCard, q.destination, q.method, q.kg)));
  });

  app.get("/api/invoices/:id/rate-lookup-by-destination", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const q = parseDestinationLookupQuery(req, res);
    if (!q) return;
    res.json(rateLookupByDestinationView(computeRateLookupByDestination(inv.results, inv.charges, rateCard, tier1RateCard, q.destination, q.method, q.kg)));
  });

  app.get("/api/rate-lookup-by-destination.csv", (req, res) => {
    const q = parseDestinationLookupQuery(req, res);
    if (!q) return;
    const allInvoices = store.allInvoices();
    const result = computeRateLookupByDestination(allInvoices.flatMap((i) => i.results), allInvoices.flatMap((i) => i.charges), rateCard, tier1RateCard, q.destination, q.method, q.kg);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="rate-lookup-${result.destination}-kg${result.kg}.csv"`);
    res.send(rateLookupByDestinationCsv(result));
  });

  app.get("/api/invoices/:id/rate-lookup-by-destination.csv", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const q = parseDestinationLookupQuery(req, res);
    if (!q) return;
    const result = computeRateLookupByDestination(inv.results, inv.charges, rateCard, tier1RateCard, q.destination, q.method, q.kg);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${inv.id.replace(/[^\w.-]/g, "_")}-rate-lookup-${result.destination}-kg${result.kg}.csv"`);
    res.send(rateLookupByDestinationCsv(result));
  });

  // Global tracking search: every invoice a tracking appears in (across all
  // uploads), plus the revenue breakdowns that charged it. One flat "appearance"
  // per (invoice, tracking) coincidence.
  app.get("/api/search", (req, res) => {
    const q = String(req.query.tracking ?? req.query.q ?? "").trim();
    if (q.length < 4) return res.status(400).json({ error: "enter at least 4 characters of a tracking number" });
    const hits = store.searchTracking(q);
    const appearances = hits.map((h) => {
      const r = h.result;
      const totalCents = h.charges.reduce((s, c) => s + c.amountNetCents, 0);
      const chargedCents = revenue.chargedCents(h.tracking);
      return {
        tracking: h.tracking,
        invoiceId: h.invoiceId,
        invoiceNumber: h.invoiceNumber,
        invoiceDate: h.invoiceDate,
        classification: r?.classification ?? null,
        merchant: r?.merchant ?? null,
        route: r ? routeKey(r) : null,
        method: r?.method ?? null,
        kg: r?.billedWeightKg ?? null,
        billed: r ? eur(r.billedNetCents) : eur(totalCents),
        expected: r?.expectedCents == null ? null : eur(r.expectedCents),
        delta: r?.deltaCents == null ? null : eur(r.deltaCents),
        lineCount: h.charges.length,
        charged: chargedCents === null ? null : eur(chargedCents),
      };
    });
    // Distinct matched trackings + their revenue provenance (which breakdowns).
    const trackings = [...new Set(hits.map((h) => h.tracking))].map((t) => {
      const rev = revenue.get(t);
      return {
        tracking: t,
        invoiceCount: appearances.filter((a) => a.tracking === t).length,
        charged: rev ? eur(rev.labelCents + rev.adjustmentCents) : null,
        revenueSources: revenueSourceViews(rev),
      };
    });
    res.json({ query: q, trackingCount: trackings.length, appearanceCount: appearances.length, appearances, trackings });
  });

  app.get("/api/invoices/:id/summary", (req, res) => {
    const view = summaryView(store, req.params.id);
    if (!view) return res.status(404).json({ error: "not found" });
    res.json(view);
  });

  // Synthetic "AI insights": headline + findings + chart data, derived from the audit.
  app.get("/api/invoices/:id/insights", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const s = inv.summary;
    const c = s.byClassification;
    const priced = c.OVERCHARGE + c.MATCH + c.UNDERCHARGE;
    const pct = s.totalBilledCents > 0 ? (s.totalOverchargeCents / s.totalBilledCents) * 100 : 0;
    const matchPct = priced > 0 ? (c.MATCH / priced) * 100 : 0;
    const topRoutes = byRoute(inv.results).filter((g) => g.overchargeCents > 0).slice(0, 6);
    const topMerchants = byMerchant(inv.results).filter((g) => g.overchargeCents > 0).slice(0, 6);
    const noDiscount = inv.results.filter(isNoDiscount).length;
    const reweigh = reweighCount(inv.charges);

    const findings: Array<{ type: string; text: string }> = [];
    findings.push({ type: "issue", text: `€${eur(s.totalOverchargeCents)} overbilled across ${c.OVERCHARGE} shipments — ${pct.toFixed(1)}% of audited transport spend.` });
    if (noDiscount > 0) findings.push({ type: "issue", text: `${noDiscount} shipments billed with €0 tier discount — your negotiated discount likely wasn't applied.` });
    if (reweigh > 0) findings.push({ type: "issue", text: `${reweigh} shipments were reweighed — UPS billed a heavier weight than you declared.` });
    if (topRoutes.length) findings.push({ type: "issue", text: `Overcharge concentrates on ${topRoutes.slice(0, 2).map((r) => `${r.key} (€${eur(r.overchargeCents)})`).join(" and ")}.` });
    if (topMerchants.length) findings.push({ type: "issue", text: `Most affected merchant: ${topMerchants[0]!.key} — €${eur(topMerchants[0]!.overchargeCents)} over ${topMerchants[0]!.overchargeCount} shipments.` });
    if (c.NO_CONTRACT_RATE > 0) findings.push({ type: "warn", text: `${c.NO_CONTRACT_RATE} shipments have no matching contract rate (unauditable — check rate-card coverage).` });
    if (c.MISSING_FIELDS > 0) findings.push({ type: "warn", text: `${c.MISSING_FIELDS} shipments missing data to price (method / process_info gaps).` });
    if (matchPct >= 20) findings.push({ type: "good", text: `${matchPct.toFixed(0)}% of priced shipments billed at contract (within tolerance).` });
    if (s.totalExpectedCents > s.totalBilledCents) findings.push({ type: "good", text: `Overall UPS billed €${eur(s.totalBilledCents)} vs €${eur(s.totalExpectedCents)} expected — under your rate card on most lanes.` });

    res.json({
      invoiceNumber: inv.invoiceNumber,
      totalOvercharge: eur(s.totalOverchargeCents),
      overchargeCount: c.OVERCHARGE,
      pctOverchargedSpend: pct.toFixed(1),
      trackingCount: s.trackingCount,
      classification: c,
      topRoutes: topRoutes.map((g) => ({ key: g.key, overcharge: eur(g.overchargeCents), overchargeCents: g.overchargeCents, count: g.overchargeCount })),
      topMerchants: topMerchants.map((g) => ({ key: g.key, overcharge: eur(g.overchargeCents), overchargeCents: g.overchargeCents, count: g.overchargeCount })),
      noDiscount,
      reweigh,
      findings,
    });
  });

  // POST /api/invoices/:id/ask lives in generic/routes.ts (Ask CIA, Anthropic SDK).

  app.get("/api/invoices/:id/by-merchant", (req, res) => sendGroups(store, req, res, req.params.id, "merchant"));
  app.get("/api/invoices/:id/by-route", (req, res) => sendGroups(store, req, res, req.params.id, "route"));

  // Unit economics: revenue (what we charged the merchant) vs UPS cost → margin,
  // overall + a per-merchant/per-route P&L. Only trackings present in the
  // breakdowns count. "cost" is the AUDITED transport net (billedNetCents, FRT
  // only, same number the rest of the audit uses); "totalCharges" is every
  // charge line UPS billed for that tracking (transport + fuel + aduanas +
  // label + surcharges + other) -- the true full cost of shipping it.
  app.get("/api/invoices/:id/unit-economics", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const totalChargesByTracking = totalChargesByTrackingMap(inv.charges);
    interface M { revenue: number; cost: number; totalCharges: number; count: number; covered: number; below: number; overcharge: number }
    const emptyM = (): M => ({ revenue: 0, cost: 0, totalCharges: 0, count: 0, covered: 0, below: 0, overcharge: 0 });
    const perMerchant = new Map<string, M>();
    const perRoute = new Map<string, M>();
    let revenueC = 0, costC = 0, totalChargesC = 0, covered = 0, uncovered = 0, below = 0, overchargeOnCovered = 0;
    for (const r of inv.results) {
      let mm = perMerchant.get(r.merchant ?? "UNMAPPED_MERCHANT");
      if (!mm) { mm = emptyM(); perMerchant.set(r.merchant ?? "UNMAPPED_MERCHANT", mm); }
      let rr = perRoute.get(routeKey(r));
      if (!rr) { rr = emptyM(); perRoute.set(routeKey(r), rr); }
      mm.count++; rr.count++;
      const charged = revenue.chargedCents(r.trackingNumber);
      if (charged === null) { uncovered++; continue; }
      const totalCharge = totalChargesByTracking.get(r.trackingNumber) ?? r.billedNetCents;
      const marginCents = charged - r.billedNetCents;
      covered++; revenueC += charged; costC += r.billedNetCents; totalChargesC += totalCharge;
      mm.covered++; mm.revenue += charged; mm.cost += r.billedNetCents; mm.totalCharges += totalCharge;
      rr.covered++; rr.revenue += charged; rr.cost += r.billedNetCents; rr.totalCharges += totalCharge;
      if (marginCents < 0) { below++; mm.below++; rr.below++; }
      if ((r.deltaCents ?? 0) > 0) { overchargeOnCovered += r.deltaCents!; mm.overcharge += r.deltaCents!; rr.overcharge += r.deltaCents!; }
    }
    const toGroup = (key: string, m: M) => ({
      key, count: m.count, covered: m.covered, below: m.below,
      revenue: eur(m.revenue), cost: eur(m.cost), totalCharges: eur(m.totalCharges),
      margin: eur(m.revenue - m.cost), marginCents: m.revenue - m.cost,
      marginPct: m.revenue > 0 ? Math.round(((m.revenue - m.cost) / m.revenue) * 100) : null,
      overcharge: eur(m.overcharge),
    });
    const byMerchant = [...perMerchant.entries()].filter(([, m]) => m.covered > 0).map(([k, m]) => toGroup(k, m)).sort((a, b) => a.marginCents - b.marginCents);
    const byRoute = [...perRoute.entries()].filter(([, m]) => m.covered > 0).map(([k, m]) => toGroup(k, m)).sort((a, b) => a.marginCents - b.marginCents);
    res.json({
      invoiceNumber: inv.invoiceNumber,
      trackingCount: inv.results.length,
      covered, uncovered, belowCost: below,
      totalRevenue: eur(revenueC), totalCost: eur(costC), totalCharges: eur(totalChargesC), totalMargin: eur(revenueC - costC),
      marginPct: revenueC > 0 ? Math.round(((revenueC - costC) / revenueC) * 100) : null,
      marginLostToOvercharge: eur(overchargeOnCovered),
      byMerchant, byRoute,
    });
  });

  // Level 2: trackings (UPS billed vs REVER expected), filterable by the thing
  // the user double-clicked (a classification and/or a merchant/route).
  app.get("/api/invoices/:id/trackings", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    // Cap the payload — an invoice month can hold ~100k trackings and the frontend
    // renders every row into one innerHTML string. Kept in delta-desc order so the
    // worst overcharges always survive the cut; full list is available via Export CSV.
    const limit = Math.max(1, Math.floor(Number(req.query.limit)) || 1000);

    const matched = filterAuditResults(inv, req)
      .sort((a, b) => (b.deltaCents ?? -Infinity) - (a.deltaCents ?? -Infinity));
    const rows = matched.slice(0, limit).map((r) => {
      const chargedCents = revenue.chargedCents(r.trackingNumber);
      const marginCents = chargedCents === null ? null : chargedCents - r.billedNetCents;
      return {
        tracking: r.trackingNumber,
        merchant: r.merchant,
        route: routeKey(r),
        method: r.method,
        service: r.service,
        kg: r.billedWeightKg,
        gross: eur(r.transportGrossCents ?? r.billedNetCents),
        billed: eur(r.billedNetCents),
        discount: eur(r.transportDiscountCents ?? 0),
        expected: r.expectedCents === null ? null : eur(r.expectedCents),
        delta: r.deltaCents === null ? null : eur(r.deltaCents),
        classification: r.classification,
        // unit economics (null when this tracking isn't in any breakdown)
        charged: chargedCents === null ? null : eur(chargedCents),
        margin: marginCents === null ? null : eur(marginCents),
        marginPct: chargedCents && chargedCents !== 0 && marginCents !== null ? Math.round((marginCents / chargedCents) * 100) : null,
      };
    });
    res.json({ total: matched.length, rows });
  });

  // Same shape, but across EVERY uploaded invoice -- for the global (header)
  // Rate Lookup tool's click-through, which has no single invoice to scope to
  // (unlike the per-invoice/month/year embedded copy, which reuses the endpoint above).
  app.get("/api/trackings", (req, res) => {
    const merchant = req.query.merchant as string | undefined;
    const route = req.query.route as string | undefined;
    const method = req.query.method as string | undefined;
    const kg = req.query.kg !== undefined ? Math.floor(Number(req.query.kg)) : undefined;
    const chargeCategoryParam = req.query.chargeCategory as string | undefined;
    const limit = Math.max(1, Math.floor(Number(req.query.limit)) || 1000);

    const allInvoices = store.allInvoices();
    const allResults = allInvoices.flatMap((i) => i.results);
    // Not invoice-scoped (a bare tracking number), same tradeoff computeChargeAnalytics
    // already accepts for its per-route presence counts -- a tracking number that
    // legitimately repeats across two invoices is rare enough not to matter here.
    const categoryTrackings = chargeCategoryParam
      ? trackingsWithChargeCategory(allInvoices.flatMap((i) => i.charges), chargeCategoryParam)
      : undefined;
    const matched = allResults
      .filter((r) => !merchant || (r.merchant ?? "UNMAPPED_MERCHANT") === merchant)
      .filter((r) => !route || routeKey(r) === route)
      .filter((r) => !method || r.method === method)
      .filter((r) => kg === undefined || matchesKgBucket(r, kg))
      .filter((r) => !categoryTrackings || categoryTrackings.has(r.trackingNumber))
      .sort((a, b) => (b.deltaCents ?? -Infinity) - (a.deltaCents ?? -Infinity));
    const rows = matched.slice(0, limit).map((r) => ({
      tracking: r.trackingNumber,
      merchant: r.merchant,
      route: routeKey(r),
      method: r.method,
      service: r.service,
      kg: r.billedWeightKg,
      billed: eur(r.billedNetCents),
      expected: r.expectedCents === null ? null : eur(r.expectedCents),
      delta: r.deltaCents === null ? null : eur(r.deltaCents),
      classification: r.classification,
    }));
    res.json({ total: matched.length, rows });
  });

  // Level 3: every charge line for one tracking (the full UPS breakdown), plus
  // the transport audit (UPS vs REVER) for that tracking.
  app.get("/api/invoices/:id/tracking/:tracking", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const tracking = req.params.tracking;
    const result = inv.results.find((r) => r.trackingNumber === tracking);
    const charges = inv.charges.filter((c) => c.trackingNumber === tracking);
    if (!result && charges.length === 0) return res.status(404).json({ error: "tracking not found" });

    const totalCents = charges.reduce((s, c) => s + c.amountNetCents, 0);
    const frt = charges.find((c) => c.chargeClass === "FRT");
    const billedKg = frt?.billedWeightKg ?? result?.billedWeightKg ?? null;
    const declaredKg = frt?.declaredWeightKg ?? null;
    const processId = result?.processId ?? null;
    const rev = revenue.get(tracking);
    const chargedCents = rev ? rev.labelCents + rev.adjustmentCents : null;
    const billedNet = result?.billedNetCents ?? null;
    const marginCents = chargedCents !== null && billedNet !== null ? chargedCents - billedNet : null;
    const marginVsExpectedCents = chargedCents !== null && result?.expectedCents != null ? chargedCents - result.expectedCents : null;
    res.json({
      tracking,
      merchant: result?.merchant ?? null,
      processId,
      backofficeUrl: processId && backofficeBase() ? `${backofficeBase()}${encodeURIComponent(processId)}` : null,
      route: result ? routeKey(result) : null,
      method: result?.method ?? null,
      service: result?.service ?? null,
      billedKg,
      declaredKg,
      reweighed: declaredKg != null && billedKg != null && billedKg > declaredKg + 0.01,
      classification: result?.classification ?? null,
      transportBilled: result ? eur(result.billedNetCents) : null,
      transportExpected: result?.expectedCents == null ? null : eur(result.expectedCents),
      transportDelta: result?.deltaCents == null ? null : eur(result.deltaCents),
      totalBilled: eur(totalCents),
      // unit economics
      charged: chargedCents === null ? null : eur(chargedCents),
      chargedLabel: rev ? eur(rev.labelCents) : null,
      chargedAdjustment: rev && rev.adjustmentCents ? eur(rev.adjustmentCents) : null,
      margin: marginCents === null ? null : eur(marginCents),
      marginVsExpected: marginVsExpectedCents === null ? null : eur(marginVsExpectedCents),
      marginPct: chargedCents && marginCents !== null ? Math.round((marginCents / chargedCents) * 100) : null,
      revenueSources: revenueSourceViews(rev),
      lines: charges.map((c) => ({
        description: c.description ?? c.chargeClass,
        chargeClass: c.chargeClass,
        gross: eur(c.grossCents ?? c.amountNetCents),
        discount: eur(c.discountCents ?? 0),
        billed: eur(c.amountNetCents),
        audited: c.chargeClass === "FRT",
      })),
    });
  });

  app.get("/api/invoices/:id/export.csv", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const level = String(req.query.level ?? "tracking");
    // Same filters as /trackings -- an export must match the (possibly filtered)
    // view the user was just looking at, not silently fall back to the whole invoice.
    const filtered = filterAuditResults(inv, req);
    const totalCharges = totalChargesByTrackingMap(inv.charges);
    const csv =
      level === "merchant" ? groupCsv(byMerchant(filtered, totalCharges))
      : level === "route" ? groupCsv(byRoute(filtered, totalCharges))
      : trackingCsv(filtered);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${inv.id.replace(/[^\w.-]/g, "_")}-${level}.csv"`);
    res.send(csv);
  });

  app.get("/api/invoices/:id/export.xlsx", async (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    const buf = await auditWorkbookBuffer(inv.results);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${inv.id.replace(/[^\w.-]/g, "_")}.xlsx"`);
    res.send(buf);
  });

  app.delete("/api/invoices/:id", (req, res) => {
    res.json({ deleted: store.delete(req.params.id) });
  });

  // Re-run reconciliation for an already-uploaded invoice against the CURRENT
  // rate card. Needed because `add()` reconciles once at upload time — after a
  // rate-card fix + restart, older invoices otherwise keep showing stale
  // expected/delta/classification until re-audited (or deleted + re-uploaded).
  app.post("/api/invoices/:id/reaudit", async (req, res) => {
    const updated = await store.reaudit(req.params.id);
    if (!updated) return res.status(404).json({ error: "not found" });
    res.json(summaryView(store, updated.id));
  });

  // Re-audit every stored invoice in one call. Returns each invoice's overcharge
  // total before/after so a rate-card fix's blast radius is visible at a glance.
  app.post("/api/reaudit-all", async (_req, res) => {
    const results = await store.reauditAll();
    res.json({ reaudited: results.length, results });
  });

  return app;
}

/** cents -> euro-string view of a ChargeSplit, shared by /api/charge-analytics and summaryView. */
// Field is "labelFee" (not "label") -- byMonth/byYear rows already use
// `label` for the period's display name (e.g. "March 2026"), and a spread of
// this view would silently clobber it.
function chargeSplitView(s: ChargeSplit) {
  return {
    rates: eur(s.ratesCents),
    ratesCents: s.ratesCents,
    fuel: eur(s.fuelCents),
    fuelCents: s.fuelCents,
    aduanas: eur(s.aduanasCents),
    aduanasCents: s.aduanasCents,
    labelFee: eur(s.labelCents),
    labelFeeCents: s.labelCents,
    surcharges: eur(s.surchargesCents),
    surchargesCents: s.surchargesCents,
    other: eur(s.otherCents),
    otherCents: s.otherCents,
    total: eur(s.totalCents),
    totalCents: s.totalCents,
  };
}

function summaryView(store: InvoiceStore, id: string) {
  const inv = store.get(id);
  if (!inv) return undefined;
  const s = inv.summary;
  return {
    id: inv.id,
    carrier: inv.carrier ?? null,
    sourceName: inv.sourceName ?? null,
    invoiceNumber: inv.invoiceNumber,
    invoiceDate: inv.invoiceDate,
    sourceFormat: inv.sourceFormat,
    lineCount: inv.lineCount,
    trackingCount: s.trackingCount,
    byClassification: s.byClassification,
    totalBilled: eur(s.totalBilledCents),
    totalExpected: eur(s.totalExpectedCents),
    totalOvercharge: eur(s.totalOverchargeCents),
    totalOverchargeCents: s.totalOverchargeCents,
    totalUndercharge: eur(s.totalUnderchargeCents),
    totalUnderchargeCents: s.totalUnderchargeCents,
    totalCustoms: eur(s.totalCustomsCents),
    customsCount: s.byClassification.CUSTOMS,
    noDiscount: inv.results.filter(isNoDiscount).length,
    accountMismatch: inv.results.filter(isAccountMismatch).length,
    chargeSplit: chargeSplitView(splitCharges(inv.charges)),
    overchargeSplit: {
      noDiscount: { amount: eur(s.overchargeNoDiscountCents), cents: s.overchargeNoDiscountCents, count: s.overchargeNoDiscountCount },
      other: { amount: eur(s.overchargeOtherCents), cents: s.overchargeOtherCents, count: s.overchargeOtherCount },
    },
    accountSplit: {
      mismatch: { amount: eur(s.overchargeAccountMismatchCents), cents: s.overchargeAccountMismatchCents, count: s.overchargeAccountMismatchCount },
      other: { amount: eur(s.overchargeAccountOtherCents), cents: s.overchargeAccountOtherCents, count: s.overchargeAccountOtherCount },
    },
  };
}

// Same filters as /trackings (classification, noDiscount, chargeCategory) -- lets
// a breakdown-chart click land on the grouped table first (route/merchant/service)
// rather than jumping straight to the flat per-tracking list.
function sendGroups(store: InvoiceStore, req: express.Request, res: express.Response, id: string, level: "merchant" | "route") {
  const inv = store.get(id);
  if (!inv) return res.status(404).json({ error: "not found" });
  const filtered = filterAuditResults(inv, req);
  const totalCharges = totalChargesByTrackingMap(inv.charges);
  const groups = level === "merchant" ? byMerchant(filtered, totalCharges) : byRoute(filtered, totalCharges);
  res.json(
    groups.map((g) => ({
      key: g.key,
      trackings: g.trackingCount,
      overcharged: g.overchargeCount,
      undercharged: g.underchargeCount,
      noDiscount: g.noDiscountCount,
      accountMismatch: g.accountMismatchCount,
      billed: eur(g.billedCents),
      totalCharges: eur(g.totalChargesCents),
      expected: eur(g.expectedCents),
      overcharge: eur(g.overchargeCents),
      overchargeCents: g.overchargeCents,
      undercharge: eur(g.underchargeCents),
      underchargeCents: g.underchargeCents,
      services: g.services,
    })),
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const deps = await boot();
  const port = Number(process.env.PORT ?? 3000);
  if (!process.env.CIA_BASIC_AUTH?.trim()) console.warn("[auth] no login configured (CIA_BASIC_AUTH unset): anyone who can reach this port can read and change everything. Keep it on a private network.");
  createApp(deps).listen(port, () => {
    console.log(`CIA dashboard on http://localhost:${port}  [${deps.mode}] (rate lanes: ${deps.rateCard.laneCount})`);
  });
}
