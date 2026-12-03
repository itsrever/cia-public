// Read-only connector to the company DB (through a read-only user): the signed rate card
// and process_info. Behind the same RateCard / ShipmentMeta shapes the rest of
// the engine already uses — selected at runtime by the presence of RATES_DB_URL.
//
// NOTE: this path requires live creds to exercise. The rate card is
// filtered by RATES_TIER_VALUE (and RATES_VERSION when set); process_info is deduped 1:1 via DISTINCT ON ... ORDER BY created_at DESC.

import { Pool, type PoolConfig } from "pg";
import { buildRateCard, type RateCard } from "./rates.js";
import { buildMerchantMap, type ProcessInfoRow } from "./merchants.js";
import { RevenueStore, type RevenueEntry } from "./revenue.js";
import type { ShipmentMeta } from "./types.js";

/** True if the company DB is configured (discrete vars OR a URL). */
export function dbConfigured(): boolean {
  return Boolean(process.env.RATES_DB_HOST || process.env.RATES_DB_URL);
}

// RDS needs SSL. Default to encrypted-without-CA-verification (works against
// RDS out of the box); RATES_DB_SSL=verify to enforce the CA, =off to disable.
function sslOption(): PoolConfig["ssl"] {
  const mode = (process.env.RATES_DB_SSL ?? "require").toLowerCase();
  if (mode === "off") return undefined;
  return { rejectUnauthorized: mode === "verify" };
}

/**
 * Build a pool from discrete RATES_DB_* vars (preferred — no URL-encoding of
 * passwords with special characters) or a single RATES_DB_URL.
 */
export function createPoolFromEnv(): Pool {
  const base: PoolConfig = {
    application_name: "carrier-invoice-audit",
    max: 4,
    ssl: sslOption(),
    connectionTimeoutMillis: 10_000, // fail fast if the host/network is blocked
  };
  if (process.env.RATES_DB_HOST) {
    return new Pool({
      ...base,
      host: process.env.RATES_DB_HOST,
      port: Number(process.env.RATES_DB_PORT ?? 5432),
      database: process.env.RATES_DB_NAME,
      user: process.env.RATES_DB_USER,
      password: process.env.RATES_DB_PASSWORD,
    });
  }
  if (process.env.RATES_DB_URL) {
    return new Pool({ ...base, connectionString: process.env.RATES_DB_URL });
  }
  throw new Error("No company DB configured (set RATES_DB_HOST/... or RATES_DB_URL)");
}

// Table names come from the private .env so the repo carries no internal schema.
// Each must be a plain identifier or schema.table.
function tableName(envVar: string, fallback: string): string {
  const t = process.env[envVar]?.trim() || fallback;
  if (!/^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)?$/.test(t)) throw new Error(`invalid ${envVar}: ${t}`);
  return t;
}
export const ratesTable = () => tableName("RATES_TABLE", "rate_card");
export const shipmentsTable = () => tableName("MERCHANT_TABLE", "shipments");

// Optional version filter (RATES_VERSION): pin the rate-card version in .env.
function rateSql(): { sql: string; versioned: boolean } {
  const versioned = Boolean(process.env.RATES_VERSION?.trim());
  return {
    sql: `SELECT origin, destination, carrier, method, kg, logistics_cost FROM ${ratesTable()} WHERE tier = $1${versioned ? " AND version = $2" : ""}`,
    versioned,
  };
}

/**
 * Load one tier's rate card (few hundred rows) into an in-memory Map.
 * Defaults to INTERNAL (REVER's negotiated rate) — pass "TIER1" etc. to load
 * one of UPS's standard published tiers instead, as a benchmark reference.
 */
export async function loadRateCardFromDb(pool: Pool, tier: string = process.env.RATES_TIER_VALUE ?? "INTERNAL"): Promise<RateCard> {
  const { rows } = await pool.query<{
    origin: string;
    destination: string;
    carrier: string;
    method: string;
    kg: string | number;
    logistics_cost: string | number;
  }>(rateSql().sql, rateSql().versioned ? [tier, Number(process.env.RATES_VERSION)] : [tier]);
  return buildRateCard(rows);
}

// The invoice's UPS 1Z number lives in EITHER tracking_id or carrier_tracking_id
// (UPS Returns shipments are commonly keyed under carrier_tracking_id with a null
// tracking_id), so match both. Newest-first; buildMerchantMap keeps the first seen.
const piSql = () => `
  SELECT tracking_id, carrier_tracking_id, ecommerce_id, return_method, process_id
  FROM ${shipmentsTable()}
  WHERE tracking_id = ANY($1::text[]) OR carrier_tracking_id = ANY($1::text[])
  ORDER BY created_at DESC NULLS LAST`;

/** Fetch merchant + method for exactly this invoice's trackings, deduped 1:1. */
export async function fetchMerchantMapFromDb(
  pool: Pool,
  trackings: string[],
): Promise<Map<string, ShipmentMeta>> {
  if (trackings.length === 0) return new Map();
  const want = new Set(trackings);
  const { rows } = await pool.query<{
    tracking_id: string | null;
    carrier_tracking_id: string | null;
    ecommerce_id: string | null;
    return_method: string | null;
    process_id: string | null;
  }>(piSql(), [trackings]);
  // Register each row under whichever column matched the invoice's tracking number
  // (the row may carry the 1Z in tracking_id, carrier_tracking_id, or both).
  const piRows: ProcessInfoRow[] = [];
  for (const r of rows) {
    const base = { ecommerceId: r.ecommerce_id, returnMethod: r.return_method, processId: r.process_id };
    if (r.tracking_id && want.has(r.tracking_id)) piRows.push({ trackingId: r.tracking_id, ...base });
    if (r.carrier_tracking_id && r.carrier_tracking_id !== r.tracking_id && want.has(r.carrier_tracking_id)) {
      piRows.push({ trackingId: r.carrier_tracking_id, ...base });
    }
  }
  return buildMerchantMap(piRows);
}

// Revenue ("what we charged the merchant"), one row per label / weight-adjustment
// line (see scripts/revenue-schema.sql). Loaded whole at startup like the rate
// card, aggregated to one RevenueEntry per tracking. Table name is env-overridable.
const REVENUE_TABLE = process.env.REVENUE_TABLE ?? "revenue_breakdowns";

export async function loadRevenueFromDb(pool: Pool): Promise<RevenueStore> {
  if (!/^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)?$/.test(REVENUE_TABLE)) {
    throw new Error(`invalid REVENUE_TABLE: ${REVENUE_TABLE}`);
  }
  const { rows } = await pool.query<{
    tracking_id: string;
    merchant: string | null;
    customer_id: string | null;
    period: string | null;
    country: string | null;
    method: string | null;
    charge_type: string;
    amount_cents: string | number;
  }>(`SELECT tracking_id, merchant, customer_id, period, country, method, charge_type, amount_cents FROM ${REVENUE_TABLE}`);

  const map = new Map<string, RevenueEntry>();
  for (const r of rows) {
    const t = r.tracking_id;
    if (!t) continue;
    let e = map.get(t);
    if (!e) { e = { trackingNumber: t, labelCents: 0, adjustmentCents: 0, country: null, method: null, sources: [] }; map.set(t, e); }
    const amt = Number(r.amount_cents) || 0;
    const isAdj = r.charge_type === "weight_adjustment";
    if (isAdj) e.adjustmentCents += amt; else e.labelCents += amt;
    if (r.country && !e.country) e.country = r.country;
    if (r.method && !e.method) e.method = r.method;
    e.sources.push({ merchant: r.merchant ?? "?", period: r.period ?? "?", customer: r.customer_id ?? "?", labelCents: isAdj ? 0 : amt, adjustmentCents: isAdj ? amt : 0 });
  }
  return new RevenueStore(map);
}
