// InvoiceSource: format-agnostic ingestion. Auto-detect by extension, dispatch
// to the right parser, and emit identical normalized rows downstream.

import { extname } from "node:path";
import type { InvoiceCharge } from "../types.js";
import { parseUpsCsv } from "./csv.js";
import { parseUpsXlsx } from "./xlsx.js";
import { parseUpsPdf } from "./pdf.js";

export type SourceFormat = "xlsx" | "csv" | "pdf";

export interface InvoiceParseResult {
  sourceFormat: SourceFormat;
  invoiceNumber: string | null;
  invoiceDate: string | null; // ISO yyyy-mm-dd
  charges: InvoiceCharge[];
  reconciled?: boolean; // PDF parse-reconciliation guard (false => PARSE_UNRECONCILED)
  parseIssues?: number; // count of blocks that failed the guard
}

export function detectFormat(filePath: string): SourceFormat {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".xlsx" || ext === ".xlsm") return "xlsx";
  if (ext === ".csv") return "csv";
  if (ext === ".pdf") return "pdf";
  throw new Error(`Unsupported invoice format: ${ext || "(none)"} for ${filePath}`);
}

/** Parse any supported invoice file into normalized charge rows. */
export async function parseInvoice(filePath: string): Promise<InvoiceParseResult> {
  const format = detectFormat(filePath);
  switch (format) {
    case "csv":
      return parseUpsCsv(filePath);
    case "xlsx":
      return parseUpsXlsx(filePath);
    case "pdf":
      return parseUpsPdf(filePath);
  }
}
