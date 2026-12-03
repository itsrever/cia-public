// Parse the "Detalle del Envío / Detalle UPS Returns" PDF layout (reconstructed
// lines) into normalized charges. Each shipment block carries: tracking, billed
// weight, origin/destination country, and the per-line charges. We audit the
// Transporte (FRT) line.
//
// NOTE: UPS Returns invoices also contain a condensed "Resumen UPS Returns"
// section that lists every shipment a second time (tracking on its own line, no
// addresses). We deliberately parse only the Detalle section — its block starts
// are "<day> <month> 1Z…" lines, which the Resumen's bare "1Z…" lines never
// match — so each shipment is counted exactly once.
//
// Parse-reconciliation guard: for every charge line, neto must equal
// base − discount (the columns we read are arithmetically consistent). This
// catches positional mis-parses. We deliberately do NOT require line netos to
// sum to the block "Total Cargos" neto — UPS's IVA-subject/non-subject column
// split makes that cross-total differ from a naive sum on valid invoices.

import {
  parseAmountToCents,
  parseWeightKg,
  countryToIso2,
  chargeClass as toChargeClass,
} from "../normalize.js";
import type { ChargeClass, InvoiceCharge } from "../types.js";

const AMOUNT = /-?\d{1,3}(?:\.\d{3})*,\d{2}(?!\d)/g;
const BLOCK_START = /^\d{1,2}\s+\p{L}{3,}\s+(1Z[A-Z0-9]{8,})\b\s*(.*)$/u;
// Weight as its own line ("6,0" / "3,0/2,5").
const WEIGHT_LINE = /^\d{1,3},\d+(?:\/\d{1,3},\d+)?$/;
// Weight appended to a service line ("Dom. Express Saver 6,0", "TB Standard 3,0/2,5").
// Captures the service text (group 1) separately from the weight (group 2).
const SERVICE_WEIGHT = /^(.*\b(?:Express\s*Plus|Express\s*Saver|Express|Standard|Saver|Expedited|Worldwide|Ground|Dom\.|TB|WW)\b.*?)\s*(\d{1,3},\d+(?:\/\d{1,3},\d+)?)\s*$/i;
// Same service vocabulary, used to validate a block-start line's trailing text
// (which could otherwise be an unrelated string, or absent entirely).
const SERVICE_TOKEN = /\b(?:Express\s*Plus|Express\s*Saver|Express|Standard|Saver|Expedited|Worldwide|Ground|Dom\.|TB|WW)\b/i;

export interface PdfParseResult {
  charges: InvoiceCharge[];
  blockCount: number;
  reconciled: boolean;
  unreconciledBlocks: Array<{ tracking: string; reason: string }>;
}

interface Block {
  tracking: string;
  weightKg: number | null; // billed (Peso facturado)
  declaredKg: number | null; // declared (Peso indicado) — first of a dual weight
  service: string | null; // UPS service level, e.g. "WW Express Saver", "TB Standard"
  originIso2: string | null;
  destinationIso2: string | null;
  destCompany: string | null;
  frtNetCents: number | null;
  totalCargosCents: number | null; // the block's printed "Total Cargos" net (authoritative UPS total)
  charges: Array<{ chargeClass: ChargeClass; description: string; netCents: number; grossCents: number; discountCents: number }>;
  errors: string[];
}

function spanishDescToClass(desc: string): ChargeClass {
  const d = desc.toLowerCase();
  if (d.includes("transporte")) return "FRT";
  if (d.includes("combustible")) return "FSC";
  if (d.includes("etiqueta") || d.includes("surge")) return "ACC";
  if (d.includes("arancel")) return "CUS"; // customs duty (import returns) — not transport
  if (d.includes("iva") || d.includes("vat")) return "TAX"; // import VAT line on customs blocks
  if (d.includes("desembolso") || d.includes("manipulacion") || d.includes("manipulación")) return "BRK";
  return toChargeClass("");
}

/**
 * Parse "<label>: NAME CITY POSTCODE COUNTRY". Country is matched as the longest
 * trailing 1-3 token n-gram that resolves to an ISO-2 (robust to missing/foreign
 * postcodes and "CITY, COUNTRY" ordering). Company is best-effort from the head.
 */
function parseAddress(rest: string): { iso2: string | null; company: string | null } {
  const cleaned = rest.replace(/,/g, " ").replace(/\s+/g, " ").trim();
  const tokens = cleaned.split(" ");

  let iso2: string | null = null;
  for (let n = Math.min(3, tokens.length); n >= 1 && !iso2; n--) {
    iso2 = countryToIso2(tokens.slice(tokens.length - n).join(" "));
  }

  let postcodeIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (/^\d{3,}$/.test(tokens[i]!)) {
      postcodeIdx = i;
      break;
    }
  }
  const company = postcodeIdx >= 2 ? tokens.slice(0, postcodeIdx - 1).join(" ") : null;
  return { iso2, company };
}

// "Etiqueta Impresa" (label print fee) is, on this invoice format, always
// either billed in full or waived 100% -- never a partial discount. Confirmed
// from production data: every line where UPS DOES print the discount column
// explicitly (3 numbers: gross, discount, net) has discount == gross (net 0),
// and those same gross amounts (190, 175, 185, 205 cents, ...) also dominate
// the 2-number lines -- i.e. it's the SAME fee, just with UPS's PDF omitting
// the (zero) net column ~96% of the time. A bare 2-equal-number "Etiqueta
// Impresa" line is therefore [gross, discount] with net implied 0, NOT
// [gross, net] with no discount -- the opposite of every other charge type
// (FRT above all: most Transporte lines carry a real PARTIAL discount, and a
// 2-number line there genuinely means "no discount applied", which must stay
// exactly as before). Scoped narrowly to this one description on purpose.
const ALWAYS_ALL_OR_NOTHING_DISCOUNT_DESC = /^etiqueta impresa$/i;

/** Compute a charge line's gross/discount/net (cents) and whether it reconciles. */
function lineAmounts(numsCents: number[], desc: string): { netCents: number; grossCents: number; discountCents: number; ok: boolean } {
  if (numsCents.length === 1) {
    const v = numsCents[0]!;
    return { netCents: v, grossCents: v, discountCents: 0, ok: true };
  }
  if (numsCents.length === 2) {
    const [a, b] = numsCents as [number, number];
    const equal = Math.abs(a - b) <= 1;
    if (equal && ALWAYS_ALL_OR_NOTHING_DISCOUNT_DESC.test(desc.trim())) {
      return { netCents: 0, grossCents: a, discountCents: b, ok: true };
    }
    // [base, neto] with no discount: base must equal neto
    return { netCents: b, grossCents: a, discountCents: 0, ok: equal };
  }
  // 3 cols: [base, discount, neto] -> neto == base - discount
  const net = numsCents[numsCents.length - 1]!;
  const base = numsCents[0]!;
  const discount = numsCents[1]!;
  return { netCents: net, grossCents: base, discountCents: discount, ok: Math.abs(base - discount - net) <= 1 };
}

export function parsePdfLines(allLines: string[]): PdfParseResult {
  const charges: InvoiceCharge[] = [];
  const unreconciled: Array<{ tracking: string; reason: string }> = [];
  let block: Block | null = null;
  let inCharges = false;
  let blocks = 0;

  const flush = () => {
    if (!block) return;
    blocks++;
    if (block.frtNetCents === null) block.errors.push("no Transporte (FRT) line found");
    // Emit every charge line. Route/weight attach to the PRIMARY charge — the FRT
    // (transport) line if present, else the customs (CUS) line on duties-only
    // returns — so reconcile can surface origin/dest/kg for that grain too.
    const primaryClass: ChargeClass = block.charges.some((c) => c.chargeClass === "FRT")
      ? "FRT"
      : block.charges.some((c) => c.chargeClass === "CUS") ? "CUS" : "TAX";
    for (const ln of block.charges) {
      const isPrimary = ln.chargeClass === primaryClass;
      charges.push({
        trackingNumber: block.tracking,
        chargeClass: ln.chargeClass,
        description: ln.description,
        amountNetCents: ln.netCents,
        grossCents: ln.grossCents,
        discountCents: ln.discountCents,
        originIso2: isPrimary ? block.originIso2 : null,
        destinationIso2: isPrimary ? block.destinationIso2 : null,
        billedWeightKg: isPrimary ? block.weightKg : null,
        declaredWeightKg: isPrimary ? block.declaredKg : null,
        service: isPrimary ? block.service : null,
        destinatarioCompany: block.destCompany,
        blockTotalCents: isPrimary ? block.totalCargosCents : null,
      });
    }
    if (block.errors.length > 0) {
      unreconciled.push({ tracking: block.tracking, reason: block.errors.join("; ") });
    }
    block = null;
    inCharges = false;
  };

  for (const line of allLines) {
    const start = line.match(BLOCK_START);
    if (start) {
      flush();
      // Some services (e.g. "TB Standard") put the weight inline at the end of
      // the tracking line; others ("WW Express Saver") put it on its own line.
      const inlineWeight = line.match(/(\d{1,3},\d+(?:\/\d{1,3},\d+)?)\s*$/);
      const iw = inlineWeight ? parseWeightKg(inlineWeight[1]!) : null;
      // The tracking line's trailing text is the service level ("WW Express
      // Saver", "TB Standard"), minus any inline weight suffix — only kept if
      // it actually matches known service vocabulary (else it's not one).
      const trailing = (start[2] ?? "").replace(/\d{1,3},\d+(?:\/\d{1,3},\d+)?\s*$/, "").trim();
      block = {
        tracking: start[1]!,
        weightKg: iw ? iw.billedKg : null,
        declaredKg: iw ? iw.actualKg : null,
        service: SERVICE_TOKEN.test(trailing) ? trailing : null,
        originIso2: null,
        destinationIso2: null,
        destCompany: null,
        frtNetCents: null,
        totalCargosCents: null,
        charges: [],
        errors: [],
      };
      continue;
    }
    if (!block) continue;

    // Billed weight, before the charges table. It appears either on its own line
    // ("6,0") or appended to the service line ("Dom. Express Saver 6,0").
    if (!inCharges && block.weightKg === null) {
      let wstr: string | null = null;
      if (WEIGHT_LINE.test(line)) wstr = line;
      else {
        const m = line.match(SERVICE_WEIGHT);
        if (m) {
          wstr = m[2]!;
          if (!block.service) block.service = m[1]!.trim();
        }
      }
      if (wstr) {
        const w = parseWeightKg(wstr);
        block.weightKg = w.billedKg;
        block.declaredKg = w.actualKg;
        continue;
      }
    }
    if (line.startsWith("Enviado Desde:")) {
      block.originIso2 = parseAddress(line.slice("Enviado Desde:".length)).iso2;
      continue;
    }
    if (line.startsWith("Devuelto a:")) {
      const a = parseAddress(line.slice("Devuelto a:".length));
      block.destinationIso2 = a.iso2;
      block.destCompany = a.company;
      continue;
    }
    if (line.includes("Cargos neto")) {
      inCharges = true;
      continue;
    }
    if (!inCharges) continue;
    if (line.startsWith("Total Cargos")) {
      if (block.totalCargosCents === null) {
        const m = line.match(AMOUNT);
        if (m && m.length) block.totalCargosCents = parseAmountToCents(m[m.length - 1]!);
      }
      inCharges = false;
      continue;
    }
    // Skip IVA *rate* lines (e.g. "IVA - 21%", "21,00 % IVA 2,07") — fuel/transport
    // IVA isn't audited. But KEEP the customs import-VAT charge ("IVA 8,94 8,94",
    // no %), which is part of what UPS bills on duties invoices.
    if (/%/.test(line)) continue;

    const nums = line.match(AMOUNT);
    if (!nums || nums.length === 0) continue;
    const desc = line.replace(AMOUNT, "").replace(/\bDestinatario\b/, "").trim();
    if (desc === "") continue;
    const cents = nums.map(parseAmountToCents);
    const { netCents, grossCents, discountCents, ok } = lineAmounts(cents, desc);
    if (!ok) block.errors.push(`charge line did not reconcile: "${line}"`);
    const cls = spanishDescToClass(desc);
    block.charges.push({ chargeClass: cls, description: desc, netCents, grossCents, discountCents });
    if (cls === "FRT") block.frtNetCents = netCents;
  }
  flush();

  return {
    charges,
    blockCount: blocks,
    reconciled: unreconciled.length === 0,
    unreconciledBlocks: unreconciled,
  };
}
