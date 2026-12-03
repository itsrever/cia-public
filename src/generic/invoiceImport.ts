// Generic carrier invoice importer (any carrier's CSV/XLSX billing export).
//
// Two layouts are auto-detected:
//   lines      one row per CHARGE line (a description/charge-code column + one
//              amount column) -- e.g. DHL, FedEx, GLS, SEUR, UPS-style exports.
//   shipments  one row per SHIPMENT with one amount column per charge type
//              ("Freight", "Fuel surcharge", "VAT", ...) -- each becomes a
//              charge line, classified by its header.
//
// Charge lines are classified (FRT transport / FSC fuel / ACC accessorial /
// TAX / CUS duties / BRK brokerage / OTHER) from the carrier's charge code
// when it is a known one, else from multilingual keywords in the description.
// Everything downstream (reconcile, summaries, metrics) is carrier-agnostic.

import { countryToIso2, excelSerialToISODate, parseAmountToCents, parseInvoiceNumber, parseWeightKg } from "../normalize.js";
import type { ChargeClass, InvoiceCharge } from "../types.js";
import type { InvoiceParseResult, SourceFormat } from "../ingest/source.js";
import { applyOverride, detectColumns, headerScore, mappingByName, normHeader, type Synonyms } from "./fields.js";
import { normalizeService, normalizeZone } from "./rateCardImport.js";
import { toTable } from "./tabular.js";

export type InvoiceField =
  | "tracking"
  | "invoiceNumber"
  | "invoiceDate"
  | "shipDate"
  | "origin"
  | "destination"
  | "zone"
  | "service"
  | "billedWeight"
  | "declaredWeight"
  | "weightUnit"
  | "chargeCode"
  | "chargeDescription"
  | "amount"
  | "gross"
  | "discount"
  | "currency"
  | "reference";

export const INVOICE_SYNONYMS: Synonyms<InvoiceField> = {
  tracking: ["tracking", "tracking number", "tracking no", "tracking id", "tracking_id", "awb", "awb number", "waybill", "waybill number", "airwaybill", "consignment", "consignment number", "parcel number", "parcel id", "shipment number", "shipment id", "package id", "numero de seguimiento", "n seguimiento", "numero de envio", "expedicion", "localizador", "numero de colis", "sendungsnummer", "paketnummer", "numero spedizione", "lettera di vettura", "codigo de rastreio"],
  invoiceNumber: ["invoice", "invoice number", "invoice no", "invoice id", "invoice nr", "bill number", "numero de factura", "factura", "n factura", "numero de facture", "facture", "rechnungsnummer", "rechnung", "numero fattura", "fattura"],
  invoiceDate: ["invoice date", "billing date", "bill date", "fecha de factura", "fecha factura", "date de facture", "rechnungsdatum", "data fattura"],
  shipDate: ["ship date", "shipment date", "pickup date", "date", "fecha", "fecha de envio", "fecha envio", "date d expedition", "versanddatum", "data spedizione"],
  origin: ["origin", "origin country", "from country", "ship from country", "sender country", "shipper country", "pais del remitente", "pais origen", "pais de origen", "origen", "pays expediteur", "pays d origine", "absenderland", "versandland", "paese mittente", "paese origine"],
  destination: ["destination", "destination country", "to country", "ship to country", "receiver country", "consignee country", "recipient country", "country", "pais del destinatario", "pais destino", "pais de destino", "destino", "pays destinataire", "pays de destination", "empfangerland", "zielland", "paese destinatario", "paese destinazione"],
  zone: ["zone", "zona", "zonen", "rate zone", "price zone", "tariff zone", "billing zone"],
  service: ["service", "service level", "service type", "product", "product name", "method", "shipping method", "servicio", "producto", "produit", "service produit", "produkt", "dienstleistung", "prodotto", "servizio"],
  billedWeight: ["billed weight", "chargeable weight", "charged weight", "weight billed", "rated weight", "invoiced weight", "peso facturado", "peso tasable", "poids facture", "poids taxable", "abgerechnetes gewicht", "fakturiertes gewicht", "peso fatturato", "peso tassabile", "weight", "peso", "poids", "gewicht", "weight kg", "kg"],
  declaredWeight: ["declared weight", "actual weight", "entered weight", "peso indicado", "peso declarado", "peso real", "poids declare", "poids reel", "tatsachliches gewicht", "peso dichiarato", "peso reale"],
  weightUnit: ["weight unit", "unit of measure", "uom", "unidad de medida de peso facturado", "unidad de peso", "unite de poids", "gewichtseinheit"],
  chargeCode: ["charge code", "charge type code", "charge class", "charge category code", "codigo de clasificacion de cargo", "codigo de cargo", "code frais", "gebuhrencode"],
  chargeDescription: ["charge description", "charge", "charge type", "charge name", "description", "fee", "fee type", "surcharge", "descripcion de cargo", "concepto", "descripcion", "libelle", "designation", "beschreibung", "leistung", "descrizione", "voce"],
  amount: ["net amount", "net charge", "amount", "net", "total", "total amount", "total charge", "charge amount", "cost", "price", "billed amount", "invoice amount", "cantidad neta", "importe", "importe neto", "total neto", "montant", "montant net", "montant ht", "betrag", "nettobetrag", "importo", "importo netto", "valor"],
  gross: ["gross amount", "gross charge", "list amount", "published charge", "list price", "importe bruto", "cantidad bruta", "montant brut", "bruttobetrag", "importo lordo"],
  discount: ["discount", "discount amount", "incentive", "incentive amount", "cantidad de incentivo", "descuento", "remise", "rabatt", "sconto"],
  currency: ["currency", "currency code", "moneda", "divisa", "devise", "wahrung", "valuta"],
  reference: ["reference", "customer reference", "shipper reference", "reference 1", "ref", "order", "order number", "merchant", "customer", "client", "account name", "consignee", "receiver", "recipient", "referencia", "cliente", "nombre de la empresa del destinatario", "reference client", "referenz", "kunde", "riferimento", "cliente"],
};

const INVOICE_EXCLUDE: Partial<Record<InvoiceField, string[]>> = {
  billedWeight: ["unit", "declared", "actual", "indicado", "declarado", "uom", "unidad", "medida", "tipo"],
  amount: ["gross", "bruto", "brut", "brutto", "lordo", "discount", "incentive", "incentivo", "currency", "tax", "vat", "iva", "fuel", "weight", "peso"],
  destination: ["origin", "from", "sender", "shipper", "remitente", "origen"],
  invoiceNumber: ["date", "fecha"],
  tracking: ["date", "fecha"],
};

// ---------------------------------------------------------------------------
// Charge classification
// ---------------------------------------------------------------------------

const CODE_CLASS: Record<string, ChargeClass> = {
  FRT: "FRT", FSC: "FSC", ACC: "ACC", BRK: "BRK", TAX: "TAX", EXM: "EXM", CUS: "CUS",
  FUEL: "FSC", FS: "FSC", VAT: "TAX", IVA: "TAX", TVA: "TAX", MWST: "TAX", DUTY: "CUS", DTY: "CUS",
};

// Order matters: fuel before "surcharge", tax/duty before transport words.
const CLASS_KEYWORDS: Array<[ChargeClass, RegExp]> = [
  ["FSC", /fuel|combustible|carburant|kraftstoff|treibstoff|carburante|energ(y|ia) surcharge/i],
  ["CUS", /\bdut(y|ies)\b|customs|aduana|arancel|douane|droits|\bzoll|dogana|import fee/i],
  ["BRK", /brokerage|clearance|despacho|dedouanement|verzollung|sdoganamento|disbursement|desembolso/i],
  ["TAX", /\bvat\b|\btax\b|\biva\b|\btva\b|mwst|ust\b|impuesto|steuer|imposta|\bgst\b/i],
  ["ACC", /surcharge|recargo|suppl[eé]ment|zuschlag|supplemento|residential|remote|extended area|delivery area|peak|oversize|over ?weight|additional handling|manipulaci|signature|address correction|saturday|insurance|seguro|assurance|versicherung|assicurazione|cod\b|cash on delivery|reembolso|return to sender|re-?delivery|storage|almacen|label|etiqueta|etiquette/i],
  ["FRT", /freight|transport|shipping|carriage|base (rate|charge|price)|\brate\b|tarifa|porte|flete|envio|express|standard|economy|ground|parcel|domestic|international|returns?\b|devoluci|fracht|versand|spedizione|trasporto|nolo/i],
];

// Override layer: the charge dictionary (chargeTypes.ts) registers itself here,
// so rules a user or an LLM added win over the built-in codes and keywords.
export type ChargeClassifier = (code: string | null | undefined, description: string | null | undefined) => ChargeClass | null;
let customClassifier: ChargeClassifier | null = null;
export function setChargeClassifier(fn: ChargeClassifier | null): void {
  customClassifier = fn;
}

export function classifyCharge(code: string | null | undefined, description: string | null | undefined): ChargeClass {
  const custom = customClassifier?.(code, description);
  if (custom) return custom;
  const c = (code ?? "").trim().toUpperCase();
  if (c && CODE_CLASS[c]) return CODE_CLASS[c]!;
  const text = `${description ?? ""} ${c}`;
  for (const [cls, re] of CLASS_KEYWORDS) if (re.test(text)) return cls;
  return "OTHER";
}

// ---------------------------------------------------------------------------
// Cell parsing helpers
// ---------------------------------------------------------------------------

function nonEmpty(v: string | undefined): string | null {
  if (v == null) return null;
  const s = v.trim();
  return s === "" ? null : s;
}

function cents(v: string | null): number | null {
  if (v === null) return null;
  try {
    return parseAmountToCents(v);
  } catch {
    return null;
  }
}

/** Parse a date cell: ISO, Excel serial, dd/mm/yyyy (EU default), yyyymmdd. */
export function parseDateCell(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{5}(\.\d+)?$/.test(s)) return excelSerialToISODate(s);
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/))) {
    let [, a, b, y] = m as unknown as [string, string, string, string];
    if (y.length === 2) y = `20${y}`;
    // Day-first unless the second part can't be a month (US export).
    let day = Number(a), month = Number(b);
    if (month > 12 && day <= 12) [day, month] = [month, day];
    return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  return null;
}

function weightKg(raw: string | null, unit: string | null, headerUnitLb: boolean): number | null {
  if (raw === null) return null;
  try {
    const w = parseWeightKg(raw.replace(/[a-z]+/gi, "").trim(), unit ?? (headerUnitLb || /lb/i.test(raw) ? "L" : null)).billedKg;
    return w > 0 ? Math.round(w * 1000) / 1000 : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export type InvoiceLayout = "lines" | "shipments";

export interface GenericInvoiceOptions {
  mapping?: Partial<Record<InvoiceField, string | number | null>>;
  layout?: InvoiceLayout | "auto";
  /** Used when the file has no invoice-number column (e.g. the filename). */
  fallbackInvoiceNumber?: string;
  sourceFormat?: SourceFormat;
}

export interface GenericInvoiceImport extends InvoiceParseResult {
  layout: InvoiceLayout;
  header: string[];
  mapping: Partial<Record<InvoiceField, string>>;
  /** shipments layout: header -> charge class for each amount column used. */
  chargeColumns?: Array<{ header: string; chargeClass: ChargeClass }>;
  currency: string | null;
  warnings: string[];
  sample: Array<Record<string, string>>;
}

// Shipment-layout amount columns: header keywords that mark a column as a charge.
const AMOUNT_HEADER = /amount|charge|cost|price|fee|surcharge|freight|fuel|vat|tax|duty|duties|insurance|importe|cargo|coste|precio|recargo|combustible|iva|arancel|seguro|montant|frais|prix|betrag|kosten|preis|zuschlag|importo|costo|prezzo|eur\b|€|total/i;
const NON_AMOUNT_HEADER = /weight|peso|poids|gewicht|kg\b|date|fecha|number|numero|n[ºo°]|id\b|code|zone|zona|country|pais|currency|moneda|unit|reference|ref\b|tracking|qty|quantity|pieces|bultos|dimension/i;

export function importGenericInvoice(raw: string[][], opts: GenericInvoiceOptions = {}): GenericInvoiceImport {
  const table = toTable(raw, (cells) => headerScore(cells, INVOICE_SYNONYMS));
  const { header, rows } = table;
  const warnings: string[] = [];
  // Text fields never come from an all-numeric column (a "Residential Surcharge"
  // amount column is not a charge DESCRIPTION), and amounts never from a text one.
  const numericCache = new Map<number, boolean>();
  const isNumericCol = (i: number) => {
    if (!numericCache.has(i)) {
      const vals = rows.slice(0, 200).map((r) => r[i] ?? "").filter((v) => v.trim() !== "");
      numericCache.set(i, vals.length > 0 && vals.filter((v) => cents(v) !== null && /\d/.test(v)).length / vals.length >= 0.8);
    }
    return numericCache.get(i)!;
  };
  const TEXT_FIELDS = new Set<InvoiceField>(["chargeDescription", "chargeCode", "service", "origin", "destination", "currency", "weightUnit"]);
  const NUM_FIELDS = new Set<InvoiceField>(["amount", "gross", "discount", "billedWeight", "declaredWeight"]);
  const veto = (f: InvoiceField, i: number) => (TEXT_FIELDS.has(f) && isNumericCol(i)) || (NUM_FIELDS.has(f) && rows.length > 0 && !isNumericCol(i));
  const mapping = applyOverride(header, detectColumns(header, INVOICE_SYNONYMS, INVOICE_EXCLUDE, veto), opts.mapping);

  if (mapping.tracking === undefined) {
    throw new Error(`No tracking-number column found. Columns: ${header.join(", ")}. Pass a mapping { tracking: "<column>" }.`);
  }

  // Layout: a charge description/code column => one row per charge line.
  // Otherwise every amount-like column is its own charge.
  const used = new Set(Object.values(mapping) as number[]);
  const extraAmountCols = header
    .map((h, i) => ({ h, i }))
    .filter(({ h, i }) => !used.has(i) && AMOUNT_HEADER.test(h) && !NON_AMOUNT_HEADER.test(h) && isNumericCol(i));
  let layout: InvoiceLayout;
  if (opts.layout && opts.layout !== "auto") layout = opts.layout;
  else if (mapping.chargeDescription !== undefined || mapping.chargeCode !== undefined) layout = "lines";
  else if (extraAmountCols.length >= 1) layout = "shipments";
  else layout = "lines";

  let chargeColumns: Array<{ header: string; index: number; chargeClass: ChargeClass }> = [];
  if (layout === "shipments") {
    const cands = [...extraAmountCols];
    if (mapping.amount !== undefined) cands.push({ h: header[mapping.amount]!, i: mapping.amount });
    // A "total" column is only a charge when there are no component columns
    // (otherwise it double-counts them); it's kept for a reconciliation warning.
    const isTotal = (h: string) => /\btotal\b|grand total|importe total|montant total|gesamtbetrag|totale/i.test(normHeader(h));
    const components = cands.filter((c) => !isTotal(c.h));
    const chosen = components.length > 0 ? components : cands;
    chargeColumns = chosen.map(({ h, i }) => {
      let cls = classifyCharge(null, h);
      // Generic "amount"/"cost" headers with no keyword are the transport charge.
      if (cls === "OTHER" && chosen.length === 1) cls = "FRT";
      if (cls === "OTHER" && /^(net )?(amount|charge|cost|price|importe|montant|betrag|importo)( eur)?$/i.test(normHeader(h))) cls = "FRT";
      return { header: h, index: i, chargeClass: cls };
    });
    if (!chargeColumns.some((c) => c.chargeClass === "FRT")) {
      warnings.push("No transport/freight amount column recognised — shipments can't be priced against the rate card. Map one with { amount: \"<column>\" }.");
    }
  } else if (mapping.amount === undefined) {
    throw new Error(`No amount column found. Columns: ${header.join(", ")}. Pass a mapping { amount: "<column>" }.`);
  }

  const get = (r: string[], f: InvoiceField) => (mapping[f] !== undefined ? nonEmpty(r[mapping[f]!]) : null);
  const billedHeader = mapping.billedWeight !== undefined ? header[mapping.billedWeight]! : "";
  const headerLb = /\blbs?\b|pound/i.test(billedHeader);

  const charges: InvoiceCharge[] = [];
  let invoiceNumber: string | null = null;
  let invoiceDate: string | null = null;
  const currencies = new Set<string>();
  let badAmounts = 0;
  let noTracking = 0;

  for (const r of rows) {
    const tracking = get(r, "tracking");
    if (!tracking) {
      noTracking++;
      continue;
    }
    if (/^(total|subtotal|sum|summe|totale)\b/i.test(tracking)) continue;

    if (invoiceNumber === null) {
      const n = get(r, "invoiceNumber");
      if (n) {
        // Only undo Excel's float coercion ("1.23456789012E11") on purely numeric
        // values; "DHL-ES-202608" also contains an "E" and must stay as written.
        if (/^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(n)) {
          try {
            invoiceNumber = parseInvoiceNumber(n);
          } catch {
            invoiceNumber = n;
          }
        } else invoiceNumber = n;
      }
    }
    if (invoiceDate === null) invoiceDate = parseDateCell(get(r, "invoiceDate")) ?? null;

    const currency = get(r, "currency")?.toUpperCase() ?? null;
    if (currency) currencies.add(currency);
    const service = get(r, "service");
    const zoneRaw = get(r, "zone");
    const base = {
      trackingNumber: tracking.replace(/\s+/g, ""),
      originIso2: countryToIso2(get(r, "origin")),
      destinationIso2: countryToIso2(get(r, "destination")),
      billedWeightKg: weightKg(get(r, "billedWeight"), get(r, "weightUnit"), headerLb),
      declaredWeightKg: weightKg(get(r, "declaredWeight"), get(r, "weightUnit"), headerLb),
      service,
      method: service ? normalizeService(service) : null,
      zone: zoneRaw ? normalizeZone(zoneRaw) : null,
      currency,
      destinatarioCompany: get(r, "reference"),
    };

    if (layout === "lines") {
      const net = cents(get(r, "amount"));
      if (net === null) {
        badAmounts++;
        continue;
      }
      const discount = cents(get(r, "discount"));
      const gross = cents(get(r, "gross"));
      const description = get(r, "chargeDescription");
      charges.push({
        ...base,
        chargeClass: classifyCharge(get(r, "chargeCode"), description),
        description: description ?? get(r, "chargeCode"),
        amountNetCents: net,
        // Only carry gross/discount when the file has those columns (see reconcile's hasDiscountData).
        ...(discount !== null || gross !== null
          ? { grossCents: gross ?? net + Math.abs(discount ?? 0), discountCents: discount !== null ? Math.abs(discount) : gross! - net }
          : {}),
      });
    } else {
      for (const col of chargeColumns) {
        const amt = cents(nonEmpty(r[col.index]));
        if (amt === null || amt === 0) continue;
        charges.push({ ...base, chargeClass: col.chargeClass, description: col.header, amountNetCents: amt });
      }
    }
  }

  if (charges.length === 0) throw new Error("No charge lines found in the invoice — check the column mapping.");
  if (badAmounts > 0) warnings.push(`${badAmounts} row(s) skipped: amount not a number.`);
  if (noTracking > 0) warnings.push(`${noTracking} row(s) without a tracking number ignored (headers/totals/blank).`);
  if (currencies.size > 1) warnings.push(`Invoice mixes currencies (${[...currencies].join(", ")}); amounts are summed as-is.`);
  const missing = (["billedWeight", "destination"] as InvoiceField[]).filter((f) => mapping[f] === undefined && !(f === "destination" && mapping.zone !== undefined));
  if (missing.length) warnings.push(`No ${missing.join(" / ")} column — those shipments can only be priced by wildcard rate-card lanes.`);
  if (invoiceNumber === null) {
    invoiceNumber = opts.fallbackInvoiceNumber ?? null;
    if (invoiceNumber) warnings.push(`No invoice-number column — using "${invoiceNumber}".`);
  }
  if (invoiceDate === null) {
    const dates = rows.map((r) => parseDateCell(get(r, "shipDate"))).filter((d): d is string => !!d).sort();
    invoiceDate = dates.at(-1) ?? null; // latest ship date as a proxy
  }

  return {
    sourceFormat: opts.sourceFormat ?? "csv",
    invoiceNumber,
    invoiceDate,
    charges,
    layout,
    header,
    mapping: mappingByName(header, mapping),
    ...(layout === "shipments" ? { chargeColumns: chargeColumns.map(({ header: h, chargeClass }) => ({ header: h, chargeClass })) } : {}),
    currency: currencies.size === 1 ? [...currencies][0]! : null,
    warnings,
    sample: rows.slice(0, 5).map((r) => Object.fromEntries(header.map((h, i) => [h || `col${i + 1}`, r[i] ?? ""]))),
  };
}
