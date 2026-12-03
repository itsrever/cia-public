// Carrier profiles: one per carrier you audit (DHL, GLS, SEUR, FedEx, ...),
// each with its own uploaded / DB-imported rate card. Persisted as
// <dir>/<id>.json. The store asks `rateCardFor(carrierId)` per invoice, so
// every invoice is audited against the right carrier's contract.

import { readdir, readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { RateCard } from "../rates.js";
import type { RateRow } from "../types.js";
import type { RateCardImportResult } from "./rateCardImport.js";
import { surchargeKey, type SurchargeRule } from "./surcharges.js";

export interface CarrierRateCardMeta {
  importedAt: string;
  source: string; // filename or "sql: ..."
  format: RateCardImportResult["format"];
  priceUnit: RateCardImportResult["priceUnit"];
  mapping: RateCardImportResult["mapping"];
  warnings: string[];
  stats: RateCardImportResult["stats"];
}

export interface CarrierProfile {
  id: string;
  name: string;
  currency: string;
  /** Tolerance band (cents) for MATCH; overrides the global default when set. */
  toleranceCents?: number;
  createdAt: string;
  rateCard: { rows: RateRow[]; meta: CarrierRateCardMeta } | null;
  /** Previous rate-card versions (meta only, newest first) — audit trail of contract changes. */
  history?: CarrierRateCardMeta[];
  /** Agreed rates for extra charges (fuel, residential, remote area, ...). */
  surcharges?: SurchargeRule[];
}

const DEFAULT_SURCHARGES_FILE = "_default.surcharges";

export function slugify(name: string): string {
  return (
    name
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "carrier"
  );
}

export class CarrierRegistry {
  private readonly byId = new Map<string, CarrierProfile>();
  private readonly cards = new Map<string, RateCard>();

  constructor(
    private readonly dir?: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** Extra-charge rules for the built-in default card (it has no profile of its own). */
  private defaultSurcharges: SurchargeRule[] = [];

  async restore(): Promise<number> {
    if (!this.dir) return 0;
    await mkdir(this.dir, { recursive: true });
    try {
      this.defaultSurcharges = JSON.parse(await readFile(join(this.dir, DEFAULT_SURCHARGES_FILE), "utf8")) as SurchargeRule[];
    } catch {
      /* none yet */
    }
    for (const f of (await readdir(this.dir)).filter((x) => x.endsWith(".json"))) {
      try {
        const p = JSON.parse(await readFile(join(this.dir, f), "utf8")) as CarrierProfile;
        if (p?.id) this.byId.set(p.id, p);
      } catch {
        /* skip corrupt */
      }
    }
    return this.byId.size;
  }

  private async persist(p: CarrierProfile): Promise<void> {
    if (!this.dir) return;
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, `${p.id}.json`), JSON.stringify(p));
  }

  list(): CarrierProfile[] {
    return [...this.byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): CarrierProfile | undefined {
    return this.byId.get(id);
  }

  async create(input: { name: string; currency?: string; toleranceCents?: number; id?: string }): Promise<CarrierProfile> {
    const name = input.name?.trim();
    if (!name) throw new Error("carrier name is required");
    let id = slugify(input.id ?? name);
    if (id === "default") id = "default-carrier"; // reserved for the built-in card
    if (this.byId.has(id)) throw new Error(`carrier "${id}" already exists`);
    const p: CarrierProfile = {
      id,
      name,
      currency: (input.currency ?? "EUR").toUpperCase(),
      ...(input.toleranceCents !== undefined ? { toleranceCents: input.toleranceCents } : {}),
      createdAt: this.now(),
      rateCard: null,
    };
    this.byId.set(id, p);
    await this.persist(p);
    return p;
  }

  async update(id: string, patch: { name?: string; currency?: string; toleranceCents?: number | null }): Promise<CarrierProfile> {
    const p = this.byId.get(id);
    if (!p) throw new Error(`unknown carrier "${id}"`);
    const next: CarrierProfile = { ...p };
    if (patch.name?.trim()) next.name = patch.name.trim();
    if (patch.currency) next.currency = patch.currency.toUpperCase();
    if (patch.toleranceCents === null) delete next.toleranceCents;
    else if (patch.toleranceCents !== undefined) next.toleranceCents = patch.toleranceCents;
    this.byId.set(id, next);
    await this.persist(next);
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const existed = this.byId.delete(id);
    this.cards.delete(id);
    if (existed && this.dir) await unlink(join(this.dir, `${id}.json`)).catch(() => {});
    return existed;
  }

  async setRateCard(id: string, imp: RateCardImportResult, source: string): Promise<CarrierProfile> {
    const p = this.byId.get(id);
    if (!p) throw new Error(`unknown carrier "${id}"`);
    const meta: CarrierRateCardMeta = {
      importedAt: this.now(),
      source,
      format: imp.format,
      priceUnit: imp.priceUnit,
      mapping: imp.mapping,
      warnings: imp.warnings,
      stats: imp.stats,
    };
    const history = [...(p.rateCard ? [p.rateCard.meta] : []), ...(p.history ?? [])].slice(0, 20);
    const next: CarrierProfile = { ...p, rateCard: { rows: imp.rows, meta }, history };
    this.byId.set(id, next);
    this.cards.delete(id);
    await this.persist(next);
    return next;
  }

  /** The carrier's RateCard (cached), or undefined when it has none. */
  rateCardFor(id: string | undefined): RateCard | undefined {
    if (!id) return undefined;
    const p = this.byId.get(id);
    if (!p?.rateCard) return undefined;
    let c = this.cards.get(id);
    if (!c) {
      c = new RateCard(p.rateCard.rows);
      this.cards.set(id, c);
    }
    return c;
  }

  /** Agreed extra-charge rules for a carrier ("default" / undefined = the built-in card). */
  surchargesFor(id: string | undefined): SurchargeRule[] {
    if (!id || id === "default") return this.defaultSurcharges;
    return this.byId.get(id)?.surcharges ?? [];
  }

  /**
   * Save extra-charge rules. mode "merge" upserts by key (keeps the others);
   * "replace" swaps the whole list. A rule with basis null-ish is dropped.
   */
  async setSurcharges(id: string | undefined, rules: SurchargeRule[], mode: "merge" | "replace" = "merge"): Promise<SurchargeRule[]> {
    const clean = rules
      .filter((r) => r && r.label && r.basis)
      .map((r) => ({ ...r, key: r.key ? surchargeKey(r.key) || r.key : surchargeKey(r.label), value: Number(r.value) || 0 }));
    const current = this.surchargesFor(id);
    let next: SurchargeRule[];
    if (mode === "replace") next = clean;
    else {
      const byKey = new Map(current.map((r) => [r.key, r]));
      for (const r of clean) byKey.set(r.key, { ...(byKey.get(r.key) ?? {}), ...r });
      next = [...byKey.values()];
    }
    next.sort((a, b) => a.label.localeCompare(b.label));
    if (!id || id === "default") {
      this.defaultSurcharges = next;
      if (this.dir) {
        await mkdir(this.dir, { recursive: true });
        await writeFile(join(this.dir, DEFAULT_SURCHARGES_FILE), JSON.stringify(next));
      }
      return next;
    }
    const p = this.byId.get(id);
    if (!p) throw new Error(`unknown carrier "${id}"`);
    const updated = { ...p, surcharges: next };
    this.byId.set(id, updated);
    await this.persist(updated);
    return next;
  }

  async removeSurcharge(id: string | undefined, key: string): Promise<SurchargeRule[]> {
    return this.setSurcharges(id, this.surchargesFor(id).filter((r) => r.key !== key), "replace");
  }

  /** Public view (rows elided). */
  view(p: CarrierProfile): Omit<CarrierProfile, "rateCard"> & { rateCard: CarrierRateCardMeta | null; surchargeCount: number } {
    return { ...p, rateCard: p.rateCard?.meta ?? null, surchargeCount: p.surcharges?.length ?? 0 };
  }
}
