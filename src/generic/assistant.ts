// "Ask CIA": a chat about an invoice, a month/year, a carrier, or everything.
//
// The model sees a compact JSON snapshot (metrics, extra-charge audit, the
// carrier's agreed rates, the cross-carrier scorecard) and answers from it.
// With no Anthropic credentials configured, a deterministic built-in analyst
// answers from the same snapshot so the feature still works in a demo.

import Anthropic from "@anthropic-ai/sdk";
import type { InvoiceMetrics } from "./metrics.js";
import { describeRule, type SurchargeRule } from "./surcharges.js";

export const ASSISTANT_MODEL = process.env.CIA_ASK_MODEL ?? "claude-opus-5-5";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AssistantSnapshot {
  scope: string; // e.g. "Invoice GLS-202609-1181 (GLS Spain)"
  currency: string;
  metrics: InvoiceMetrics | null; // null for the cross-carrier scope
  carrierRules: Array<{ label: string; rule: string }>;
  scorecard: Array<Record<string, unknown>>;
}

const SYSTEM = `You are CIA, the carrier invoice analyst inside REVER's Carrier Invoice Audit tool.
You help logistics and finance teams understand what their parcel carriers billed them, whether it matches the contract, and what to do about it.

How to answer:
- Use only the JSON data provided in the next system block. If something isn't in the data, say so plainly and say where in the app to find or add it (for example: "set the agreed rate under Extra charges").
- Lead with the answer and the number that matters. Use the data's currency and two decimals for money.
- Be concrete: name carriers, routes, charge types, tracking numbers and amounts from the data.
- When you recommend an action, make it specific: dispute these shipments (Dispute CSV), set the missing agreed rates, renegotiate a lane, ask the carrier about a fee.
- Keep it short: a few sentences or a short bulleted list. Plain text with simple markdown (bold, bullets) only; no tables or headings.
- Extra charges ("surcharges") are audited against the agreed rates the user entered. Types listed under surcharges.pending have no agreed rate yet; you can describe how they appear to be charged (suggestion) but say it's inferred, not agreed.`;

/** Trim the snapshot so it stays small and stable (good for prompt caching). */
function compact(s: AssistantSnapshot): unknown {
  const m = s.metrics;
  if (!m) return { scope: s.scope, currency: s.currency, scorecard: s.scorecard };
  const sa = m.surcharges;
  return {
    scope: s.scope,
    currency: s.currency,
    overview: m.overview,
    audit: m.audit,
    healthScore: m.score,
    charges: { byCategory: m.charges.byCategory, topDescriptions: m.charges.topDescriptions.slice(0, 10), fuelPctOfTransport: m.charges.fuelPctOfTransport, surchargesPerShipmentCents: m.charges.surchargesPerShipmentCents, effectiveDiscountPct: m.charges.effectiveDiscountPct },
    weight: m.weight,
    breakdowns: {
      byService: m.breakdowns.byService.slice(0, 8),
      byRoute: m.breakdowns.byRoute.slice(0, 12),
      byDestination: m.breakdowns.byDestination.slice(0, 12),
      byMerchant: m.breakdowns.byMerchant.slice(0, 10),
    },
    exceptions: { ...m.exceptions, duplicateTrackings: m.exceptions.duplicateTrackings.slice(0, 15), topOvercharges: m.exceptions.topOvercharges.slice(0, 12) },
    surcharges: sa
      ? {
          auditedLines: sa.auditedLines,
          billedCents: sa.billedCents,
          expectedCents: sa.expectedCents,
          overchargeCents: sa.overchargeCents,
          underchargeCents: sa.underchargeCents,
          byType: sa.byType,
          topIssues: sa.topIssues.slice(0, 10),
          pending: sa.pending.map((p) => ({ label: p.label, lines: p.lines, shipments: p.shipments, totalCents: p.totalCents, suggestion: p.suggestion })),
        }
      : null,
    agreedExtraChargeRates: s.carrierRules,
    allCarriersScorecard: s.scorecard,
    note: "All *Cents fields are integer cents; divide by 100 for money.",
  };
}

export function rulesForPrompt(rules: SurchargeRule[], currency: string) {
  return rules.map((r) => ({ label: r.label, rule: describeRule(r, currency) }));
}

/** True when the server has Anthropic credentials the SDK can use. */
export function aiConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

let client: Anthropic | null = null;

export async function askAssistant(snapshot: AssistantSnapshot, history: ChatTurn[]): Promise<{ answer: string; source: "claude" | "built-in" }> {
  const turns = history.filter((t) => (t.role === "user" || t.role === "assistant") && t.content?.trim()).slice(-20);
  if (turns.length === 0 || turns[turns.length - 1]!.role !== "user") throw new Error("the last message must be a question");
  while (turns[0] && turns[0].role !== "user") turns.shift();

  if (!aiConfigured()) return { answer: builtInAnswer(snapshot, turns[turns.length - 1]!.content), source: "built-in" };

  client ??= new Anthropic();
  const response = await client.beta.messages.create({
    model: ASSISTANT_MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium" },
    system: [
      { type: "text", text: SYSTEM },
      { type: "text", text: `Data (JSON):\n${JSON.stringify(compact(snapshot))}`, cache_control: { type: "ephemeral" } },
    ],
    messages: turns.map((t) => ({ role: t.role, content: t.content.slice(0, 4000) })),
  });
  if (response.stop_reason === "refusal") {
    return { answer: "I can't help with that one. Try asking about the invoice's charges, overcharges or carriers.", source: "claude" };
  }
  const text = response.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  return { answer: text || "I couldn't produce an answer from this data.", source: "claude" };
}

// ---------------------------------------------------------------------------
// Built-in analyst (no API key): keyword routing over the same snapshot.
// ---------------------------------------------------------------------------

export function builtInAnswer(s: AssistantSnapshot, question: string): string {
  const q = question.toLowerCase();
  const cur = s.currency;
  const money = (c: number | null | undefined) => (c == null ? "—" : `${(c / 100).toFixed(2)} ${cur}`);
  const m = s.metrics;
  const out: string[] = [];

  const wantsCompare = /carrier|cheapest|best|worst|compare|which (one|carrier)|vs\b|scorecard/.test(q);
  if (wantsCompare && s.scorecard.length) {
    const rows = [...s.scorecard] as Array<{ name: string; grade: string; score: number; avgCostPerShipmentCents: number | null; overchargeCents: number; accuracyPct: number | null }>;
    const byCost = [...rows].filter((r) => r.avgCostPerShipmentCents != null).sort((a, b) => a.avgCostPerShipmentCents! - b.avgCostPerShipmentCents!);
    const byScore = [...rows].sort((a, b) => b.score - a.score);
    out.push(`**Carriers:** ${rows.map((r) => `${r.name} grade ${r.grade} (${r.score}), ${money(r.avgCostPerShipmentCents)}/shipment, overcharge ${money(r.overchargeCents)}`).join("; ")}.`);
    if (byCost[0]) out.push(`Cheapest per shipment: **${byCost[0].name}**. Cleanest billing: **${byScore[0]!.name}**; most issues: **${byScore[byScore.length - 1]!.name}**.`);
  }
  if (!m) {
    if (!out.length) out.push("Ask about carriers (cheapest, best billing, most overcharged), or open an invoice to ask about its charges.");
    return out.join("\n\n");
  }

  const a = m.audit;
  const sa = m.surcharges;
  if (/extra|surcharge|recargo|accessor|fee|fuel|residential|remote|rate.*(extra|surcharge)/.test(q)) {
    if (sa) {
      if (sa.byType.length) out.push(`**Extra charges audited:** ${sa.auditedLines} lines, billed ${money(sa.billedCents)} vs agreed ${money(sa.expectedCents)} → **${money(sa.overchargeCents)} over**. ${sa.byType.filter((t) => t.overchargeCents > 0).slice(0, 4).map((t) => `${t.label}: ${money(t.overchargeCents)} over on ${t.overLines} lines`).join("; ")}`);
      if (sa.pending.length) out.push(`**No agreed rate yet** for ${sa.pending.length} type(s): ${sa.pending.slice(0, 6).map((p) => `${p.label} (${p.lines}×, ${money(p.totalCents)}; looks like ${p.suggestion.basis === "percent_of_freight" ? `${p.suggestion.value}% of freight` : p.suggestion.basis === "fixed" ? `a fixed ${money(p.suggestion.value)}` : p.suggestion.basis})`).join("; ")}. Set them under **Extra charges** so they're checked.`);
    }
    if (m.charges.fuelPctOfTransport != null) out.push(`Fuel is ${m.charges.fuelPctOfTransport}% of transport; surcharges average ${money(m.charges.surchargesPerShipmentCents)} per shipment.`);
  }
  if (/overcharg|overbill|recover|claim|dispute|how much|lost|leak|money back/.test(q) || out.length === 0) {
    out.push(`**Recoverable: ${money(a.recoverableCents)}** — transport ${money(a.transportOverchargeCents)} on ${a.byClassification.OVERCHARGE} shipments${sa ? ` + extra charges ${money(sa.overchargeCents)}` : ""}. Download **Dispute CSV** to claim it.`);
    const top = m.exceptions.topOvercharges.slice(0, 3);
    if (top.length) out.push(`Biggest: ${top.map((t) => `${t.tracking} (${t.route}, +${money(t.deltaCents)})`).join(", ")}.`);
  }
  if (/reweigh|weight|kg|heavier|volumetric/.test(q)) {
    out.push(`${m.weight.reweighedShipments} shipments were billed heavier than declared (+${m.weight.extraKg} kg)${m.weight.reweighImpactCents != null ? `, about ${money(m.weight.reweighImpactCents)} extra at contract rates` : ""}.`);
  }
  if (/duplicate|twice|double|again/.test(q)) {
    out.push(`${m.exceptions.duplicateTrackings.length} tracking(s) also appear on another invoice${m.exceptions.duplicateTrackings[0] ? ` (e.g. ${m.exceptions.duplicateTrackings[0].tracking})` : ""}; ${m.exceptions.duplicateLineCount} charge line(s) repeat on this one.`);
  }
  if (/lane|route|missing|contract|coverage|not covered|no rate/.test(q)) {
    out.push(`Contract coverage is ${a.coveragePct}%. Lanes with no contract rate: ${m.exceptions.uncoveredLanes.slice(0, 5).map((u) => `${u.lane} (${u.shipments})`).join(", ") || "none"}.`);
  }
  if (/score|grade|health|summary|overview|tl;?dr|what.*(wrong|happen)/.test(q)) {
    out.push(`Health score **${m.score.value} (${m.score.grade})**: ${m.score.drivers.join("; ")}.`);
  }
  if (/merchant|customer|client|shop/.test(q)) {
    out.push(`Top merchants by spend: ${m.breakdowns.byMerchant.slice(0, 4).map((g) => `${g.key} ${money(g.billedCents)}${g.overchargeCents ? ` (+${money(g.overchargeCents)} over)` : ""}`).join(", ")}.`);
  }
  out.push("Built-in answer — set `ANTHROPIC_API_KEY` on the server for free-form answers from Claude.");
  return out.join("\n\n");
}
