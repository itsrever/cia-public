// Charge dictionary: teach CIA charge names it doesn't recognise.
//
// The generic importer classifies each charge line from the carrier's charge
// code or from multilingual keywords (invoiceImport.ts). Anything it can't place
// lands in class OTHER. This dictionary is the override layer on top of that:
//
//   { "match": "tasa ecologica", "class": "ACC", "label": "Eco tax" }
//
// A rule matches a charge when `match` equals its charge code (case-insensitive)
// or appears as whole words in its normalized description (see surchargeKey:
// lower-case, accents / digits / punctuation stripped). Rules win over the
// built-in codes and keywords. The longest match wins when several apply.
//
// The rules live in one JSON file (CHARGE_TYPES_FILE, default
// data/charge-types.json) so a person, a script or an LLM can edit them. They
// can also be learnt: recogniseCharges() asks Claude to classify the
// descriptions that are still OTHER and saves the answers with source "ai".

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { ChargeClass, InvoiceCharge } from "../types.js";
import { surchargeKey } from "./surcharges.js";

export const CHARGE_CLASSES: Record<ChargeClass, string> = {
  FRT: "Transport / freight: the base price of moving the parcel. This is the line audited against the rate card.",
  FSC: "Fuel or energy surcharge.",
  ACC: "Accessorial / extra charge: residential, remote area, oversize, peak, Saturday, insurance, address correction, label, storage, handling and similar fees.",
  BRK: "Customs brokerage / clearance / disbursement fee charged by the carrier for handling customs.",
  CUS: "Customs duties and import fees passed through at cost.",
  TAX: "VAT / sales tax / GST.",
  EXM: "Tax-exempt line (UPS billing exports only).",
  OTHER: "None of the above, or not enough information to tell.",
};

const isChargeClass = (v: unknown): v is ChargeClass => typeof v === "string" && v in CHARGE_CLASSES;

export interface ChargeTypeRule {
  match: string; // charge code, or words from the description (normalized on save)
  class: ChargeClass;
  label?: string; // display name
  source?: "user" | "ai";
  note?: string; // why (the model's reasoning, or a reminder to yourself)
}

export interface UnrecognisedCharge {
  key: string; // normalized description
  label: string; // the description as it appears on the invoice
  lines: number;
  shipments: number;
  totalCents: number;
  carriers: string[];
}

function normalizeRule(r: Partial<ChargeTypeRule>): ChargeTypeRule {
  const match = surchargeKey(r.match);
  if (!match) throw new Error(`charge type needs a "match" with at least one letter (got ${JSON.stringify(r.match ?? null)})`);
  if (!isChargeClass(r.class)) throw new Error(`charge type "${match}": class must be one of ${Object.keys(CHARGE_CLASSES).join(", ")}`);
  return {
    match,
    class: r.class,
    ...(r.label?.trim() ? { label: r.label.trim() } : {}),
    source: r.source === "ai" ? "ai" : "user",
    ...(r.note?.trim() ? { note: r.note.trim().slice(0, 300) } : {}),
  };
}

export class ChargeTypeRegistry {
  private rules: ChargeTypeRule[] = [];

  constructor(private readonly file?: string) {}

  /** Load the rules file. A missing file is fine (no rules yet); a broken one throws. */
  async restore(): Promise<number> {
    if (!this.file) return 0;
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw e;
    }
    const parsed = JSON.parse(text) as { types?: Partial<ChargeTypeRule>[] } | Partial<ChargeTypeRule>[];
    const list = Array.isArray(parsed) ? parsed : (parsed.types ?? []);
    this.rules = [];
    for (const r of list) this.upsert(normalizeRule(r));
    return this.rules.length;
  }

  list(): ChargeTypeRule[] {
    return [...this.rules];
  }

  private upsert(rule: ChargeTypeRule): void {
    const i = this.rules.findIndex((r) => r.match === rule.match);
    if (i >= 0) this.rules[i] = rule;
    else this.rules.push(rule);
    // Longest match first, so "remote area surcharge" beats "surcharge".
    this.rules.sort((a, b) => b.match.length - a.match.length || a.match.localeCompare(b.match));
  }

  private async persist(): Promise<void> {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify({ types: this.rules }, null, 2)}\n`);
  }

  /** Add or replace rules (keyed by normalized `match`). Validates all before saving any. */
  async set(rules: Partial<ChargeTypeRule>[]): Promise<ChargeTypeRule[]> {
    const clean = rules.map(normalizeRule);
    for (const r of clean) this.upsert(r);
    await this.persist();
    return this.list();
  }

  async remove(match: string): Promise<boolean> {
    const key = surchargeKey(match);
    const before = this.rules.length;
    this.rules = this.rules.filter((r) => r.match !== key);
    if (this.rules.length === before) return false;
    await this.persist();
    return true;
  }

  /** The class a rule assigns to this charge, or null when no rule matches. */
  classify(code: string | null | undefined, description: string | null | undefined): ChargeClass | null {
    if (this.rules.length === 0) return null;
    const codeKey = surchargeKey(code);
    const padded = ` ${surchargeKey(description)} `;
    for (const r of this.rules) {
      if ((codeKey && codeKey === r.match) || padded.includes(` ${r.match} `)) return r.class;
    }
    return null;
  }
}

/** Every distinct charge description that is still class OTHER, biggest spend first. */
export function unrecognisedCharges(invoices: Array<{ carrier?: string; charges: InvoiceCharge[] }>): UnrecognisedCharge[] {
  const byKey = new Map<string, { label: string; lines: number; trackings: Set<string>; totalCents: number; carriers: Set<string> }>();
  for (const inv of invoices) {
    for (const c of inv.charges) {
      if (c.chargeClass !== "OTHER") continue;
      const key = surchargeKey(c.description);
      if (!key) continue;
      let e = byKey.get(key);
      if (!e) byKey.set(key, (e = { label: (c.description ?? key).trim(), lines: 0, trackings: new Set(), totalCents: 0, carriers: new Set() }));
      e.lines++;
      e.trackings.add(c.trackingNumber);
      e.totalCents += c.amountNetCents;
      e.carriers.add(inv.carrier ?? "default");
    }
  }
  return [...byKey.entries()]
    .map(([key, e]) => ({ key, label: e.label, lines: e.lines, shipments: e.trackings.size, totalCents: e.totalCents, carriers: [...e.carriers].sort() }))
    .sort((a, b) => Math.abs(b.totalCents) - Math.abs(a.totalCents) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Recognition with Claude
// ---------------------------------------------------------------------------

export const RECOGNISE_MODEL = process.env.CIA_ASK_MODEL ?? "claude-opus-5-5";
/** Descriptions sent per request; the rest are picked up by the next call. */
export const RECOGNISE_BATCH = 150;

const RECOGNISE_SYSTEM = `You classify charge lines from parcel-carrier invoices for an invoice audit tool.

The tool audits the transport charge of each shipment against the customer's contract rate card, and audits every other charge against an agreed extra-charge rate. So the class you choose decides how a charge is checked: a fee wrongly called transport (FRT) would be compared with the rate card and reported as an overcharge, and a transport line wrongly called an extra would never be audited. When a description could be read either way, prefer the more specific non-transport class, and use OTHER when you genuinely cannot tell.

Classes:
${Object.entries(CHARGE_CLASSES).map(([k, v]) => `- ${k}: ${v}`).join("\n")}

Descriptions come from carriers across Europe and may be in any language, abbreviated, or carrier-specific jargon. Each item gives the description as printed, how many lines carry it, and its total amount in cents, which can help (a small fixed amount on a few shipments is usually an accessorial).

Return one result per item, keyed by the item's "key" exactly as given. "label" is a short readable English name for the charge. "reason" is one short sentence. Never use EXM.`;

const RECOGNISE_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          key: { type: "string" },
          class: { type: "string", enum: ["FRT", "FSC", "ACC", "BRK", "CUS", "TAX", "OTHER"] },
          label: { type: "string" },
          reason: { type: "string" },
        },
        required: ["key", "class", "label", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
} as const;

let client: Anthropic | null = null;

/**
 * Ask Claude which class each unrecognised description belongs to. Returns
 * rules for the ones it could place (OTHER answers are dropped: nothing learnt).
 */
export async function recogniseCharges(items: UnrecognisedCharge[]): Promise<ChargeTypeRule[]> {
  const batch = items.slice(0, RECOGNISE_BATCH);
  if (batch.length === 0) return [];
  client ??= new Anthropic();
  const response = await client.beta.messages.create({
    model: RECOGNISE_MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: RECOGNISE_SCHEMA } },
    system: RECOGNISE_SYSTEM,
    messages: [
      {
        role: "user",
        content: JSON.stringify(batch.map((u) => ({ key: u.key, description: u.label, lines: u.lines, totalCents: u.totalCents, carriers: u.carriers }))),
      },
    ],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined to classify these charges.");
  if (response.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off; try again (fewer charges are sent per call once some are recognised).");
  const text = response.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const parsed = JSON.parse(text) as { results: Array<{ key: string; class: ChargeClass; label: string; reason: string }> };
  const asked = new Set(batch.map((u) => u.key));
  return parsed.results
    .filter((r) => asked.has(r.key) && isChargeClass(r.class) && r.class !== "OTHER" && r.class !== "EXM")
    .map((r) => ({ match: r.key, class: r.class, label: r.label, source: "ai" as const, note: r.reason }));
}
