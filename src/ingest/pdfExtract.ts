// Extract text from a PDF as positioned lines (text items grouped by y, sorted
// by x). The reconstructed lines feed the block parser. Page-by-page so memory
// stays bounded on the 1831-page real invoice.

import { readFile } from "node:fs/promises";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface PageLines {
  page: number;
  lines: string[];
}

export interface ExtractOptions {
  firstPage?: number;
  lastPage?: number;
}

export async function extractPdfLines(filePath: string, opts: ExtractOptions = {}): Promise<PageLines[]> {
  const data = new Uint8Array(await readFile(filePath));
  const doc = await getDocument({ data, useSystemFonts: true, isEvalSupported: false }).promise;
  const first = opts.firstPage ?? 1;
  const last = Math.min(opts.lastPage ?? doc.numPages, doc.numPages);

  const out: PageLines[] = [];
  for (let p = first; p <= last; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    out.push({ page: p, lines: itemsToLines(tc.items as TextItemLike[]) });
    page.cleanup();
  }
  await doc.destroy();
  return out;
}

interface TextItemLike {
  str: string;
  transform: number[];
}

/** Group text items into lines by rounded y, ordered top→bottom, left→right. */
export function itemsToLines(items: TextItemLike[]): string[] {
  const byY = new Map<number, { x: number; str: string }[]>();
  for (const it of items) {
    if (!it.str || !it.transform) continue;
    const x = it.transform[4] ?? 0;
    const y = Math.round(it.transform[5] ?? 0);
    const arr = byY.get(y);
    if (arr) arr.push({ x, str: it.str });
    else byY.set(y, [{ x, str: it.str }]);
  }
  return [...byY.keys()]
    .sort((a, b) => b - a)
    .map((y) =>
      byY
        .get(y)!
        .sort((a, b) => a.x - b.x)
        .map((s) => s.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((l) => l !== "");
}
