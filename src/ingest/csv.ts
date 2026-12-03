// CSV source for the UPS billing export. Deterministic columns (the reliable
// path). RFC-4180-ish parsing: quoted fields, escaped quotes, embedded
// newlines/commas.

import { readFile } from "node:fs/promises";
import { mapRowToCharge, HEADERS } from "./columns.js";
import { excelSerialToISODate, parseInvoiceNumber } from "../normalize.js";
import type { InvoiceCharge } from "../types.js";
import type { InvoiceParseResult } from "./source.js";

/** Parse CSV text into rows of string cells. Handles quotes + embedded newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  // strip BOM
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      // skip blank trailing line
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

/** Build the normalized result from already-parsed CSV cell rows. */
export function chargesFromRows(rows: string[][]): InvoiceParseResult {
  if (rows.length === 0) {
    return { sourceFormat: "csv", invoiceNumber: null, invoiceDate: null, charges: [] };
  }
  const header = rows[0]!.map((h) => h.trim());
  const colIndex = new Map<string, number>();
  header.forEach((h, i) => colIndex.set(h, i));

  const charges: InvoiceCharge[] = [];
  let invoiceNumber: string | null = null;
  let invoiceDate: string | null = null;

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const get = (h: string): string | undefined => {
      const idx = colIndex.get(h);
      return idx === undefined ? undefined : cells[idx];
    };
    const charge = mapRowToCharge(get);
    if (!charge) continue;
    charges.push(charge);

    if (invoiceNumber === null) {
      const raw = get(HEADERS.invoiceNumber)?.trim();
      if (raw) invoiceNumber = parseInvoiceNumber(raw);
    }
    if (invoiceDate === null) {
      const raw = get(HEADERS.invoiceDate)?.trim();
      if (raw) invoiceDate = /^\d+(\.\d+)?$/.test(raw) ? excelSerialToISODate(raw) : raw;
    }
  }
  return { sourceFormat: "csv", invoiceNumber, invoiceDate, charges };
}

export async function parseUpsCsv(filePath: string): Promise<InvoiceParseResult> {
  const text = await readFile(filePath, "utf8");
  return chargesFromRows(parseCsv(text));
}
