// Verify the read-only company DB connection without printing any
// secret or any row data. Usage: set RATES_DB_URL in .env, then: bun run db:check
//
// Confirms: (1) we can connect, (2) the rate card loads (lane count),
// (3) the process_info dedup query uses an index (EXPLAIN plan, no rows).

import { dbConfigured, createPoolFromEnv, loadRateCardFromDb, shipmentsTable } from "../src/db.js";

if (!dbConfigured()) {
  console.error("Company DB not configured. Add to .env (discrete vars preferred):");
  console.error("  RATES_DB_HOST=<your-db-host>");
  console.error("  RATES_DB_PORT=5432");
  console.error("  RATES_DB_NAME=<dbname>");
  console.error("  RATES_DB_USER=<read-only user>");
  console.error("  RATES_DB_PASSWORD=<password>   # special chars OK, no encoding needed");
  console.error("  # RATES_DB_SSL=require (default) | verify | off");
  process.exit(1);
}

const pool = createPoolFromEnv();
try {
  const t0 = Date.now();
  const card = await loadRateCardFromDb(pool);
  console.log(`✓ connected to company DB`);
  console.log(`✓ rate card loaded: ${card.laneCount} lanes (tier=${process.env.RATES_TIER_VALUE ?? "INTERNAL"}${process.env.RATES_VERSION ? `, version=${process.env.RATES_VERSION}` : ""}) in ${Date.now() - t0}ms`);
  if (card.laneCount === 0) console.log("  ⚠ 0 lanes — check the tier/version filter or table contents");

  // EXPLAIN only — no rows returned, nothing sensitive printed.
  const sample = Array.from({ length: 200 }, (_, i) => `1ZSAMPLE${String(i).padStart(12, "0")}`);
  const plan = await pool.query<{ "QUERY PLAN": string }>(
    `EXPLAIN SELECT DISTINCT ON (tracking_id) tracking_id, ecommerce_id, return_method
     FROM ${shipmentsTable()}
     WHERE tracking_id = ANY($1::text[])
     ORDER BY tracking_id, created_at DESC NULLS LAST`,
    [sample],
  );
  const planText = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
  const usesIndex = /Index|Bitmap/.test(planText) && !/Seq Scan on .*process_info/.test(planText);
  console.log(`process_info lookup plan ${usesIndex ? "✓ uses an index" : "⚠ appears to SEQ SCAN — ask DBA to index tracking_id or use a read replica"}:`);
  console.log(planText.split("\n").map((l) => "  " + l).join("\n"));
} catch (e) {
  console.error("✗ DB check failed:", (e as Error).message);
  process.exit(1);
} finally {
  await pool.end();
}
