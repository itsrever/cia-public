// XLSX source for the UPS billing export. Uses ExcelJS streaming WorkbookReader
// so a 100k-row / 19MB file never loads fully into memory. Emits the same
// normalized rows as the CSV source via the shared mapper.

import ExcelJS from "exceljs";
import { mapRowToCharge, HEADERS } from "./columns.js";
import { excelSerialToISODate, parseInvoiceNumber } from "../normalize.js";
import type { InvoiceCharge } from "../types.js";
import type { InvoiceParseResult } from "./source.js";

function cellToString(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object" && value !== null) {
    // ExcelJS rich text / formula result objects
    const anyVal = value as { result?: unknown; text?: unknown };
    if ("result" in anyVal && anyVal.result != null) return String(anyVal.result);
    if ("text" in anyVal && anyVal.text != null) return String(anyVal.text);
  }
  return String(value);
}

export async function parseUpsXlsx(filePath: string): Promise<InvoiceParseResult> {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(filePath, {
    sharedStrings: "cache",
    worksheets: "emit",
    entries: "emit",
  });

  const colIndex = new Map<string, number>(); // header -> 1-based column
  const charges: InvoiceCharge[] = [];
  let invoiceNumber: string | null = null;
  let invoiceDate: string | null = null;
  let headerSeen = false;

  for await (const worksheet of reader) {
    for await (const row of worksheet as AsyncIterable<ExcelJS.Row>) {
      const values = row.values as unknown[]; // 1-based; index 0 is undefined
      if (!headerSeen) {
        for (let c = 1; c < values.length; c++) {
          const h = cellToString(values[c]).trim();
          if (h) colIndex.set(h, c);
        }
        // Only treat as header if it actually contains our key columns.
        if (colIndex.has(HEADERS.tracking)) {
          headerSeen = true;
          continue;
        }
        colIndex.clear();
        continue;
      }

      const get = (h: string): string | undefined => {
        const c = colIndex.get(h);
        if (c === undefined) return undefined;
        return cellToString(values[c]);
      };

      const charge = mapRowToCharge(get);
      if (!charge) continue;
      charges.push(charge);

      if (invoiceNumber === null) {
        const raw = (get(HEADERS.invoiceNumber) ?? "").trim();
        if (raw) invoiceNumber = parseInvoiceNumber(raw);
      }
      if (invoiceDate === null) {
        const raw = (get(HEADERS.invoiceDate) ?? "").trim();
        if (raw) {
          invoiceDate = /^\d+(\.\d+)?$/.test(raw)
            ? excelSerialToISODate(raw)
            : raw.slice(0, 10);
        }
      }
    }
    break; // first worksheet only
  }

  return { sourceFormat: "xlsx", invoiceNumber, invoiceDate, charges };
}
