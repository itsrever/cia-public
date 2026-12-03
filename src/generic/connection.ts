// User-configurable database connection (set from the UI, persisted to
// data/connection.json). Any Postgres-wire database works (Postgres, Aurora,
// Redshift, Supabase, Neon, CockroachDB, TimescaleDB...).
//
// What it powers:
//   * schema browsing (tables / columns) so the user can find their data,
//   * importing a carrier rate card from a SQL query (snapshot into a carrier),
//   * a shipment-metadata query (tracking -> merchant / method) that enriches
//     every invoice audit -- the generic version of the shipments table (`MERCHANT_TABLE`).
//
// Every user query runs inside a READ ONLY transaction with a statement
// timeout and a row cap: the app never writes to a connected database.

import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { Pool, type PoolConfig } from "pg";
import type { ShipmentMeta } from "../types.js";
import { detectColumns, normHeader } from "./fields.js";

export interface ConnectionConfig {
  kind: "postgres";
  url?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  ssl?: "require" | "verify" | "off";
  /** SELECT returning tracking + merchant [+ method] rows; `$1` is bound to the invoice's tracking numbers (text[]). */
  metaQuery?: string;
  label?: string;
}

export interface ConnectionStatus {
  configured: boolean;
  connected: boolean;
  config: Omit<ConnectionConfig, "password"> & { password?: string };
  serverVersion?: string;
  error?: string;
  metaQueryEnabled: boolean;
}

const MAX_ROWS = 50_000;
const STATEMENT_TIMEOUT_MS = 30_000;

export const META_TEMPLATE = `-- $1 = this invoice's tracking numbers (text[])
SELECT tracking_number AS tracking, merchant_name AS merchant, shipping_method AS method
FROM shipments
WHERE tracking_number = ANY($1::text[])`;

function maskUrl(url: string): string {
  return url.replace(/(\/\/[^:/@]+:)([^@]*)@/, "$1••••@");
}

export class DbConnection {
  private config: ConnectionConfig | null = null;
  private pool: Pool | null = null;
  private lastError: string | undefined;
  private serverVersion: string | undefined;

  constructor(private readonly persistPath?: string) {}

  async restore(): Promise<boolean> {
    if (!this.persistPath) return false;
    try {
      this.config = JSON.parse(await readFile(this.persistPath, "utf8")) as ConnectionConfig;
      return true;
    } catch {
      return false;
    }
  }

  get configured(): boolean {
    return this.config !== null;
  }

  get hasMetaQuery(): boolean {
    return !!this.config?.metaQuery?.trim();
  }

  private poolConfig(c: ConnectionConfig): PoolConfig {
    const mode = c.ssl ?? "require";
    const base: PoolConfig = {
      application_name: "carrier-invoice-audit",
      max: 3,
      connectionTimeoutMillis: 10_000,
      ...(mode === "off" ? {} : { ssl: { rejectUnauthorized: mode === "verify" } }),
    };
    if (c.url) return { ...base, connectionString: c.url };
    if (!c.host) throw new Error("connection needs a url or a host");
    return { ...base, host: c.host, port: c.port ?? 5432, database: c.database, user: c.user, password: c.password };
  }

  private getPool(): Pool {
    if (!this.config) throw new Error("No database connected. Configure one in Setup → Data connection.");
    if (!this.pool) {
      this.pool = new Pool(this.poolConfig(this.config));
      this.pool.on("error", (e) => {
        this.lastError = e.message;
      });
    }
    return this.pool;
  }

  /** Save a new config (keeps the stored password when the new one is blank/masked) and test it. */
  async configure(next: ConnectionConfig): Promise<ConnectionStatus> {
    const keepPw = !next.password || /^•+$/.test(next.password);
    const merged: ConnectionConfig = {
      ...next,
      kind: "postgres",
      ...(keepPw && this.config?.password ? { password: this.config.password } : {}),
    };
    if (merged.url && /••••@/.test(merged.url) && this.config?.url) merged.url = this.config.url;
    await this.closePool();
    this.config = merged;
    if (this.persistPath) {
      await mkdir(dirname(this.persistPath), { recursive: true });
      await writeFile(this.persistPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
    }
    return this.test();
  }

  /** Update only the shipment-metadata query. */
  async setMetaQuery(sql: string | null): Promise<void> {
    if (!this.config) throw new Error("connect a database first");
    this.config = { ...this.config, ...(sql ? { metaQuery: sql } : {}) };
    if (!sql) delete this.config.metaQuery;
    if (this.persistPath) await writeFile(this.persistPath, JSON.stringify(this.config, null, 2), { mode: 0o600 });
  }

  async disconnect(): Promise<void> {
    await this.closePool();
    this.config = null;
    this.serverVersion = undefined;
    this.lastError = undefined;
    if (this.persistPath) await unlink(this.persistPath).catch(() => {});
  }

  private async closePool(): Promise<void> {
    const p = this.pool;
    this.pool = null;
    if (p) await p.end().catch(() => {});
  }

  async test(): Promise<ConnectionStatus> {
    if (!this.config) return this.status();
    try {
      const { rows } = await this.getPool().query<{ version: string }>("SELECT version() AS version");
      this.serverVersion = rows[0]?.version;
      this.lastError = undefined;
    } catch (e) {
      this.lastError = (e as Error).message;
      this.serverVersion = undefined;
    }
    return this.status();
  }

  status(): ConnectionStatus {
    const c = this.config;
    const config = c
      ? { ...c, ...(c.password ? { password: "••••••••" } : {}), ...(c.url ? { url: maskUrl(c.url) } : {}) }
      : { kind: "postgres" as const };
    return {
      configured: !!c,
      connected: !!c && !!this.serverVersion && !this.lastError,
      config,
      ...(this.serverVersion ? { serverVersion: this.serverVersion } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      metaQueryEnabled: this.hasMetaQuery,
    };
  }

  /** Run a user query read-only (READ ONLY txn + timeout + row cap). */
  async query(sql: string, params: unknown[] = [], maxRows = MAX_ROWS): Promise<{ fields: string[]; rows: Record<string, unknown>[]; truncated: boolean }> {
    const trimmed = sql.trim().replace(/;+\s*$/, "");
    if (!trimmed) throw new Error("empty query");
    if (/;\s*\S/.test(trimmed.replace(/'[^']*'/g, "''").replace(/--[^\n]*/g, ""))) throw new Error("one statement at a time");
    const client = await this.getPool().connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      const res = await client.query(trimmed, params);
      const rows = (res.rows as Record<string, unknown>[]) ?? [];
      return { fields: (res.fields ?? []).map((f) => f.name), rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  async tables(): Promise<Array<{ schema: string; table: string; type: string }>> {
    const { rows } = await this.query(
      `SELECT table_schema AS schema, table_name AS "table", table_type AS type
       FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_schema NOT LIKE 'pg_toast%'
       ORDER BY 1, 2 LIMIT 2000`,
    );
    return rows as Array<{ schema: string; table: string; type: string }>;
  }

  async columns(schema: string, table: string): Promise<Array<{ column: string; type: string }>> {
    const { rows } = await this.query(
      `SELECT column_name AS "column", data_type AS type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schema, table],
    );
    return rows as Array<{ column: string; type: string }>;
  }

  /** Resolve tracking -> merchant/method with the configured metaQuery. Unknown trackings are simply absent. */
  async resolveMeta(trackings: string[]): Promise<Map<string, ShipmentMeta>> {
    const out = new Map<string, ShipmentMeta>();
    if (!this.config?.metaQuery || trackings.length === 0) return out;
    // Chunk to keep the bound array reasonable on very large invoices.
    for (let i = 0; i < trackings.length; i += 20_000) {
      const chunk = trackings.slice(i, i + 20_000);
      const { fields, rows } = await this.query(this.config.metaQuery, [chunk], 1_000_000);
      for (const [t, m] of metaRowsToMap(fields, rows)) if (!out.has(t)) out.set(t, m);
    }
    return out;
  }
}

/** Map an arbitrary result set onto tracking -> ShipmentMeta by column-name detection. First row per tracking wins. */
export function metaRowsToMap(fields: string[], rows: Record<string, unknown>[]): Map<string, ShipmentMeta> {
  const m = detectColumns(fields, {
    tracking: ["tracking", "tracking id", "tracking_id", "tracking number", "carrier tracking id", "awb", "waybill", "parcel id"],
    merchant: ["merchant", "ecommerce id", "ecommerce_id", "customer", "client", "shop", "store", "account", "brand"],
    method: ["method", "return method", "return_method", "service", "shipping method", "service level"],
    processId: ["process id", "process_id", "order id", "shipment id", "id"],
  });
  const out = new Map<string, ShipmentMeta>();
  if (m.tracking === undefined) {
    throw new Error(`metadata query must return a tracking column (got: ${fields.join(", ")}); alias it AS tracking`);
  }
  const str = (v: unknown) => (v == null || String(v).trim() === "" ? null : String(v).trim());
  for (const r of rows) {
    const t = str(r[fields[m.tracking]!]);
    if (!t || out.has(t)) continue;
    out.set(t, {
      merchant: m.merchant !== undefined ? str(r[fields[m.merchant]!]) : null,
      method: m.method !== undefined ? (str(r[fields[m.method]!])?.toUpperCase() ?? null) : null,
      processId: m.processId !== undefined ? str(r[fields[m.processId]!]) : null,
    });
  }
  return out;
}

/** Result rows -> string grid (header + cells) so the rate-card importer can read a SQL result like a file. */
export function rowsToGrid(fields: string[], rows: Record<string, unknown>[]): string[][] {
  const cell = (v: unknown) => (v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v));
  return [fields, ...rows.map((r) => fields.map((f) => cell(r[f])))];
}

export const _test = { maskUrl, normHeader };
