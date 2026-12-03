# DESIGN.md — REVER Invoice Audit UI system

Single source of truth for the interface. **Review this before every UI change.**
The app is one server-rendered SPA (`public/index.html`): inline CSS in `<style>`,
vanilla-JS views that swap `#view.innerHTML`. No framework, no build step, no new UI
library. Everything below is expressed as CSS variables + canonical component classes
already defined in that file.

Governing principle: **progressive disclosure.** Keep every capability; organize it into
three layers. Nothing important buried, nothing secondary shouting.

---

## 1. Design tokens

All defined in `:root`. Never introduce a color / size / space / radius outside these.

### Color

| Token | Value | Use |
|---|---|---|
| `--bg` | `#000D1F` | Page background |
| `--surface` | `#0a1a2e` | Cards, inputs, menus (was `--card`) |
| `--elev` | `#10243d` | Elevated / informational surface (notes, AI/BO buttons, active tab bg) |
| `--hover` | `#1b2230` | Row / card / cell hover |
| `--hover-2` | `#16314f` | Menu-option / secondary hover |
| `--line` | `#1c2c41` | Borders, dividers, track fills |
| `--ink` | `#eaf0f7` | Primary text |
| `--mut` | `#8da0b8` | Secondary / metadata text |
| `--acc` | `#2290ff` | Accent — primary actions, links, focus |
| `--acc-hover` | `#4aa4ff` | Accent hover |
| `--acc-ink` | `#cfe3ff` | Text/icon on elevated-blue surfaces |
| `--bad` | `#ff6b6b` | Destructive, overcharge, loss |
| `--ok` | `#3ecf8e` | Success, profit, match |
| `--warn` | `#e3b341` | Warning |
| `--focus` | `rgba(34,144,255,.35)` | Focus ring (3px) — see a11y |

`--card` is kept as an **alias of `--surface`** so existing rules keep working during the
migration. New code uses `--surface`.

Charge-type categorical palette (fixed order, contrast-validated vs `--surface`) — **do not
reorder or recolor**: `--c-rates #3987e5`, `--c-aduanas #c98500`, `--c-fuel #9085e9`,
`--c-label #3fa34d`, `--c-surcharges #2098c9`, `--c-other #d55181`.

Semantic status → color: OVERCHARGE/loss → `--bad`; MATCH/profit → `--ok`;
customs/info → `--acc`; needs-attention/no-discount → `--warn`; neutral → `--mut`.

### Typography

Font: Roobert. **Five sizes** (one extra `xs` justified by dense operational tables):

| Token | px | Use |
|---|---|---|
| `--fs-hero` | 21 | Empty-state hero only |
| `--fs-title` | 17 | Page title (`h2`) |
| `--fs-section` | 15 | Header `h1`, subsection titles, big card labels |
| `--fs-body` | 14 | Body, table cells, inputs |
| `--fs-label` | 12 | Metadata, `th`, chips, card `.k` |
| `--fs-xs` | 11 | Dense in-table filter controls only |

Weights: **400** regular · **500** medium (labels, `th`) · **600** semibold (titles,
buttons, emphasis) · **700** bold (card values / big numbers). Do not use 550 or 680.
Card values (`.v`) use 700 (were 680).

### Spacing — 4px scale

`--sp-1 4` · `--sp-2 8` · `--sp-3 12` · `--sp-4 16` · `--sp-5 20` · `--sp-6 24` · `--sp-8 32`.
Round today's stray values to the nearest step (6→4/8, 9→8, 11→12, 13→12, 18→16/20,
22→24, 26→24). No arbitrary values in new code.

### Shape & elevation

Radii: `--r-sm 6` (chips, small controls) · `--r 8` (buttons, inputs — **primary**) ·
`--r-lg 12` (cards, menus, modals) · `--r-full 999` (pills, quick-filter chips).
Shadows — **two levels only**: `--sh-1` dropdowns/menus, `--sh-2` modals/toasts.
Border: `1px solid var(--line)` everywhere (dashed only for drop-zones).

### Layout

- Content section padding: `--sp-6` (24px). Sidebar: 280px fixed ≥1024px.
- Control heights: **34px** standard (header buttons, inputs, tabs), **30px** dense (in-table).
- Min touch target 44px on primary/interactive controls where space allows (icon buttons
  get 44px hit area via padding even when visually smaller).
- Table density: default row `padding:8px 10px`. Sticky `thead`.
- Breakpoints: **≥1024** full 2-col; **768–1023** sidebar collapses to a toggled drawer;
  **<768** single column, header controls wrap into an overflow menu, tables scroll-x.
- Respect `prefers-reduced-motion`: disable rise/float/glow/spin-decoration animations.

---

## 2. Canonical components

Compose everything from these; don't fork per-screen variants.

- **Button** `.btn` + variant + size. Variants: `.btn--primary` (accent fill, one dominant
  per screen), `.btn--secondary` (outline), `.btn--ghost` (transparent), `.btn--danger`.
  Sizes: default (34px), `.btn--sm`. Icon+label allowed. Legacy `.btn-ai/.btn-bo/.btn-hdr/
  .btn-upload` are being folded into these.
- **Icon button** `.iconbtn` — square, 44px hit area, tooltip + `aria-label` required.
- **Input / Select / Search** — `--surface` bg, `--line` border, `--acc` + `--focus` on focus.
  Select = `rselMarkup`/`wireSelect` (the shadcn-style vanilla combobox). Don't use native
  `<select>` except inside dense forms already using it.
- **Table** — `table(cols, rows, {interactive})`. The one data-grid: column filters
  (text / dropdown / route), click-to-sort, sticky header, row `_click`. All list screens use it.
- **Card** `.card` (+`.card.click`). Metric card = `.k` label + `.v` value.
- **Tabs** `.tab` / **Filter chip** `.chip` / **Quick-filter chip** (see §5) / **Pill** `.pill`
  (status badge, semantic color).
- **Modal** `.modal` (short decisions, confirm) — one at a time, never stacked, focus-trapped.
- **Toast** `.toast` (transient result) · **Note** `.note` (inline info banner).
- **Empty / loading / error / no-results** states — see §4.
- **Command palette** (Cmd/Ctrl+K) — routes, records, actions, recents.

---

## 3. Button hierarchy & copy

One dominant `.btn--primary` per screen. Frequent secondary actions stay visible as
`.btn--secondary`/`.btn--ghost`; rare actions go to overflow/disclosure — not hidden to
look clean. Disabled buttons explain why when non-obvious.

Labels name the outcome: **Upload invoice**, **Export results**, **Look up rate**,
**Re-audit all**, **Delete invoice**. Avoid Submit / Confirm / Proceed / More / Manage /
Options.

Copy rules: page titles ≤4 words and **match the nav/label that opened them**. Same term
for the same concept everywhere. Human-readable statuses (see §5) — never show raw enum
constants. Use "Aduanas" only where it's the audited domain term, and gloss it once.

---

## 4. Interaction & system states

- **Navigation:** in-page views, but **state lives in the URL hash** so Back / refresh /
  deep-link / share all work. Format: `#/ups/invoice/<id>?tab=merchant&cls=OVERCHARGE`…
  Breadcrumb + inline back button mirror the hash. Preserve scroll + filters on return.
- **Primary action** top-right of the screen header; secondary actions beside it; bulk
  actions appear only after selection.
- **Destructive** actions always confirm via the one `.modal` pattern.
- **Feedback:** skeleton/spinner while loading; toast on completion of long actions
  (re-audit, upload); inline `.err` for form/field errors with a retry path.
- **Four distinct empty-ish states**, never a blank screen:
  1. *Empty dataset* — branded hero, what belongs here + primary action.
  2. *No search results* — restate query, offer clear/broaden.
  3. *No filtered results* — show active filters, offer remove-one / clear-all.
  4. *Error / permission* — what happened, whether data is stale, how to retry (the DB
     banner already does this for the VPN case).

One pattern per job: one filter model, one confirm modal, one toast, one table interaction,
one navigation model.

---

## 5. Filters, quick filters, saved state

Every list/table screen uses the same architecture:

- **Quick-filter chips** (3–5) above the list: single-click toggle, live counts, common
  operational questions (e.g. Overcharged · Undercharged · No tier discount · Matched).
  Selected state is visible and encoded in the URL.
- **Active filters** always visible as **dismissible chips** with a count + **Clear all**.
- **Column filters** (the existing per-column dropdown/text controls) remain for power use.
- All filter state is **URL-encoded** (shareable, refresh-safe, back-safe).

**Status label map** (raw → shown):
`OVERCHARGE`→"Overcharged" · `UNDERCHARGE`→"Undercharged" · `MATCH`→"Matched" ·
`NO_CONTRACT_RATE`→"No contract rate" · `MISSING_FIELDS`→"Missing data" · `CUSTOMS`→"Customs"
· `UNMAPPED_MERCHANT`→"Unmapped merchant" · method `DROP_OFF_POINT`→"Drop-off point" ·
`HOME_PICK_UP`→"Home pick-up". Pills keep the semantic color; the enum is never shown bare.

---

## 6. Accessibility floor (WCAG AA)

Visible focus ring (`0 0 0 3px var(--focus)`) on every interactive control including custom
Select/tabs/cards. Semantic HTML + `aria-label`/`aria-expanded` on custom widgets. Modal
focus trap + Escape. Table headers scoped. No hover-only or color-only critical info; every
icon-only control has a tooltip + accessible name. Honor `prefers-reduced-motion`. Targets
≥44px where practical.

---

## 7. Do / Don't

Do: use placement → spacing → type → grouping → borders → surface → color, in that order,
for hierarchy. Use color for meaning, not decoration. Prefer boring + predictable.
Don't: nest cards in cards, add gradients/shadows for decoration, stack modals, hide active
filters, lose list context, or remove a useful capability to look cleaner — demote it instead.
