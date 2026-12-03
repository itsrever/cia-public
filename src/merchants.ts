// Merchant + method source. In production this reads the shipments table (`MERCHANT_TABLE`),
// deduped 1:1 per tracking via DISTINCT ON (tracking_id) ORDER BY created_at DESC.
// Here we model that dedup as a pure function so the rule is tested independently
// of the DB; the live DB connector feeds the same shape in.

import type { ShipmentMeta } from "./types.js";

export interface ProcessInfoRow {
  trackingId: string;
  ecommerceId: string | null;
  returnMethod: string | null;
  processId?: string | null; // process_id (retp_…) for the Backoffice link
  createdAt?: string | null; // ISO; used to pick the latest when a tracking repeats
}

/**
 * Collapse process_info rows to one ShipmentMeta per tracking, keeping the row
 * with the latest createdAt (mirrors DISTINCT ON ... ORDER BY created_at DESC).
 * Rows without createdAt keep first-seen order as the tiebreak.
 */
export function buildMerchantMap(rows: ProcessInfoRow[]): Map<string, ShipmentMeta> {
  const chosen = new Map<string, ProcessInfoRow>();
  for (const row of rows) {
    const prev = chosen.get(row.trackingId);
    if (!prev) {
      chosen.set(row.trackingId, row);
      continue;
    }
    if (isNewer(row.createdAt, prev.createdAt)) chosen.set(row.trackingId, row);
  }
  const out = new Map<string, ShipmentMeta>();
  for (const [tracking, row] of chosen) {
    out.set(tracking, { merchant: row.ecommerceId, method: row.returnMethod, processId: row.processId ?? null });
  }
  return out;
}

function isNewer(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null) return false; // no timestamp can't beat an existing pick
  if (b == null) return true;
  return a > b; // ISO-8601 strings compare lexicographically by time
}
