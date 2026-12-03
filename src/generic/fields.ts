// Header auto-detection: map arbitrary carrier column names (EN/ES/FR/DE/IT/PT)
// onto the canonical fields the engine needs. Pure + deterministic, so a
// user-supplied mapping can override any guess field by field.

export function normHeader(h: string): string {
  return h
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export type Synonyms<F extends string> = Record<F, string[]>;
export type ColumnMapping<F extends string> = Partial<Record<F, number>>;

/**
 * Score a header against a synonym list: exact (100) > whole-word phrase
 * contained (60 + length) > nothing. Longer synonyms win ties so
 * "billed weight" beats "weight".
 */
function score(header: string, syns: string[]): number {
  const h = normHeader(header);
  if (!h) return 0;
  let best = 0;
  for (const raw of syns) {
    const s = normHeader(raw);
    if (!s) continue;
    if (h === s) best = Math.max(best, 100 + s.length);
    else if (` ${h} `.includes(` ${s} `)) best = Math.max(best, 40 + s.length);
  }
  return best;
}

/**
 * Greedy best-score assignment: every (field, column) pair is scored, then
 * assigned highest-first so one column never feeds two fields. `exclude`
 * synonyms veto a column for a field (e.g. "declared weight" is not billed weight).
 */
export function detectColumns<F extends string>(
  header: string[],
  synonyms: Synonyms<F>,
  exclude: Partial<Record<F, string[]>> = {},
  veto: (field: F, col: number) => boolean = () => false,
): ColumnMapping<F> {
  const pairs: Array<{ field: F; col: number; s: number }> = [];
  for (const field of Object.keys(synonyms) as F[]) {
    header.forEach((h, col) => {
      if (exclude[field] && score(h, exclude[field]!) > 0) return;
      if (veto(field, col)) return;
      const s = score(h, synonyms[field]);
      if (s > 0) pairs.push({ field, col, s });
    });
  }
  pairs.sort((a, b) => b.s - a.s);
  const out: ColumnMapping<F> = {};
  const used = new Set<number>();
  for (const p of pairs) {
    if (out[p.field] !== undefined || used.has(p.col)) continue;
    out[p.field] = p.col;
    used.add(p.col);
  }
  return out;
}

/** Number of header cells that match ANY field — used to find the header row. */
export function headerScore<F extends string>(cells: string[], synonyms: Synonyms<F>): number {
  const all = Object.values(synonyms).flat() as string[];
  return cells.filter((c) => score(c, all) > 0).length;
}

/**
 * Apply a user override ({ field: "Header Name" } or { field: columnIndex })
 * on top of a detected mapping. Unknown header names throw so a typo is loud.
 */
export function applyOverride<F extends string>(
  header: string[],
  detected: ColumnMapping<F>,
  override: Partial<Record<F, string | number | null>> | undefined,
): ColumnMapping<F> {
  if (!override) return detected;
  const out: ColumnMapping<F> = { ...detected };
  for (const [field, v] of Object.entries(override) as Array<[F, string | number | null]>) {
    if (v === null || v === "") {
      delete out[field];
      continue;
    }
    if (typeof v === "number") {
      out[field] = v;
      continue;
    }
    const idx = header.findIndex((h) => h === v) >= 0 ? header.findIndex((h) => h === v) : header.findIndex((h) => normHeader(h) === normHeader(v));
    if (idx < 0) throw new Error(`mapping: column "${v}" not found for field "${field}"`);
    out[field] = idx;
  }
  return out;
}

/** Mapping by header NAME (for API responses / the UI). */
export function mappingByName<F extends string>(header: string[], m: ColumnMapping<F>): Partial<Record<F, string>> {
  const out: Partial<Record<F, string>> = {};
  for (const [f, i] of Object.entries(m) as Array<[F, number]>) out[f] = header[i] ?? String(i);
  return out;
}
