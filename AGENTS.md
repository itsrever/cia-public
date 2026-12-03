# Working on CIA

This file briefs a coding assistant (or a new developer) on how to change CIA without breaking it. Read it before editing. The user-facing description of the product is in [README.md](README.md).

CIA audits parcel-carrier invoices: it prices each shipment against the customer's contract rate card, checks each extra charge against an agreed rate, and reports the differences. People use the numbers to claim money back from carriers, so a wrong number is worse than a missing feature.

## Commands

```bash
bun install            # once
bun run test           # all tests, a few seconds
bun run typecheck      # tsc --noEmit
bun run demo           # app on http://localhost:3000 with fictional data in data/demo
bun run demo:reset     # wipe data/demo and reseed
bun run serve          # app on the real data/ folder and .env
```

A change is finished when `bun run test` and `bun run typecheck` both pass and the change has a test of its own. For anything visible, also load it in `bun run demo` and look at it; the dashboard has no test coverage of its own beyond the API it calls.

## Rules that must hold

1. **Money is integer cents everywhere.** Parse to cents at the edge (`parseAmountToCents` in `src/normalize.ts`), compute in cents, format only for display or export. Never add, compare or store floating-point currency. Field names carrying money end in `Cents`.
2. **No real data in the repository.** Fixtures, examples, tests, comments and docs use invented merchants, tracking numbers, account numbers, prices and hostnames. If the user gives you a real invoice to work from, anonymise the rows before they go into a test: change tracking numbers, names and amounts, keep the structure. `data/` and `.env` are gitignored; never commit them or copy their contents elsewhere.
3. **External databases are read-only.** Queries against a user's database run inside `BEGIN READ ONLY` with a statement timeout (`src/generic/connection.ts`). Keep it that way, and never build SQL from request input except through the existing identifier check (`tableName` in `src/db.ts`) or bound parameters.
4. **The audit grain is one tracking number.** All of a shipment's transport lines are netted (credits and voids are negative) before comparing with the rate card. Don't audit line by line.
5. **Classification decides the audit.** A charge line's `chargeClass` (`FRT` transport, `FSC` fuel, `ACC` accessorial, `BRK` brokerage, `CUS` duties, `TAX`, `OTHER`) routes it: `FRT` is compared with the rate card, the rest with agreed extra-charge rates. Reclassifying a name changes results on every invoice that has it, so cover it with a test that shows the before and after.
6. **Stored invoices are re-audited, not re-parsed.** Uploads are parsed once and saved with their charge lines. After changing audit logic, existing invoices pick it up through `store.reaudit()`; after changing parsing, they don't until re-uploaded. Say which applies when you report a change.
7. **One dashboard file, no build step.** `public/index.html` holds all CSS and JavaScript. No framework, no bundler, no new UI library. Follow [docs/DESIGN.md](docs/DESIGN.md): use the existing CSS variables and component classes, escape every value that came from a file or the API with `escapeHtml`.
8. **Secrets stay out of responses and logs.** The saved database password is masked in every API response (`DbConnection.status`). Don't log request bodies of the connection endpoints.

## Where things are

| You want to change… | Look in |
|---|---|
| How an invoice file's columns are detected | `src/generic/invoiceImport.ts` (`INVOICE_SYNONYMS`, `INVOICE_EXCLUDE`), `src/generic/fields.ts` |
| How a charge line gets its class | `src/generic/invoiceImport.ts` (`CODE_CLASS`, `CLASS_KEYWORDS`, `classifyCharge`); user rules in `src/generic/chargeTypes.ts` |
| Rate-card file layouts | `src/generic/rateCardImport.ts` |
| Reading CSV/XLSX (delimiters, header row) | `src/generic/tabular.ts` |
| The transport audit itself | `src/reconcile.ts`, rate lookup in `src/rates.ts` |
| Extra-charge discovery, agreed rates, their audit | `src/generic/surcharges.ts` |
| Metrics page numbers, health score, dispute CSV | `src/generic/metrics.ts` |
| Ask CIA (prompt, model, built-in fallback) | `src/generic/assistant.ts` |
| HTTP endpoints | `src/generic/routes.ts` (carrier-agnostic), `src/server.ts` (UPS views, unit economics, exports) |
| Storage of invoices / carriers / DB connection | `src/store.ts`, `src/generic/carriers.ts`, `src/generic/connection.ts` |
| UPS billing export and PDF parsing | `src/ingest/` |
| Money, weight, date, country parsing | `src/normalize.ts` |
| Anything on screen | `public/index.html` (views are `show…()` functions that set `#view.innerHTML`) |
| Demo dataset | `scripts/demo-generate.ts` writes `examples/demo/`; `scripts/demo.ts` loads it |

Data flow for one upload: `parseAnyInvoice` (picks the UPS or generic parser) → `InvoiceCharge[]` → `InvoiceStore.add` → `reconcileInvoice` against the carrier's `RateCard` → `AuditResult[]` + summary, saved as `data/invoices/<id>.json`. Metrics and extra-charge audits are computed on request from the stored charges and results.

Each source file has a test file next to it (`x.ts` → `x.test.ts`). `src/server.test.ts` and `src/generic/routes.test.ts` start a real HTTP listener and are the place for end-to-end checks.

## Recipes

### Teach CIA a charge name it doesn't recognise

First decide whether this is one customer's data or something every install should know.

- **One customer's data:** add a rule to the charge dictionary, not to the code. Either `PUT /api/charge-types` with `{"types":[{"match":"…","class":"ACC","label":"…"}]}` against the running server (this also corrects and re-audits stored invoices), or edit `data/charge-types.json` and restart. `GET /api/charge-types` lists what is still unrecognised. Rule matching is in `ChargeTypeRegistry.classify`: normalised whole-word containment, longest rule wins.
- **Every install** (a common charge, a new language): extend `CLASS_KEYWORDS` in `src/generic/invoiceImport.ts`. Order matters there, first match wins: fuel is tested before the generic "surcharge", tax and duty before transport words. Add cases to `src/generic/invoiceImport.test.ts` for the new names and for a near-miss that must not match. If the charge should also land in a cost-breakdown category (label, customs, surcharges), check `chargeCategory` in `src/chargeAnalytics.ts`.

Pick the class from the table in the README. If a name could be transport or a fee, it is a fee: a fee misread as `FRT` produces false overcharges.

### Support a new carrier's invoice format

1. Get a sample and run it through `POST /api/invoices/preview` (or call `importGenericInvoice` in a test). The response shows the detected mapping, layout and warnings.
2. If a column wasn't found, add its header to the right list in `INVOICE_SYNONYMS` (lower-case, no accents; headers are normalised with `normHeader` before matching). If the wrong column was taken, add a word to `INVOICE_EXCLUDE` for that field.
3. If the charge names aren't recognised, see the recipe above.
4. Only if the file can't be expressed as rows and columns (a PDF, a nested layout) write a dedicated parser next to `src/ingest/` that returns `InvoiceParseResult`, and route to it from `parseAnyInvoice`.
5. Add a test with a handful of anonymised rows from the sample, asserting the mapping and a few parsed charges.

### Support a new rate-card layout

`importRateCard` in `src/generic/rateCardImport.ts` detects three layouts. Add header synonyms first; add a fourth layout only if the file's shape is new. Test with `src/generic/rateCardImport.test.ts`, including one `rateForCents` lookup on the imported card.

### Add a metric

Compute it in `computeInvoiceMetrics` (`src/generic/metrics.ts`) from `inv.results` and `inv.charges`, in cents or plain numbers. It reaches the API through `/api/invoices/:id/metrics`, where `withMoney` adds a formatted twin for every `…Cents` field. Render it in `showMetrics()` in `public/index.html`. If Ask CIA should know about it, add it to `compact()` in `src/generic/assistant.ts`. Rollup ids (`month:…`, `carrier:…`) go through the same function, so make sure the metric still means something when several invoices are merged.

### Add an audit rule

Transport rules go in `reconcileTracking` (`src/reconcile.ts`); the result is one `Classification` per tracking. A new kind of finding usually fits better as a flag next to the classification (see `isNoDiscount`, `isAccountMismatch`) than as a new classification, because every summary, filter and export enumerates the classifications. Extra-charge rules go in `auditSurcharges` (`src/generic/surcharges.ts`); a new way of pricing a charge is a new `SurchargeBasis`.

### Add an endpoint

Carrier-agnostic endpoints go in `registerGenericRoutes`. Validate input, return `{ error }` with a 4xx through the local `fail` helper, and wrap money-bearing responses in `withMoney`. Add the case to `src/generic/routes.test.ts`.

### Change the Claude calls

Both calls use the Anthropic TypeScript SDK and read credentials from the environment (`ANTHROPIC_API_KEY`). The app must keep working with no key: Ask CIA falls back to `builtInAnswer`, classification returns 409 with the list to classify by hand. Keep the data block of the Ask CIA prompt stable between turns (it is cached), and keep classification on structured output (`output_config.format` with the JSON schema in `chargeTypes.ts`) so the response always parses.

## Reporting back

When you finish, say what changed, which tests cover it, whether stored invoices need a re-audit or a re-upload to show it (rule 6), and anything you could not verify, such as a Claude call you had no key to run.
