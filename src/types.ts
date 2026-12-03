// Shared domain types for the carrier invoice audit engine.
//
// Money is ALWAYS integer cents end-to-end. Euros (€X.XX) appear only at the
// display/export edge — never in the math.

/** UPS billing-export charge classification codes (`Código de clasificación de cargo`). */
export type ChargeClass = "FRT" | "FSC" | "ACC" | "BRK" | "TAX" | "EXM" | "CUS" | "OTHER";

/** A single charge line parsed from an invoice (xlsx/CSV or PDF), normalized. */
export interface InvoiceCharge {
  trackingNumber: string;
  chargeClass: ChargeClass; // FRT = the transport line we audit
  description?: string | null; // human label, e.g. "Transporte", "Cargo Combustible"
  amountNetCents: number; // NET (signed): charges +, credits/voids -. gross - discount.
  grossCents?: number; // list/gross before the tier discount
  discountCents?: number; // tier discount (gross - net)
  originIso2: string | null;
  destinationIso2: string | null;
  billedWeightKg: number | null; // Peso facturado (what UPS charged on)
  declaredWeightKg?: number | null; // Peso indicado (what we declared) — reweigh check
  service?: string | null; // UPS service level, e.g. "WW Express Saver", "TB Standard" (PDF only — no xlsx/CSV column exists for this yet)
  destinatarioCompany: string | null; // merchant fallback when DB map misses
  blockTotalCents?: number | null; // the shipment block's printed "Total Cargos" (primary charge only)
  // Generic-carrier fields (set by the generic invoice parser; UPS parsers leave them unset).
  method?: string | null; // service/method taken from the invoice itself (used when no DB meta resolves one)
  zone?: string | null; // carrier zone, used as a destination fallback for zone-priced rate cards
  currency?: string | null; // ISO-4217 code when the invoice states one
}

/** A row of the signed rate card (the rate-card table (`RATES_TABLE`)), pre-filtered. */
export interface RateRow {
  origin: string; // ISO-2 (or "*" = any origin)
  destination: string; // ISO-2, a carrier zone, or "*" = any destination
  method: string; // DROP_OFF_POINT | HOME_PICK_UP | a service name | "*" = any
  kg: number; // tier (ceiling)
  logisticsCostCents: number; // integer cents
}

/** Merchant + method for a tracking, from the shipments table (`MERCHANT_TABLE`) (deduped 1:1). */
export interface ShipmentMeta {
  merchant: string | null; // ecommerce_id
  method: string | null; // return_method
  processId?: string | null; // process_id (e.g. retp_…) — links to Backoffice
}

export type Classification =
  | "OVERCHARGE"
  | "MATCH"
  | "UNDERCHARGE"
  | "NO_CONTRACT_RATE"
  | "CUSTOMS" // no transport line; UPS-billed customs duty (Aranceles). Not transport-audited.
  | "MISSING_FIELDS";

/** The audit verdict for one tracking (audit grain = per tracking). */
export interface AuditResult {
  trackingNumber: string;
  merchant: string | null;
  processId?: string | null; // process_id from process_info (Backoffice link)
  originIso2: string | null;
  destinationIso2: string | null;
  method: string | null;
  billedWeightKg: number | null;
  service: string | null; // UPS service level, e.g. "WW Express Saver", "TB Standard" — null for xlsx/CSV-sourced invoices
  billedNetCents: number; // netted over the tracking's FRT lines (signed)
  transportGrossCents?: number; // FRT gross (before tier discount)
  transportDiscountCents?: number; // FRT tier discount (0 => UPS applied no discount)
  expectedCents: number | null; // null => no contract rate
  deltaCents: number | null; // billed - expected (null when no expected)
  classification: Classification;
}
