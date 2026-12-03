-- Revenue side of unit economics: what you charged the merchant per shipment,
-- from the monthly breakdown.xlsx invoices. One row per charge line (label or
-- reweigh adjustment); the app SUMs per tracking. Money is integer euro-cents
-- (905 = €9.05), matching the rate-card table (`RATES_TABLE`).
--
-- The app reads this table read-only when present; override the
-- name with REVENUE_TABLE. Falls back to data/revenue.json if the table is absent.

CREATE TABLE IF NOT EXISTS revenue_breakdowns (
  tracking_id   text    NOT NULL,             -- UPS 1Z number (Logistics Tracking)
  merchant      text,                          -- merchant slug (folder / ecommerce id)
  customer_id   text,                          -- Stripe customer id
  period        text,                          -- invoice month, e.g. 'M 2024-12-01 - 2024-12-31'
  country       text,
  method        text,                          -- DROP_OFF_POINT | HOME_PICK_UP
  charge_type   text    NOT NULL,              -- 'label' | 'weight_adjustment'
  amount_cents  integer NOT NULL,              -- integer euro-cents
  currency      text    DEFAULT 'EUR'
);

CREATE INDEX IF NOT EXISTS breakdowns_tracking_idx
  ON revenue_breakdowns (tracking_id);

-- Load (psql), from the generated CSV:
--   \copy revenue_breakdowns
--     (tracking_id, merchant, customer_id, period, country, method, charge_type, amount_cents, currency)
--     FROM 'revenue-load.csv' WITH (FORMAT csv, HEADER true);
