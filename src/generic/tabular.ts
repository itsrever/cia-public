// Generic tabular reader: any CSV (comma / semicolon / tab / pipe delimited) or
// XLSX file -> a header row + string cells. The generic rate-card and invoice
// importers sit on top of this, so neither cares what format a carrier ships.

import ExcelJS from "exceljs";
import { extname } from "node:path";

export interface Table {
  header: string[];
  rows: string[][];
  /** 0-based index of the header row in the original sheet (rows above it were titles/notes). */
  headerRowIndex: number;
  sheetName?: string;
}

/** Detect the delimiter from the first few lines (most consistent non-zero count wins). */
export function detectDelimiter(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "").slice(0, 20);
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestScore = -1;
  for (const d of candidates) {
    const counts = lines.map((l) => countOutsideQuotes(l, d));
    const nonZero = counts.filter((c) => c > 0);
    if (nonZero.length === 0) continue;
    // Score: how many lines share the modal count, weighted by that count.
    const freq = new Map<number, number>();
    for (const c of nonZero) freq.set(c, (freq.get(c) ?? 0) + 1);
    const [modal, modalFreq] = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]!;
    const score = modalFreq * 1000 + modal;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

function countOutsideQuotes(line: string, d: string): number {
  let n = 0;
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (!q && ch === d) n++;
  }
  return n;
}

/** RFC-4180-ish CSV parse with a configurable delimiter (quotes, escaped quotes, embedded newlines). */
export function parseDelimited(text: string, delimiter = detectDelimiter(text)): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
  }
  return rows;
}

function cellToString(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    const v = value as { result?: unknown; text?: unknown; richText?: Array<{ text: string }> };
    if (v.result != null) return cellToString(v.result);
    if (v.richText) return v.richText.map((r) => r.text).join("");
    if (v.text != null) return String(v.text);
    return "";
  }
  return String(value);
}

/** Read every non-empty row of the first non-empty worksheet of an XLSX buffer. */
export async function readXlsxRows(buf: Buffer | ArrayBuffer): Promise<{ rows: string[][]; sheetName: string }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as ArrayBuffer);
  for (const ws of wb.worksheets) {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const vals = (row.values as unknown[]).slice(1).map(cellToString);
      if (vals.some((v) => v.trim() !== "")) rows.push(vals);
    });
    if (rows.length > 0) return { rows, sheetName: ws.name };
  }
  return { rows: [], sheetName: "" };
}

/** Raw rows from a CSV/XLSX buffer, by filename extension. */
export async function readRawRows(buf: Buffer, filename: string): Promise<{ rows: string[][]; sheetName?: string }> {
  const ext = extname(filename).toLowerCase();
  if (ext === ".xlsx" || ext === ".xlsm") return readXlsxRows(buf);
  if (ext === ".csv" || ext === ".txt" || ext === ".tsv" || ext === "") {
    return { rows: parseDelimited(buf.toString("utf8")) };
  }
  throw new Error(`Unsupported file type ${ext} (use .csv or .xlsx)`);
}

/**
 * Pick the header row: within the first 25 rows, the row that scores best on
 * `scoreHeader` (falls back to the first row with >= 2 non-empty cells). Rows
 * above it (report titles, account banners) are dropped.
 */
export function toTable(raw: string[][], scoreHeader: (cells: string[]) => number): Table {
  let headerRowIndex = -1;
  let best = 0;
  for (let i = 0; i < Math.min(raw.length, 25); i++) {
    const score = scoreHeader(raw[i]!);
    if (score > best) {
      best = score;
      headerRowIndex = i;
    }
  }
  if (headerRowIndex < 0) headerRowIndex = Math.max(0, raw.findIndex((r) => r.filter((c) => c.trim() !== "").length >= 2));
  const header = (raw[headerRowIndex] ?? []).map((h) => h.trim());
  const width = header.length;
  const rows = raw.slice(headerRowIndex + 1).map((r) => {
    const out = r.slice(0, Math.max(width, r.length));
    while (out.length < width) out.push("");
    return out;
  });
  return { header, rows, headerRowIndex };
}

/** First `n` rows of the first worksheet, streamed (cheap header sniff on a 100k-row export). */
export async function sniffXlsxRows(buf: Buffer, n = 25): Promise<string[][]> {
  const { Readable } = await import("node:stream");
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buf), { sharedStrings: "cache", worksheets: "emit", entries: "emit" });
  const out: string[][] = [];
  for await (const ws of reader) {
    for await (const row of ws as AsyncIterable<ExcelJS.Row>) {
      out.push((row.values as unknown[]).slice(1).map(cellToString));
      if (out.length >= n) break;
    }
    break;
  }
  return out;
}
