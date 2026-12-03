// One entry point for "parse this invoice file, whoever the carrier is".
// PDFs and UPS billing exports keep their dedicated, battle-tested parsers;
// everything else goes through the generic column-mapping importer.

import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { parseInvoice, type InvoiceParseResult, type SourceFormat } from "../ingest/source.js";
import { HEADERS } from "../ingest/columns.js";
import { importGenericInvoice, type GenericInvoiceImport, type GenericInvoiceOptions } from "./invoiceImport.js";
import { parseDelimited, readRawRows, sniffXlsxRows } from "./tabular.js";

export type ParserChoice = "auto" | "ups" | "generic";

export interface ParseAnyOptions extends Omit<GenericInvoiceOptions, "fallbackInvoiceNumber" | "sourceFormat"> {
  parser?: ParserChoice;
}

export interface ParseAnyResult {
  parser: "ups" | "generic";
  parsed: InvoiceParseResult;
  generic?: GenericInvoiceImport; // mapping/layout/warnings when the generic importer ran
}

function formatOf(filename: string): SourceFormat {
  const ext = extname(filename).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (ext === ".xlsx" || ext === ".xlsm") return "xlsx";
  if (ext === ".csv" || ext === ".txt" || ext === ".tsv") return "csv";
  throw new Error(`Unsupported invoice format: ${ext || "(none)"} (use .csv, .xlsx or .pdf)`);
}

/** True when the first rows carry the UPS billing-export ("Versión 2.1") headers. */
export function looksLikeUpsExport(rows: string[][]): boolean {
  return rows.slice(0, 25).some((r) => r.some((c) => c.trim() === HEADERS.tracking) && r.some((c) => c.trim() === HEADERS.net));
}

async function viaTempFile<T>(buf: Buffer, filename: string, fn: (path: string) => Promise<T>): Promise<T> {
  const tmp = join(tmpdir(), `cia-${Date.now()}-${Math.random().toString(36).slice(2)}-${basename(filename).replace(/[^\w.-]/g, "_")}`);
  await writeFile(tmp, buf);
  try {
    return await fn(tmp);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

export async function parseAnyInvoice(buf: Buffer, filename: string, opts: ParseAnyOptions = {}): Promise<ParseAnyResult> {
  const format = formatOf(filename);
  const choice = opts.parser ?? "auto";
  if (format === "pdf") {
    if (choice === "generic") throw new Error("The generic importer reads CSV/XLSX; PDFs are supported for the UPS layout only.");
    return { parser: "ups", parsed: await viaTempFile(buf, filename, parseInvoice) };
  }

  const head = format === "xlsx" ? await sniffXlsxRows(buf, 25) : parseDelimited(buf.toString("utf8").slice(0, 64 * 1024)).slice(0, 25);
  const ups = choice === "ups" || (choice === "auto" && looksLikeUpsExport(head));
  if (ups) {
    // UPS's own CSV parser is comma-only; anything else falls through to the generic importer.
    return { parser: "ups", parsed: await viaTempFile(buf, filename, parseInvoice) };
  }

  const { rows } = await readRawRows(buf, filename);
  const fallback = basename(filename, extname(filename));
  const generic = importGenericInvoice(rows, {
    ...(opts.mapping ? { mapping: opts.mapping } : {}),
    ...(opts.layout ? { layout: opts.layout } : {}),
    fallbackInvoiceNumber: fallback,
    sourceFormat: format,
  });
  return { parser: "generic", parsed: generic, generic };
}
