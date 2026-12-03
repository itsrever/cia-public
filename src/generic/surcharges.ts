// Extra charges (surcharges / accessorials): discover them on invoices, learn
// how each one is charged, store the agreed rate per carrier, and audit every
// extra-charge line against it.
//
//   discoverSurcharges(charges)   -> one entry per distinct extra-charge type,
//                                    with a suggested basis (fixed fee, % of
//                                    freight, per kg) inferred from the data
//   auditSurcharges(inv, rules)   -> billed vs agreed per line / per type, plus
//                                    the types that still have no agreed rate
//
// Money is integer cents throughout.

import { chargeCategory, type ChargeCategory } from "../chargeAnalytics.js";
import type { StoredInvoice } from "../store.js";
import type { ChargeClass, InvoiceCharge } from "../types.js";
import { detectColumns, headerScore } from "./fields.js";
import { toTable } from "./tabular.js";

export type SurchargeBasis =
  | "fixed" // a fixed fee per shipment (value = cents)
  | "percent_of_freight" // % of the shipment's transport charge (value = percent, e.g. 13.5)
  | "per_kg" // per billed kg (value = cents per kg)
  | "not_allowed" // shouldn't be billed at all (expected = 0)
  | "pass_through"; // billed at cost (duties, VAT): shown, not audited

export interface SurchargeRule {
  key: string; // normalized charge name (see surchargeKey)
  label: string; // display name
  basis: SurchargeBasis;
  value: number; // cents (fixed / per_kg) or percent (percent_of_freight)
  minCents?: number; // floor for percent / per_kg
  byMonth?: Record<string, number>; // "YYYY-MM" -> value override (e.g. monthly fuel %)
  aliases?: string[]; // other keys that mean the same charge
  note?: string;
}

/** Normalized key for a charge description: case/accents/digits/% stripped. */
export function surchargeKey(description: string | null | undefined): string {
  return (description ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[\d.,%€$£]+/g, " ")
    .replace(/[^a-z]+/g, " ")
    .trim();
}

/** Lines that count as extra charges: everything except transport. */
export const isExtraCharge = (c: InvoiceCharge) => c.chargeClass !== "FRT";

const PASS_THROUGH_CLASSES = new Set<ChargeClass>(["TAX", "CUS"]);

export interface DiscoveredSurcharge {
  key: string;
  label: string;
  chargeClass: ChargeClass;
  category: ChargeCategory;
  lines: number;
  shipments: number;
  totalCents: number;
  minCents: number;
  maxCents: number;
  modeCents: number;
  sharePctOfShipments: number;
  suggestion: { basis: SurchargeBasis; value: number; confidence: "high" | "medium" | "low"; explanation: string };
}

function mode(xs: number[]): { value: number; share: number } {
  const m = new Map<number, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  let best = xs[0] ?? 0;
  let n = 0;
  for (const [v, c] of m) if (c > n || (c === n && v < best)) [best, n] = [v, c];
  return { value: best, share: xs.length ? n / xs.length : 0 };
}

function mostCommon<T>(xs: T[]): T {
  const m = new Map<T, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length === 0 ? 0 : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Share of values within `tol` (relative) of the median. */
function tightness(xs: number[], tol: number): { med: number; share: number } {
  const med = median(xs);
  if (xs.length === 0 || med === 0) return { med, share: 0 };
  return { med, share: xs.filter((x) => Math.abs(x - med) / Math.abs(med) <= tol).length / xs.length };
}

interface Context {
  freightByTracking: Map<string, number>;
  weightByTracking: Map<string, number>;
}

function contextOf(charges: InvoiceCharge[]): Context {
  const freightByTracking = new Map<string, number>();
  const weightByTracking = new Map<string, number>();
  for (const c of charges) {
    if (c.chargeClass === "FRT") freightByTracking.set(c.trackingNumber, (freightByTracking.get(c.trackingNumber) ?? 0) + c.amountNetCents);
    if (c.billedWeightKg != null && !weightByTracking.has(c.trackingNumber)) weightByTracking.set(c.trackingNumber, c.billedWeightKg);
  }
  return { freightByTracking, weightByTracking };
}

/** Infer how a charge is computed from its billed lines. */
export function suggestBasis(
  lines: InvoiceCharge[],
  ctx: Context,
  chargeClass: ChargeClass,
): DiscoveredSurcharge["suggestion"] {
  const pos = lines.filter((l) => l.amountNetCents > 0);
  if (pos.length === 0) return { basis: "pass_through", value: 0, confidence: "medium", explanation: "Only credits/refunds — not a fee." };
  if (PASS_THROUGH_CLASSES.has(chargeClass)) {
    return { basis: "pass_through", value: 0, confidence: "high", explanation: "Government charge (duty / tax) billed at cost — shown, not audited against a rate." };
  }
  const amounts = pos.map((l) => l.amountNetCents);
  const m = mode(amounts);
  const fixed = (): DiscoveredSurcharge["suggestion"] | null =>
    m.share >= 0.7 ? { basis: "fixed", value: m.value, confidence: m.share >= 0.9 ? "high" : "medium", explanation: `${Math.round(m.share * 100)}% of lines are exactly the same amount.` } : null;
  const percent = (): DiscoveredSurcharge["suggestion"] | null => {
    const ratios = pos
      .map((l) => ({ a: l.amountNetCents, f: ctx.freightByTracking.get(l.trackingNumber) ?? 0 }))
      .filter((x) => x.f > 0)
      .map((x) => x.a / x.f);
    if (ratios.length < Math.max(2, pos.length * 0.6)) return null;
    const t = tightness(ratios, 0.03);
    if (t.share >= 0.7) {
      return { basis: "percent_of_freight", value: Math.round(t.med * 10000) / 100, confidence: t.share >= 0.9 ? "high" : "medium", explanation: `Consistently ≈${(t.med * 100).toFixed(2)}% of the transport charge.` };
    }
    // Fuel indexes move month to month: across several invoices the % drifts a little.
    const loose = tightness(ratios, 0.15);
    if (chargeClass === "FSC" && loose.share >= 0.8) {
      return { basis: "percent_of_freight", value: Math.round(loose.med * 10000) / 100, confidence: "low", explanation: `≈${(loose.med * 100).toFixed(2)}% of transport but it changes over time — likely a monthly fuel index. Set the rate per month via a price list.` };
    }
    return null;
  };
  // Fuel is almost always a % of freight; everything else is usually a flat fee.
  const first = chargeClass === "FSC" ? percent() ?? fixed() : fixed() ?? percent();
  if (first) return first;
  const perKg = pos
    .map((l) => ({ a: l.amountNetCents, w: ctx.weightByTracking.get(l.trackingNumber) ?? 0 }))
    .filter((x) => x.w > 0)
    .map((x) => x.a / x.w);
  if (perKg.length >= Math.max(2, pos.length * 0.6)) {
    const t = tightness(perKg, 0.03);
    if (t.share >= 0.7) {
      return { basis: "per_kg", value: Math.round(t.med), confidence: "medium", explanation: `Consistently ≈${(t.med / 100).toFixed(2)} per billed kg.` };
    }
  }
  return { basis: "fixed", value: Math.round(median(amounts)), confidence: "low", explanation: "Amounts vary with no clear pattern — check the contract." };
}

/** Every distinct extra-charge type on these charge lines. */
export function discoverSurcharges(charges: InvoiceCharge[]): DiscoveredSurcharge[] {
  const ctx = contextOf(charges);
  const shipments = new Set(charges.map((c) => c.trackingNumber)).size;
  const groups = new Map<string, InvoiceCharge[]>();
  for (const c of charges) {
    if (!isExtraCharge(c)) continue;
    const key = surchargeKey(c.description ?? c.chargeClass) || c.chargeClass.toLowerCase();
    const arr = groups.get(key);
    if (arr) arr.push(c);
    else groups.set(key, [c]);
  }
  const out: DiscoveredSurcharge[] = [];
  for (const [key, lines] of groups) {
    const cls = mostCommon(lines.map((l) => l.chargeClass));
    const amts = lines.map((l) => l.amountNetCents);
    const labels = mostCommon(lines.map((l) => l.description ?? l.chargeClass));
    const ships = new Set(lines.map((l) => l.trackingNumber)).size;
    out.push({
      key,
      label: String(labels).trim(),
      chargeClass: cls,
      category: chargeCategory(lines[0]!),
      lines: lines.length,
      shipments: ships,
      totalCents: amts.reduce((a, b) => a + b, 0),
      minCents: Math.min(...amts),
      maxCents: Math.max(...amts),
      modeCents: mode(amts).value,
      sharePctOfShipments: shipments ? Math.round((ships / shipments) * 1000) / 10 : 0,
      suggestion: suggestBasis(lines, ctx, cls),
    });
  }
  return out.sort((a, b) => b.totalCents - a.totalCents);
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface SurchargeTypeAudit {
  key: string;
  label: string;
  basis: SurchargeBasis;
  value: number;
  lines: number;
  billedCents: number;
  expectedCents: number;
  overchargeCents: number;
  underchargeCents: number;
  overLines: number;
}

export interface SurchargeLineIssue {
  invoiceId: string;
  tracking: string;
  label: string;
  billedCents: number;
  expectedCents: number;
  deltaCents: number;
}

export interface SurchargeAudit {
  rulesCount: number;
  auditedLines: number;
  billedCents: number; // over audited lines
  expectedCents: number;
  overchargeCents: number;
  underchargeCents: number;
  passThroughCents: number;
  byType: SurchargeTypeAudit[];
  pending: DiscoveredSurcharge[]; // types with no agreed rate yet
  pendingTotalCents: number;
  topIssues: SurchargeLineIssue[];
}

export function emptyAudit(): SurchargeAudit {
  return { rulesCount: 0, auditedLines: 0, billedCents: 0, expectedCents: 0, overchargeCents: 0, underchargeCents: 0, passThroughCents: 0, byType: [], pending: [], pendingTotalCents: 0, topIssues: [] };
}

function ruleIndex(rules: SurchargeRule[]): Map<string, SurchargeRule> {
  const idx = new Map<string, SurchargeRule>();
  for (const r of rules) {
    idx.set(r.key, r);
    for (const a of r.aliases ?? []) idx.set(surchargeKey(a), r);
  }
  return idx;
}

/** The rule's value for a month (monthly override, else the base value). */
export function valueFor(rule: SurchargeRule, ym: string | null): number {
  return (ym ? rule.byMonth?.[ym] : undefined) ?? rule.value;
}

function expectedFor(rule: SurchargeRule, ym: string | null, freight: number, kg: number | null): number | null {
  const v = valueFor(rule, ym);
  switch (rule.basis) {
    case "fixed":
      return Math.round(v);
    case "percent_of_freight":
      return Math.max(Math.round((freight * v) / 100), rule.minCents ?? 0);
    case "per_kg":
      return kg == null ? null : Math.max(Math.round(v * kg), rule.minCents ?? 0);
    case "not_allowed":
      return 0;
    case "pass_through":
      return null;
  }
}

/** Audit one invoice's extra charges against a carrier's agreed rates. */
export function auditSurcharges(inv: StoredInvoice, rules: SurchargeRule[], toleranceCents = 1): SurchargeAudit {
  const idx = ruleIndex(rules);
  const ctx = contextOf(inv.charges);
  const ym = (inv.invoiceDate ?? inv.uploadedAt ?? "").slice(0, 7) || null;
  const types = new Map<string, SurchargeTypeAudit>();
  const issues: SurchargeLineIssue[] = [];
  const out = emptyAudit();
  out.rulesCount = rules.length;
  const unmatched: InvoiceCharge[] = [];

  for (const c of inv.charges) {
    if (!isExtraCharge(c)) continue;
    const key = surchargeKey(c.description ?? c.chargeClass) || c.chargeClass.toLowerCase();
    const rule = idx.get(key);
    if (!rule) {
      unmatched.push(c);
      continue;
    }
    if (rule.basis === "pass_through" || c.amountNetCents < 0) {
      out.passThroughCents += c.amountNetCents;
      continue;
    }
    const exp = expectedFor(rule, ym, ctx.freightByTracking.get(c.trackingNumber) ?? 0, ctx.weightByTracking.get(c.trackingNumber) ?? null);
    if (exp === null) continue;
    const delta = c.amountNetCents - exp;
    let t = types.get(rule.key);
    if (!t) {
      t = { key: rule.key, label: rule.label, basis: rule.basis, value: valueFor(rule, ym), lines: 0, billedCents: 0, expectedCents: 0, overchargeCents: 0, underchargeCents: 0, overLines: 0 };
      types.set(rule.key, t);
    }
    t.lines++;
    t.billedCents += c.amountNetCents;
    t.expectedCents += exp;
    out.auditedLines++;
    out.billedCents += c.amountNetCents;
    out.expectedCents += exp;
    if (delta > toleranceCents) {
      t.overchargeCents += delta;
      t.overLines++;
      out.overchargeCents += delta;
      issues.push({ invoiceId: inv.id, tracking: c.trackingNumber, label: rule.label, billedCents: c.amountNetCents, expectedCents: exp, deltaCents: delta });
    } else if (delta < -toleranceCents) {
      t.underchargeCents += -delta;
      out.underchargeCents += -delta;
    }
  }
  // Pending = discovered types (on the unmatched lines) with positive fees.
  out.pending = discoverSurcharges([...inv.charges.filter((c) => c.chargeClass === "FRT"), ...unmatched]).filter((d) => d.totalCents !== 0);
  out.pendingTotalCents = out.pending.reduce((a, d) => a + d.totalCents, 0);
  out.byType = [...types.values()].sort((a, b) => b.overchargeCents - a.overchargeCents || b.billedCents - a.billedCents);
  out.topIssues = issues.sort((a, b) => b.deltaCents - a.deltaCents).slice(0, 2000);
  return out;
}

/** Add several invoices' audits together (rollups). Pending types are merged by key. */
export function mergeAudits(audits: SurchargeAudit[]): SurchargeAudit {
  const out = emptyAudit();
  const types = new Map<string, SurchargeTypeAudit>();
  const pending = new Map<string, DiscoveredSurcharge>();
  for (const a of audits) {
    out.rulesCount = Math.max(out.rulesCount, a.rulesCount);
    out.auditedLines += a.auditedLines;
    out.billedCents += a.billedCents;
    out.expectedCents += a.expectedCents;
    out.overchargeCents += a.overchargeCents;
    out.underchargeCents += a.underchargeCents;
    out.passThroughCents += a.passThroughCents;
    out.pendingTotalCents += a.pendingTotalCents;
    for (const t of a.byType) {
      const e = types.get(t.key);
      if (!e) types.set(t.key, { ...t });
      else {
        e.lines += t.lines;
        e.billedCents += t.billedCents;
        e.expectedCents += t.expectedCents;
        e.overchargeCents += t.overchargeCents;
        e.underchargeCents += t.underchargeCents;
        e.overLines += t.overLines;
      }
    }
    for (const p of a.pending) {
      const e = pending.get(p.key);
      if (!e) pending.set(p.key, { ...p });
      else {
        e.lines += p.lines;
        e.shipments += p.shipments;
        e.totalCents += p.totalCents;
        e.minCents = Math.min(e.minCents, p.minCents);
        e.maxCents = Math.max(e.maxCents, p.maxCents);
      }
    }
    out.topIssues.push(...a.topIssues);
  }
  out.byType = [...types.values()].sort((a, b) => b.overchargeCents - a.overchargeCents || b.billedCents - a.billedCents);
  out.pending = [...pending.values()].sort((a, b) => b.totalCents - a.totalCents);
  out.topIssues = out.topIssues.sort((a, b) => b.deltaCents - a.deltaCents).slice(0, 2000);
  return out;
}

// ---------------------------------------------------------------------------
// Price-list import: a carrier's extra-charge schedule as CSV/XLSX
// ---------------------------------------------------------------------------

/**
 * Parse a value cell into a basis + value: "13.5%" -> percent, "2.10" or
 * "€2,10" -> fixed cents, "0.25/kg" -> per kg, "n/a" / "not allowed" -> not_allowed,
 * "at cost" -> pass_through. An explicit basis cell wins over the value's shape.
 */
export function parseRuleValue(valueRaw: string, basisRaw?: string): { basis: SurchargeBasis; value: number } | null {
  const v = valueRaw.trim().toLowerCase();
  const b = (basisRaw ?? "").trim().toLowerCase();
  const num = (s: string) => {
    const m = s.replace(/\s/g, "").match(/-?\d+(?:[.,]\d+)?/);
    return m ? Number(m[0].replace(",", ".")) : NaN;
  };
  if (/not ?allowed|no permitido|prohib|forbidden|none$/.test(v + " " + b)) return { basis: "not_allowed", value: 0 };
  if (/at cost|pass|cost price|al coste|a coste|duty|tax/.test(b) || /^at cost|pass ?through/.test(v)) return { basis: "pass_through", value: 0 };
  const n = num(v);
  if (!Number.isFinite(n)) return null;
  if (/%|percent|porcentaje|pct/.test(v + " " + b)) return { basis: "percent_of_freight", value: n };
  if (/\/ ?kg|per ?kg|por ?kg|kilo/.test(v + " " + b)) return { basis: "per_kg", value: Math.round(n * 100) };
  return { basis: "fixed", value: Math.round(n * 100) };
}

const SCHEDULE_SYNONYMS = {
  name: ["charge", "surcharge", "name", "description", "concept", "concepto", "cargo", "recargo", "supplement", "fee", "zuschlag", "supplement name", "charge name"],
  basis: ["basis", "type", "unit", "calculation", "tipo", "unidad", "calculo", "how charged", "charged per"],
  value: ["value", "rate", "price", "amount", "fee amount", "precio", "importe", "tarifa", "valor", "percent", "percentage", "porcentaje", "eur", "price eur"],
  month: ["month", "period", "mes", "periodo", "valid month", "from month"],
  min: ["min", "minimum", "minimo", "min charge"],
};

/** Import an extra-charge price list. Rows sharing a name with different months become byMonth overrides. */
export function importSurchargeSchedule(raw: string[][]): { rules: SurchargeRule[]; warnings: string[] } {
  const table = toTable(raw, (cells) => headerScore(cells, SCHEDULE_SYNONYMS));
  const m = detectColumns(table.header, SCHEDULE_SYNONYMS);
  if (m.name === undefined || m.value === undefined) {
    throw new Error(`Need a charge-name column and a value column. Found: ${table.header.join(", ")}`);
  }
  const warnings: string[] = [];
  const rules = new Map<string, SurchargeRule>();
  for (const r of table.rows) {
    const label = (r[m.name] ?? "").trim();
    if (!label) continue;
    const parsed = parseRuleValue(r[m.value] ?? "", m.basis !== undefined ? r[m.basis] : undefined);
    if (!parsed) {
      warnings.push(`"${label}": couldn't read the value "${r[m.value]}" — skipped.`);
      continue;
    }
    const key = surchargeKey(label);
    const month = m.month !== undefined ? (r[m.month] ?? "").trim().match(/(\d{4})[-/](\d{1,2})/) : null;
    const ym = month ? `${month[1]}-${month[2]!.padStart(2, "0")}` : null;
    const minCents = m.min !== undefined && r[m.min]?.trim() ? Math.round(Number(String(r[m.min]).replace(",", ".").replace(/[^\d.]/g, "")) * 100) : undefined;
    const existing = rules.get(key);
    if (existing && ym) {
      existing.byMonth = { ...(existing.byMonth ?? {}), [ym]: parsed.value };
      continue;
    }
    rules.set(key, {
      key,
      label,
      basis: parsed.basis,
      value: parsed.value,
      ...(ym ? { byMonth: { [ym]: parsed.value } } : {}),
      ...(minCents !== undefined && Number.isFinite(minCents) ? { minCents } : {}),
    });
  }
  if (rules.size === 0) throw new Error("No extra charges found in the file.");
  return { rules: [...rules.values()], warnings };
}

/** Human description of a rule, for UI and AI context. */
export function describeRule(r: SurchargeRule, currency = "EUR"): string {
  const money = (c: number) => `${(c / 100).toFixed(2)} ${currency}`;
  switch (r.basis) {
    case "fixed":
      return `${money(r.value)} per shipment`;
    case "percent_of_freight":
      return `${r.value}% of transport${r.byMonth ? ` (by month: ${Object.entries(r.byMonth).map(([k, v]) => `${k} ${v}%`).join(", ")})` : ""}${r.minCents ? `, min ${money(r.minCents)}` : ""}`;
    case "per_kg":
      return `${money(r.value)} per kg${r.minCents ? `, min ${money(r.minCents)}` : ""}`;
    case "not_allowed":
      return "not allowed";
    case "pass_through":
      return "billed at cost (not audited)";
  }
}
