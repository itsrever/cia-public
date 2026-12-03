// Column mapping for the UPS billing export (xlsx + CSV share the same Spanish
// headers, "Versión 2.1"). One row = one charge line. This mapper is shared by
// both sources so they emit identical normalized rows (DRY).

import {
  parseAmountToCents,
  countryToIso2,
  parseWeightKg,
  chargeClass,
} from "../normalize.js";
import type { InvoiceCharge } from "../types.js";

export const HEADERS = {
  tracking: "Número de seguimiento",
  origin: "País del remitente",
  destination: "País del destinatario",
  billedWeight: "Peso facturado",
  billedWeightUnit: "Unidad de medida de peso facturado",
  declaredWeight: "Peso indicado",
  declaredWeightUnit: "Unidad de medida de peso indicado",
  classCode: "Código de clasificación de cargo",
  description: "Descripción de cargo",
  net: "Cantidad neta",
  incentive: "Cantidad de incentivo",
  destCompany: "Nombre de la empresa del destinatario",
  invoiceNumber: "Número de factura",
  invoiceDate: "Fecha de factura",
} as const;

export type CellGetter = (header: string) => string | undefined;

function nonEmpty(v: string | undefined): string | null {
  if (v == null) return null;
  const s = v.trim();
  return s === "" ? null : s;
}

/**
 * Map one billing-export row to a normalized InvoiceCharge. Returns null when
 * the row has no tracking number (header/blank/summary rows).
 */
export function mapRowToCharge(get: CellGetter): InvoiceCharge | null {
  const tracking = nonEmpty(get(HEADERS.tracking));
  if (!tracking) return null;

  const netRaw = nonEmpty(get(HEADERS.net));
  const amountNetCents = netRaw === null ? 0 : parseAmountToCents(netRaw);
  const incentiveRaw = nonEmpty(get(HEADERS.incentive));
  const discountCents = incentiveRaw === null ? 0 : parseAmountToCents(incentiveRaw);
  const grossCents = amountNetCents + discountCents;

  const weightKg = (raw: string | null, unit: string | null): number | null => {
    if (raw === null) return null;
    const w = parseWeightKg(raw, unit).billedKg;
    return w > 0 ? w : null;
  };

  return {
    trackingNumber: tracking,
    chargeClass: chargeClass(get(HEADERS.classCode)),
    description: nonEmpty(get(HEADERS.description)),
    amountNetCents,
    grossCents,
    discountCents,
    originIso2: countryToIso2(nonEmpty(get(HEADERS.origin))),
    destinationIso2: countryToIso2(nonEmpty(get(HEADERS.destination))),
    billedWeightKg: weightKg(nonEmpty(get(HEADERS.billedWeight)), nonEmpty(get(HEADERS.billedWeightUnit))),
    declaredWeightKg: weightKg(nonEmpty(get(HEADERS.declaredWeight)), nonEmpty(get(HEADERS.declaredWeightUnit))),
    destinatarioCompany: nonEmpty(get(HEADERS.destCompany)),
  };
}
