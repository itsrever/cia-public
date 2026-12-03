// HTTP API for the generic (any-carrier) workflow:
//
//   1. connect a database           /api/connection/*
//   2. create a carrier + rate card /api/carriers/*      (file upload or SQL import)
//   3. upload an invoice            /api/invoices/preview, /api/invoices/upload (carrier=…)
//   4. get the metrics              /api/invoices/:id/metrics, /api/invoices/:id/dispute.csv,
//                                   /api/metrics/carriers
//
// Mounted by createApp(); the existing UPS-specific endpoints are untouched.

import express from "express";
import multer from "multer";
import { centsToEuroString } from "../normalize.js";
import { invMonthKey, invYearKey, type InvoiceStore, type StoredInvoice } from "../store.js";
import { EPSILON_CENTS } from "../reconcile.js";
import type { RateCard } from "../rates.js";
import { CarrierRegistry } from "./carriers.js";
import { DbConnection, META_TEMPLATE, metaRowsToMap, rowsToGrid } from "./connection.js";
import { computeInvoiceMetrics, disputeCsv, carrierScorecard, type InvoiceMetrics } from "./metrics.js";
import { importRateCard, type PriceUnit, type RateCardFormat, type RateCardImportOptions } from "./rateCardImport.js";
import { parseAnyInvoice, type ParseAnyOptions, type ParserChoice } from "./parseAny.js";
import { readRawRows } from "./tabular.js";
import { auditSurcharges, discoverSurcharges, emptyAudit, importSurchargeSchedule, mergeAudits, describeRule, type SurchargeAudit, type SurchargeRule } from "./surcharges.js";
import { ChargeTypeRegistry, CHARGE_CLASSES, RECOGNISE_BATCH, recogniseCharges, unrecognisedCharges, type ChargeTypeRule } from "./chargeTypes.js";
import { setChargeClassifier } from "./invoiceImport.js";
import { askAssistant, aiConfigured, rulesForPrompt, ASSISTANT_MODEL, type AssistantSnapshot, type ChatTurn } from "./assistant.js";

export interface GenericDeps {
  store: InvoiceStore;
  carriers: CarrierRegistry;
  connection: DbConnection;
  defaultRateCard: RateCard;
  defaultCarrierName: string;
  chargeTypes?: ChargeTypeRegistry;
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

function jsonField<T>(v: unknown): T | undefined {
  if (v == null || v === "") return undefined;
  if (typeof v === "object") return v as T;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    throw new Error(`invalid JSON: ${String(v).slice(0, 80)}`);
  }
}

function rateOpts(body: Record<string, unknown>): RateCardImportOptions {
  const o: RateCardImportOptions = {};
  if (body.priceUnit) o.priceUnit = String(body.priceUnit) as PriceUnit;
  if (body.format) o.format = String(body.format) as RateCardFormat;
  const mapping = jsonField<RateCardImportOptions["mapping"]>(body.mapping);
  if (mapping) o.mapping = mapping;
  if (body.defaultOrigin) o.defaultOrigin = String(body.defaultOrigin);
  if (body.defaultService) o.defaultService = String(body.defaultService);
  if (body.carrierFilter) o.carrierFilter = String(body.carrierFilter);
  return o;
}

/** Multipart form fields -> parseAnyInvoice options (parser, mapping JSON, layout). */
export function invoiceParseOptions(body: Record<string, unknown>): ParseAnyOptions {
  const o: ParseAnyOptions = { parser: (body.parser as ParserChoice) || "auto" };
  const mapping = jsonField<ParseAnyOptions["mapping"]>(body.mapping);
  if (mapping) o.mapping = mapping;
  if (body.layout === "lines" || body.layout === "shipments") o.layout = body.layout;
  return o;
}

const fmt = (c: number | null | undefined) => (c == null ? null : centsToEuroString(c));

/** Add formatted money fields (`…Cents` -> `…`) next to every cents field, recursively. */
export function withMoney<T>(v: T): T {
  if (Array.isArray(v)) return v.map(withMoney) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = withMoney(val);
      // Never overwrite a real field (e.g. a "pending" list next to "pendingCents").
      if (k.endsWith("Cents") && (typeof val === "number" || val === null) && !(k.slice(0, -5) in (v as object))) out[k.slice(0, -5)] = fmt(val as number | null);
    }
    return out as T;
  }
  return v;
}

export function registerGenericRoutes(app: express.Express, deps: GenericDeps): void {
  const { store, carriers, connection, defaultRateCard, defaultCarrierName } = deps;
  const nameOf = (id: string) => (id === "default" ? defaultCarrierName : (carriers.get(id)?.name ?? id));
  const fail = (res: express.Response, e: unknown, code = 400) => res.status(code).json({ error: (e as Error).message });

  // ---- setup overview ---------------------------------------------------------
  app.get("/api/setup", (_req, res) => {
    res.json({
      connection: connection.status(),
      defaultCarrier: { id: "default", name: defaultCarrierName, lanes: defaultRateCard.laneCount, rates: defaultRateCard.rowCount },
      carriers: carriers.list().map((c) => carriers.view(c)),
      invoices: store.list().length,
      steps: {
        connection: connection.configured,
        carrier: carriers.list().some((c) => c.rateCard) || defaultRateCard.laneCount > 0,
        invoice: store.list().length > 0,
      },
    });
  });

  // ---- 1. database connection --------------------------------------------------
  app.get("/api/connection", (_req, res) => res.json({ ...connection.status(), metaTemplate: META_TEMPLATE }));
  app.put("/api/connection", async (req, res) => {
    try {
      const b = req.body ?? {};
      res.json(
        await connection.configure({
          kind: "postgres",
          ...(b.url ? { url: String(b.url) } : {}),
          ...(b.host ? { host: String(b.host) } : {}),
          ...(b.port ? { port: Number(b.port) } : {}),
          ...(b.database ? { database: String(b.database) } : {}),
          ...(b.user ? { user: String(b.user) } : {}),
          ...(b.password ? { password: String(b.password) } : {}),
          ...(b.ssl ? { ssl: b.ssl } : {}),
          ...(b.metaQuery ? { metaQuery: String(b.metaQuery) } : {}),
          ...(b.label ? { label: String(b.label) } : {}),
        }),
      );
    } catch (e) {
      fail(res, e);
    }
  });
  app.post("/api/connection/test", async (_req, res) => res.json(await connection.test()));
  app.delete("/api/connection", async (_req, res) => {
    await connection.disconnect();
    res.json({ disconnected: true });
  });
  app.get("/api/connection/tables", async (_req, res) => {
    try {
      res.json(await connection.tables());
    } catch (e) {
      fail(res, e);
    }
  });
  app.get("/api/connection/columns", async (req, res) => {
    try {
      res.json(await connection.columns(String(req.query.schema ?? "public"), String(req.query.table ?? "")));
    } catch (e) {
      fail(res, e);
    }
  });
  // Read-only preview of any SELECT (first 100 rows).
  app.post("/api/connection/query", async (req, res) => {
    try {
      const params = Array.isArray(req.body?.params) ? req.body.params : [];
      const r = await connection.query(String(req.body?.sql ?? ""), params, 100);
      res.json(r);
    } catch (e) {
      fail(res, e);
    }
  });
  // Save (and validate with sample trackings) the tracking -> merchant/method query.
  app.put("/api/connection/meta-query", async (req, res) => {
    try {
      const sql = req.body?.sql ? String(req.body.sql) : null;
      let preview: Array<{ tracking: string; merchant: string | null; method: string | null }> = [];
      if (sql) {
        const sample = Array.isArray(req.body?.sampleTrackings) ? req.body.sampleTrackings.map(String) : [];
        const r = await connection.query(sql, [sample], 20);
        preview = [...metaRowsToMap(r.fields, r.rows)].map(([tracking, m]) => ({ tracking, merchant: m.merchant, method: m.method }));
      }
      await connection.setMetaQuery(sql);
      res.json({ saved: true, enabled: connection.hasMetaQuery, preview });
    } catch (e) {
      fail(res, e);
    }
  });

  // ---- 2. carriers + rate cards -----------------------------------------------------
  app.get("/api/carriers", (_req, res) => {
    res.json([
      { id: "default", name: defaultCarrierName, builtin: true, rateCard: { stats: { lanes: defaultRateCard.laneCount, rows: defaultRateCard.rowCount } } },
      ...carriers.list().map((c) => carriers.view(c)),
    ]);
  });
  app.post("/api/carriers", async (req, res) => {
    try {
      res.status(201).json(carriers.view(await carriers.create(req.body ?? {})));
    } catch (e) {
      fail(res, e, /exists/.test((e as Error).message) ? 409 : 400);
    }
  });
  app.patch("/api/carriers/:id", async (req, res) => {
    try {
      res.json(carriers.view(await carriers.update(req.params.id, req.body ?? {})));
    } catch (e) {
      fail(res, e, 404);
    }
  });
  app.delete("/api/carriers/:id", async (req, res) => {
    res.json({ deleted: await carriers.remove(req.params.id) });
  });
  app.get("/api/carriers/:id", (req, res) => {
    const card = req.params.id === "default" ? defaultRateCard : carriers.rateCardFor(req.params.id);
    const p = carriers.get(req.params.id);
    if (!card && !p) return res.status(404).json({ error: "unknown carrier" });
    const lanes = (card?.lanes() ?? []).slice(0, Number(req.query.limit ?? 200));
    res.json({
      ...(p ? carriers.view(p) : { id: "default", name: defaultCarrierName, builtin: true }),
      lanes: lanes.map((l) => ({ ...l, tiers: l.tiers.map((t) => ({ kg: t.kg, cents: t.cents, price: fmt(t.cents) })) })),
      laneCount: card?.laneCount ?? 0,
    });
  });
  // Quote: what the contract says one shipment should cost.
  app.get("/api/carriers/:id/quote", (req, res) => {
    const card = req.params.id === "default" ? defaultRateCard : carriers.rateCardFor(req.params.id);
    if (!card) return res.status(404).json({ error: "carrier has no rate card" });
    const q = (k: string) => (req.query[k] ? String(req.query[k]).toUpperCase() : null);
    const kg = Number(req.query.kg);
    if (!Number.isFinite(kg) || kg <= 0) return res.status(400).json({ error: "kg must be a positive number" });
    const cents = card.rateForCents(q("origin"), q("destination"), q("service"), kg);
    res.json({ cents, price: fmt(cents), found: cents !== null });
  });

  const importFromFile = async (req: express.Request, res: express.Response, dryRun: boolean) => {
    if (!req.file) return res.status(400).json({ error: "no file uploaded (field 'file')" });
    if (!dryRun && !carriers.get(req.params.id!)) return res.status(404).json({ error: "unknown carrier" });
    try {
      const { rows } = await readRawRows(req.file.buffer, req.file.originalname);
      const imp = importRateCard(rows, rateOpts(req.body ?? {}));
      if (dryRun) return res.json(withMoney({ ...imp, rows: imp.rows.slice(0, 50).map((r) => ({ ...r, cents: r.logisticsCostCents })) }));
      const p = await carriers.setRateCard(req.params.id!, imp, req.file.originalname);
      res.json(carriers.view(p));
    } catch (e) {
      fail(res, e);
    }
  };
  app.post("/api/carriers/:id/rate-card/preview", upload.single("file"), (req, res) => importFromFile(req, res, true));
  app.post("/api/carriers/:id/rate-card", upload.single("file"), (req, res) => importFromFile(req, res, false));
  // Import (snapshot) a rate card from the connected DB with a SELECT.
  app.post("/api/carriers/:id/rate-card/from-db", async (req, res) => {
    if (!carriers.get(req.params.id)) return res.status(404).json({ error: "unknown carrier" });
    try {
      const sql = String(req.body?.sql ?? "");
      const params = Array.isArray(req.body?.params) ? req.body.params : [];
      const r = await connection.query(sql, params);
      const imp = importRateCard(rowsToGrid(r.fields, r.rows), rateOpts(req.body ?? {}));
      if (r.truncated) imp.warnings.push("Query returned more than 50,000 rows; the rest were ignored.");
      if (req.body?.dryRun) return res.json(withMoney({ ...imp, rows: imp.rows.slice(0, 50) }));
      res.json(carriers.view(await carriers.setRateCard(req.params.id, imp, `sql: ${sql.replace(/\s+/g, " ").slice(0, 200)}`)));
    } catch (e) {
      fail(res, e);
    }
  });

  // ---- 3. invoices (preview; upload lives in server.ts so it shares summaryView) ----
  app.post("/api/invoices/preview", upload.single("file"), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "no file uploaded (field 'file')" });
    try {
      const out = await parseAnyInvoice(req.file.buffer, req.file.originalname, invoiceParseOptions(req.body ?? {}));
      const p = out.parsed;
      const trackings = new Set(p.charges.map((c) => c.trackingNumber));
      const classes: Record<string, number> = {};
      for (const c of p.charges) classes[c.chargeClass] = (classes[c.chargeClass] ?? 0) + c.amountNetCents;
      res.json(
        withMoney({
          parser: out.parser,
          invoiceNumber: p.invoiceNumber,
          invoiceDate: p.invoiceDate,
          sourceFormat: p.sourceFormat,
          chargeLines: p.charges.length,
          shipments: trackings.size,
          totalCents: p.charges.reduce((a, c) => a + c.amountNetCents, 0),
          byChargeClass: Object.entries(classes).map(([chargeClass, cents]) => ({ chargeClass, cents })),
          duplicate: !!p.invoiceNumber && store.list().some((i) => i.invoiceNumber === p.invoiceNumber),
          ...(out.generic
            ? {
                layout: out.generic.layout,
                header: out.generic.header,
                mapping: out.generic.mapping,
                chargeColumns: out.generic.chargeColumns,
                currency: out.generic.currency,
                warnings: out.generic.warnings,
                sample: out.generic.sample,
              }
            : { warnings: [] }),
          sampleCharges: p.charges.slice(0, 8),
        }),
      );
    } catch (e) {
      fail(res, e);
    }
  });

  // ---- 4. extra charges (surcharges) ------------------------------------------------
  const carrierKey = (id: string) => (id === "default" ? undefined : id);
  const toleranceFor = (carrier: string | undefined) => (carrier ? carriers.get(carrier)?.toleranceCents : undefined) ?? EPSILON_CENTS;
  /** The real invoices behind an id (a single invoice, or a month/year/carrier rollup). */
  const underlying = (id: string): StoredInvoice[] => {
    const all = store.allInvoices();
    if (id.startsWith("month:")) return all.filter((i) => invMonthKey(i) === id.slice(6));
    if (id.startsWith("year:")) return all.filter((i) => invYearKey(i) === id.slice(5));
    if (id.startsWith("carrier:")) return all.filter((i) => (i.carrier ?? "default") === id.slice(8));
    const one = store.get(id);
    return one ? [one] : [];
  };
  const auditInvoices = (invs: StoredInvoice[]): SurchargeAudit =>
    invs.length === 0 ? emptyAudit() : mergeAudits(invs.map((i) => auditSurcharges(i, carriers.surchargesFor(i.carrier), toleranceFor(i.carrier))));
  const knownCarrier = (id: string) => id === "default" || !!carriers.get(id);

  // Agreed rules + every extra-charge type seen on this carrier's invoices (with a suggested basis).
  app.get("/api/carriers/:id/surcharges", (req, res) => {
    const id = req.params.id;
    if (!knownCarrier(id)) return res.status(404).json({ error: "unknown carrier" });
    const rules = carriers.surchargesFor(carrierKey(id));
    const invs = store.allInvoices().filter((i) => (i.carrier ?? "default") === id);
    const discovered = discoverSurcharges(invs.flatMap((i) => i.charges));
    const agreed = new Set(rules.flatMap((r) => [r.key, ...(r.aliases ?? [])]));
    const currency = carriers.get(id)?.currency ?? "EUR";
    res.json(withMoney({
      carrier: id,
      currency,
      rules: rules.map((r) => ({ ...r, description: describeRule(r, currency) })),
      discovered: discovered.map((d) => ({ ...d, agreed: agreed.has(d.key) })),
      pendingCount: discovered.filter((d) => !agreed.has(d.key) && d.suggestion.basis !== "pass_through").length,
    }));
  });
  app.put("/api/carriers/:id/surcharges", async (req, res) => {
    const id = req.params.id;
    if (!knownCarrier(id)) return res.status(404).json({ error: "unknown carrier" });
    try {
      const rules = Array.isArray(req.body?.rules) ? (req.body.rules as SurchargeRule[]) : [];
      const mode = req.body?.mode === "replace" ? "replace" : "merge";
      res.json({ rules: await carriers.setSurcharges(carrierKey(id), rules, mode) });
    } catch (e) {
      fail(res, e);
    }
  });
  app.delete("/api/carriers/:id/surcharges/:key", async (req, res) => {
    if (!knownCarrier(req.params.id)) return res.status(404).json({ error: "unknown carrier" });
    res.json({ rules: await carriers.removeSurcharge(carrierKey(req.params.id), req.params.key) });
  });
  // Import an extra-charge price list (CSV/XLSX). preview=1 parses without saving.
  app.post("/api/carriers/:id/surcharges/import", upload.single("file"), async (req, res) => {
    const id = req.params.id!;
    if (!knownCarrier(id)) return res.status(404).json({ error: "unknown carrier" });
    if (!req.file) return res.status(400).json({ error: "no file uploaded (field 'file')" });
    try {
      const { rows } = await readRawRows(req.file.buffer, req.file.originalname);
      const { rules, warnings } = importSurchargeSchedule(rows);
      const currency = carriers.get(id)?.currency ?? "EUR";
      if (String(req.body?.preview ?? "") === "1") return res.json({ rules: rules.map((r) => ({ ...r, description: describeRule(r, currency) })), warnings });
      res.json({ rules: await carriers.setSurcharges(carrierKey(id), rules, "merge"), imported: rules.length, warnings });
    } catch (e) {
      fail(res, e);
    }
  });
  app.get("/api/invoices/:id/surcharges", (req, res) => {
    const invs = underlying(req.params.id);
    if (!invs.length) return res.status(404).json({ error: "not found" });
    res.json(withMoney(auditInvoices(invs)));
  });

  // ---- 5. metrics ----------------------------------------------------------------
  const metricsFor = (id: string): InvoiceMetrics | undefined => {
    const inv = store.get(id);
    if (!inv) return undefined;
    const carrier = inv.carrier ?? (id.startsWith("carrier:") ? id.slice(8) : undefined);
    return computeInvoiceMetrics(inv, {
      rateCard: store.rateCardFor(carrier === "default" ? undefined : carrier),
      allInvoices: store.allInvoices(),
      surchargeAudit: auditInvoices(underlying(id)),
      ...(carrier && carriers.get(carrier) ? { currency: carriers.get(carrier)!.currency } : {}),
    });
  };
  app.get("/api/invoices/:id/metrics", (req, res) => {
    const m = metricsFor(req.params.id);
    if (!m) return res.status(404).json({ error: "not found" });
    const inv = store.get(req.params.id)!;
    const carrier = inv.carrier ?? (req.params.id.startsWith("carrier:") ? req.params.id.slice(8) : "default");
    const surcharges = m.surcharges ? { ...m.surcharges, topIssues: m.surcharges.topIssues.slice(0, 25) } : null;
    res.json(withMoney({ ...m, surcharges, carrierId: carrier, carrierName: nameOf(carrier), invoiceNumber: inv.invoiceNumber, invoiceDate: inv.invoiceDate, sourceName: inv.sourceName ?? null }));
  });
  app.get("/api/invoices/:id/dispute.csv", (req, res) => {
    const inv = store.get(req.params.id);
    if (!inv) return res.status(404).json({ error: "not found" });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="dispute-${String(inv.invoiceNumber).replace(/[^\w.-]/g, "_")}.csv"`);
    res.send(disputeCsv(inv, centsToEuroString, auditInvoices(underlying(req.params.id)).topIssues));
  });
  const scorecard = () => carrierScorecard(store.allInvoices(), nameOf, (invs) => auditInvoices(invs));
  app.get("/api/metrics/carriers", (_req, res) => {
    res.json(withMoney(scorecard()));
  });

  // ---- 6. Ask CIA (AI chat) --------------------------------------------------------
  const snapshotFor = (id: string | null): AssistantSnapshot | undefined => {
    const sc = withMoney(scorecard()) as unknown as Array<Record<string, unknown>>;
    if (!id) return { scope: "All carriers", currency: "EUR", metrics: null, carrierRules: [], scorecard: sc };
    const m = metricsFor(id);
    if (!m) return undefined;
    const inv = store.get(id)!;
    const carrier = inv.carrier ?? (id.startsWith("carrier:") ? id.slice(8) : "default");
    const label = id.startsWith("carrier:") ? `All ${nameOf(carrier)} invoices` : id.startsWith("month:") || id.startsWith("year:") ? `${inv.invoiceNumber} (all carriers)` : `Invoice ${inv.invoiceNumber} (${nameOf(carrier)})`;
    return { scope: label, currency: m.currency, metrics: m, carrierRules: rulesForPrompt(carriers.surchargesFor(carrierKey(carrier)), m.currency), scorecard: sc };
  };
  const chat = async (id: string | null, turns: ChatTurn[]) => {
    const snap = snapshotFor(id);
    if (!snap) return undefined;
    try {
      return await askAssistant(snap, turns);
    } catch (e) {
      if (/last message must be/.test((e as Error).message)) throw e;
      console.error("[ask] Claude call failed, using built-in answer:", (e as Error).message);
      const { builtInAnswer } = await import("./assistant.js");
      return { answer: builtInAnswer(snap, turns.at(-1)?.content ?? ""), source: "built-in" as const };
    }
  };
  // ---- 7. charge dictionary: teach CIA charge names it doesn't recognise -----------
  // Rules win over the built-in codes/keywords on every import, and are applied
  // to the invoices already stored (which are then re-audited).
  const chargeTypes = deps.chargeTypes ?? new ChargeTypeRegistry();
  setChargeClassifier((code, description) => chargeTypes.classify(code, description));
  const applyChargeTypes = () => store.reclassify((c) => chargeTypes.classify(null, c.description));
  const chargeTypesView = () => ({
    classes: CHARGE_CLASSES,
    types: chargeTypes.list(),
    unrecognised: withMoney(unrecognisedCharges(store.allInvoices())),
    ai: aiConfigured(),
  });
  app.get("/api/charge-types", (_req, res) => res.json(chargeTypesView()));
  // body: { types: [{ match, class, label?, note? }] } -- added to / replacing the saved rules.
  app.put("/api/charge-types", async (req, res) => {
    try {
      const types = Array.isArray(req.body?.types) ? (req.body.types as Partial<ChargeTypeRule>[]) : [];
      if (types.length === 0) return res.status(400).json({ error: 'body must be { "types": [{ "match": "...", "class": "ACC" }] }' });
      await chargeTypes.set(types.map((t) => ({ ...t, source: "user" as const })));
      res.json({ reclassified: await applyChargeTypes(), ...chargeTypesView() });
    } catch (e) {
      fail(res, e);
    }
  });
  app.delete("/api/charge-types/:match", async (req, res) => {
    // Lines the rule already reclassified keep their class; re-upload the invoice to re-derive them.
    res.json({ deleted: await chargeTypes.remove(req.params.match), ...chargeTypesView() });
  });
  // Ask Claude to classify what is still unrecognised. ?dryRun=1 returns the suggestions without saving.
  app.post("/api/charge-types/recognise", async (req, res) => {
    const pending = unrecognisedCharges(store.allInvoices());
    if (pending.length === 0) return res.json({ learned: [], remaining: 0, ...chargeTypesView() });
    if (!aiConfigured()) {
      return res.status(409).json({
        error: "No Anthropic credentials on the server (ANTHROPIC_API_KEY). Classify these by hand with PUT /api/charge-types, or add them to the charge-types file.",
        unrecognised: withMoney(pending),
      });
    }
    try {
      const learned = await recogniseCharges(pending);
      if (String(req.query.dryRun ?? req.body?.dryRun ?? "") === "1") return res.json({ dryRun: true, suggestions: learned, sent: Math.min(pending.length, RECOGNISE_BATCH), remaining: pending.length });
      if (learned.length) await chargeTypes.set(learned);
      const reclassified = learned.length ? await applyChargeTypes() : { lines: 0, invoices: [] };
      res.json({ learned, reclassified, remaining: unrecognisedCharges(store.allInvoices()).length, ...chargeTypesView() });
    } catch (e) {
      console.error("[charge-types] recognition failed:", (e as Error).message);
      fail(res, e, 502);
    }
  });

  app.get("/api/ai/status", (_req, res) => res.json({ configured: aiConfigured(), model: aiConfigured() ? ASSISTANT_MODEL : null }));
  // body: { scope?: invoiceId | "month:…" | "carrier:…" | null, messages: [{role, content}] }
  app.post("/api/chat", async (req, res) => {
    const messages = Array.isArray(req.body?.messages) ? (req.body.messages as ChatTurn[]) : [];
    const scope = req.body?.scope ? String(req.body.scope) : null;
    try {
      const r = await chat(scope, messages.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content ?? "").slice(0, 4000) })));
      if (!r) return res.status(404).json({ error: "not found" });
      res.json(r);
    } catch (e) {
      fail(res, e);
    }
  });
  // Single-question form used by the invoice's "AI Insights" box.
  app.post("/api/invoices/:id/ask", async (req, res) => {
    const question = String(req.body?.question ?? "").trim().slice(0, 1000);
    if (!question) return res.status(400).json({ error: "empty question" });
    const r = await chat(req.params.id, [{ role: "user", content: question }]);
    if (!r) return res.status(404).json({ error: "not found" });
    res.json({ answer: r.answer, mode: r.source === "claude" ? "llm" : "heuristic" });
  });
}
