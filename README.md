# CIA: Carrier Invoice Audit

CIA checks what your parcel carriers billed you against what your contracts say they should have billed. You give it a carrier's rate card and its invoices; it prices every shipment, flags the overcharges, checks each extra charge (fuel, residential, remote area and so on) against the rate you agreed, and gives you a dispute file to send back to the carrier.

It works with any carrier whose invoices come as CSV or XLSX. UPS billing exports and UPS PDF invoices have dedicated parsers.

- [Try it in two minutes](#try-it-in-two-minutes)
- [Use it with your own data](#use-it-with-your-own-data)
- [When an invoice has a charge CIA doesn't know](#when-an-invoice-has-a-charge-cia-doesnt-know)
- [Change CIA with your own LLM](#change-cia-with-your-own-llm)
- [Configuration](#configuration)
- [Run it for a team](#run-it-for-a-team)
- [Publishing a copy of this repository](#publishing-a-copy-of-this-repository)
- [API](#api) · [Project layout](#project-layout)

## Try it in two minutes

You need [Bun](https://bun.sh).

```bash
bun install
```

```bash
bun run demo
```

Open http://localhost:3000/#/setup. The demo loads three fictional carriers (GLS, DHL Express, SEUR) with their rate cards and three months of invoices, with overcharges, reweighs, double billing and uncovered lanes planted for the app to find. Nothing in it is real. The walkthrough is in [examples/demo/README.md](examples/demo/README.md); `bun run demo:reset` wipes the demo data and loads it again.

## Use it with your own data

```bash
cp .env.example .env
```

```bash
bun run serve
```

Then open http://localhost:3000/#/setup and work down the page:

1. **Connect a database (optional).** Any Postgres-compatible database. CIA uses it to look up the merchant and service for each tracking number, and to import rate cards with a `SELECT`. Every query runs in a read-only transaction with a 30-second timeout. Skip this step if your invoices already carry everything you need.
2. **Add a carrier and its rate card.** Upload the rate card as CSV or XLSX, or import it from the database. Three layouts are detected on their own: one row per lane and weight, a weight × destination (or zone) matrix, and a destination × weight-band matrix. Headers are understood in English, Spanish, French, German and Italian. Weights are tier ceilings (`0-1 kg` means "up to 1 kg").
3. **Upload an invoice for that carrier.** Preview first: CIA shows which column it took for tracking number, weight, amount and so on, and you can correct any of them before importing. Both common shapes work: one row per charge line, or one row per shipment with a column per charge.
4. **Set the agreed extra-charge rates.** CIA lists every extra charge it found on the carrier's invoices and how each one appears to be charged (a fixed fee, a percentage of transport, or per kg). Enter the rate you agreed, or import a price list such as `Fuel surcharge,14.5%` / `Residential,2.10` / `Oversize,0.35/kg`. From then on each of those lines is checked too.
5. **Read the results.** Each invoice has a Metrics page: a health score, recoverable overcharge, contract coverage, reweighs, duplicates, lanes with no contract rate, breakdowns by route, service and merchant, and a **Dispute CSV**. The Setup page compares carriers side by side.
6. **Ask CIA.** The chat button answers questions about an invoice, a carrier or all carriers. With an Anthropic API key on the server it uses Claude; without one, a built-in analyst answers from the same numbers.

Everything you upload is stored as JSON under `data/` (gitignored). Back that folder up; delete it to start over.

A second mode, **Audit REVER** in the header, is a unit-economics view: upload what you charged your own customers per shipment and CIA shows the margin against what the carrier billed. It expects a specific monthly breakdown workbook (see `src/ingest/breakdown.ts`), so treat it as an example to adapt rather than a general feature.

## When an invoice has a charge CIA doesn't know

Carriers invent charge names all the time. CIA sorts every charge line into one of a few classes, because the class decides how the line is audited:

| Class | Meaning | How it is audited |
|---|---|---|
| `FRT` | Transport: the base price of moving the parcel | Against the rate card |
| `FSC` | Fuel surcharge | Against the agreed extra-charge rate |
| `ACC` | Any other extra charge (residential, remote area, oversize, label…) | Against the agreed extra-charge rate |
| `BRK` | Customs brokerage or clearance fee | Against the agreed extra-charge rate |
| `CUS`, `TAX` | Duties and VAT passed through at cost | Shown, not audited |
| `OTHER` | CIA could not tell | Shown, not audited until you say what it is |

A line gets its class from the carrier's charge code if it has a known one, otherwise from keywords in its description in five languages. A name that matches nothing becomes `OTHER`. A name can also match the wrong keyword: a fee called "Express desk fee" contains a transport word, so it would be read as transport and compared with the rate card.

You fix both cases the same way, by adding a rule to the **charge dictionary**. A rule says "when the charge name contains these words, it is this class". Rules beat the built-in keywords, apply to every future invoice, and the invoices already uploaded are corrected and re-audited when you save one. There are three ways to add rules.

**In the app.** Setup shows a *Charge names* card whenever something was not recognised. Pick what each charge is and save.

**With Claude.** Set `ANTHROPIC_API_KEY` on the server and the same card gets a *Classify with Claude* button. Claude reads the unrecognised names with their line counts and totals, classifies the ones it is confident about, and CIA saves those as rules marked "added by Claude" with a one-line reason, so you can review or remove them. Names it is unsure about stay in the list for you. To see the suggestions before anything is saved:

```bash
curl -X POST 'http://localhost:3000/api/charge-types/recognise?dryRun=1'
```

**By editing the file, or through the API.** The dictionary is one JSON file, `data/charge-types.json`, which a person, a script or a coding assistant can write:

```json
{
  "types": [
    { "match": "tasa ecologica", "class": "ACC", "label": "Eco tax" },
    { "match": "express desk fee", "class": "ACC" },
    { "match": "gestion aduanera", "class": "BRK", "note": "SEUR's clearance fee" }
  ]
}
```

`match` is compared without case, accents, digits or punctuation, as whole words, so `"tasa ecologica"` matches `TASA ECOLÓGICA 2026` but not `tasas ecologicas`. It can also be a charge code. When several rules match, the longest one wins. The file is read at startup; to add rules to a running server and re-audit what is stored, use the API instead:

```bash
curl -X PUT http://localhost:3000/api/charge-types -H 'content-type: application/json' \
  -d '{"types":[{"match":"tasa ecologica","class":"ACC","label":"Eco tax"}]}'
```

`GET /api/charge-types` returns the rules, the class list, and everything still unrecognised with its line count and total.

Classifying a charge tells CIA what kind of charge it is. To have its amount checked, it also needs an agreed rate (step 4 above).

If a whole family of names is missing, for example a language CIA has no keywords for, that belongs in the code, in the keyword table in `src/generic/invoiceImport.ts`. The next section covers how to have an LLM make that kind of change.

## Change CIA with your own LLM

The codebase is set up so a coding assistant can change any part of it and know whether it broke something.

- **[AGENTS.md](AGENTS.md)** is the briefing: how the code is laid out, the rules that must not be broken (money is integer cents, the company database is read-only, no real data in the repository), the commands to run, and step-by-step recipes for the common changes. Claude Code reads it through `CLAUDE.md`; Cursor, Codex, Copilot and most other assistants read `AGENTS.md` directly. If yours doesn't, tell it to read that file first.
- **The tests are the safety net.** `bun run test` runs about 250 tests in a few seconds and `bun run typecheck` checks types. AGENTS.md tells the assistant to run both before it calls a change finished and to add a test with each change.
- **The demo is the proving ground.** `bun run demo` gives the assistant a realistic dataset to try a change against without touching your data.

To start, open the repository in your assistant and ask in plain language. Requests like these work well, because they say what you want to see and give the assistant something to check against:

- "Our new carrier's invoice is in `~/Downloads/acme-march.csv`. Import fails with 'No tracking-number column found'. Make CIA read this format and add a test with a few anonymised rows from it."
- "Add a metric to the Metrics page: share of shipments delivered to islands, by carrier. Canary Islands and Balearics count as islands."
- "Polish invoices use 'opłata paliwowa' for fuel and 'dopłata' for surcharges. Teach the importer Polish charge names and column headers."
- "Add a per-carrier rule: any shipment under 0.5 kg billed at the 1 kg tier should be flagged."

Three things keep this safe. Give the assistant sample files with customer names and tracking numbers changed, since whatever it puts in a test fixture ends up in the repository. Let it work on a branch and read the diff before merging. And keep your real `data/` folder and `.env` out of its reach if you don't want it reading them; both are gitignored, so they are never committed either way.

The LLM inside the running app is separate from the one editing the code. It is Claude, used for two things: answering questions in Ask CIA and classifying unrecognised charge names. Both are optional. Ask CIA sends Anthropic the metrics of the invoice or carrier you are asking about, which include route, merchant and tracking-number detail for the top issues; classification sends the unrecognised charge names with their counts and totals. Neither sends database credentials or the uploaded files. The code is in two small files, `src/generic/assistant.ts` and `src/generic/chargeTypes.ts`; change the prompts there, and the model with `CIA_ASK_MODEL`.

## Configuration

Everything is optional and documented in [.env.example](.env.example). The settings most installs touch:

| Variable | What it does |
|---|---|
| `PORT` | Port to listen on (default 3000). |
| `CIA_BASIC_AUTH` | `user:password` login for the whole app. Unset means no login. |
| `ANTHROPIC_API_KEY` | Turns on Claude for Ask CIA and charge-name classification. |
| `OVERCHARGE_TOLERANCE_CENTS` | How many cents of difference still count as a match on the default card. Each carrier has its own setting in Setup. |
| `INVOICES_DIR`, `CARRIERS_DIR`, `CHARGE_TYPES_FILE`, `CONNECTION_FILE` | Where data is stored, if not under `./data`. |

There is also a built-in "default" carrier that can load its rate card and shipment lookup from a Postgres database at startup (`RATES_DB_*`, `RATES_TABLE`, `MERCHANT_TABLE`). It exists for one particular setup; new installs are better served by adding carriers in Setup.

## Run it for a team

CIA is a single process with its data in a folder, so any always-on machine works. Two things to get right:

- **Access.** Out of the box there is no login: anyone who can reach the port can read every invoice, change rate cards, and run read-only queries against the database you connected. Either keep it on a private network (VPN, internal host), or set `CIA_BASIC_AUTH` and put HTTPS in front of it with a reverse proxy, or put it behind your own single sign-on proxy. Don't expose the bare port to the internet.
- **Durable storage.** Keep `data/` on a disk that survives restarts and back it up. `data/connection.json` holds the database password you entered in Setup.

[docs/DEPLOY.md](docs/DEPLOY.md) and [docs/RUNBOOK.md](docs/RUNBOOK.md) walk through one concrete setup, a small AWS machine reachable only over a VPN, with a systemd unit in `deploy/`.

## Publishing a copy of this repository

If you plan to make your copy public, publish the files, not the history. A repository's old commits stay readable after the files are cleaned up, so anything sensitive that was ever committed (a hostname, an account number, a customer name in a test) would be published along with them. This script makes a new folder holding one commit with the current files, and stops if it finds anything that looks like a key, a cloud database hostname or a connection string with a password:

```bash
scripts/export-public.sh ../cia-public
```

Push that folder to a new, empty repository. Before you do, read through what is in it: the script catches secrets by pattern, and it cannot know that a merchant name or a price in a sample file is confidential.

## API

Everything the dashboard does goes through a JSON API on the same port. The main groups:

| Path | Purpose |
|---|---|
| `GET /api/health` | Liveness and mode. Not behind the login. |
| `/api/setup`, `/api/connection[/test, /tables, /columns, /query, /meta-query]` | Setup overview and the connected database. |
| `/api/carriers[/:id]`, `…/rate-card[/preview, /from-db]`, `…/quote` | Carriers, rate cards, price lookup. |
| `/api/carriers/:id/surcharges[/import, /:key]` | Agreed extra-charge rates. |
| `/api/charge-types[/:match]`, `POST /api/charge-types/recognise` | The charge dictionary. |
| `POST /api/invoices/preview`, `POST /api/invoices/upload` | Parse an invoice without storing it; import and audit it. Form fields: `file`, `carrier`, `parser`, `mapping`, `layout`. |
| `/api/invoices/:id/{summary, metrics, trackings, by-route, by-merchant, surcharges, dispute.csv, export.csv, export.xlsx}` | Results for one invoice. `:id` can also be `month:2026-10`, `year:2026` or `carrier:<id>`. |
| `POST /api/invoices/:id/reaudit`, `POST /api/reaudit-all` | Re-run the audit after a rate card changes. |
| `POST /api/chat`, `GET /api/ai/status` | Ask CIA. |

`bun run audit <invoice.xlsx|csv> --rates rates.csv --process-info shipments.csv` audits a UPS billing export from the command line without the server.

## Project layout

```
src/
  server.ts            HTTP API and static dashboard; boot() builds everything from the environment
  store.ts             uploaded invoices and their audit results (JSON files under data/)
  reconcile.ts         the audit: billed transport vs the rate card, per tracking number
  rates.ts             rate-card lookup (lane + service + weight tier, with wildcards)
  normalize.ts         money to integer cents, weights, dates, country names to ISO codes
  ingest/              UPS billing-export and UPS PDF parsers
  generic/             everything carrier-agnostic:
    invoiceImport.ts     column detection and charge classification for any CSV/XLSX
    rateCardImport.ts    rate-card layouts
    surcharges.ts        extra charges: discovery, agreed rates, audit
    chargeTypes.ts       the charge dictionary and Claude classification
    metrics.ts           the Metrics page numbers and the dispute CSV
    assistant.ts         Ask CIA
    carriers.ts, connection.ts, routes.ts
public/index.html      the whole dashboard: one file, no build step
examples/              demo data (all fictional)
docs/                  UI design system, deployment guides
```

Stack: TypeScript on Bun, Express, a single-file vanilla-JS dashboard, `pg` for the optional database, Vitest.

## Licence

MIT, see [LICENSE](LICENSE). The REVER name and logo are trademarks of their owner and are not covered by that licence; the Roobert typeface is not included.
