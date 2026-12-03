// PDF source: extract positioned lines, parse shipment blocks, surface the
// parse-reconciliation result.

import { extractPdfLines } from "./pdfExtract.js";
import { parsePdfLines } from "./pdfParse.js";
import type { InvoiceParseResult } from "./source.js";

const MONTHS: Record<string, string> = {
  enero: "01", febrero: "02", marzo: "03", abril: "04", mayo: "05", junio: "06",
  julio: "07", agosto: "08", septiembre: "09", setiembre: "09", octubre: "10",
  noviembre: "11", diciembre: "12",
};

function findInvoiceNumber(lines: string[]): string | null {
  for (const l of lines) {
    const m = l.match(/N[úu]mero Factura:\s*([0-9]{6,})/i);
    if (m) return m[1]!;
  }
  return null;
}

function findInvoiceDate(lines: string[]): string | null {
  for (const l of lines) {
    const m = l.match(/(\d{1,2})\s+([A-Za-zñ]+)\s+(\d{4})/);
    if (m) {
      const mm = MONTHS[m[2]!.toLowerCase()];
      if (mm) return `${m[3]}-${mm}-${m[1]!.padStart(2, "0")}`;
    }
  }
  return null;
}

export async function parseUpsPdf(filePath: string): Promise<InvoiceParseResult> {
  const pages = await extractPdfLines(filePath);
  const allLines = pages.flatMap((p) => p.lines);
  const parsed = parsePdfLines(allLines);
  const firstPageLines = pages[0]?.lines ?? [];

  return {
    sourceFormat: "pdf",
    invoiceNumber: findInvoiceNumber(allLines),
    invoiceDate: findInvoiceDate(firstPageLines),
    charges: parsed.charges,
    reconciled: parsed.reconciled,
    parseIssues: parsed.unreconciledBlocks.length,
  };
}
