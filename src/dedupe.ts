// Duplicate-invoice guard. Re-uploading the same invoice_number would
// double the leakage total, so it is hard-rejected. The app DB enforces this
// with UNIQUE(invoice_number); this is the application-layer check that turns
// the collision into a clear, actionable error.

export class DuplicateInvoiceError extends Error {
  constructor(
    public readonly invoiceNumber: string,
    public readonly importedAt?: string,
  ) {
    super(
      `Invoice ${invoiceNumber} was already imported` +
        (importedAt ? ` on ${importedAt}` : "") +
        ". Delete the prior import to re-import (e.g. an amended invoice).",
    );
    this.name = "DuplicateInvoiceError";
  }
}

export interface ImportedInvoice {
  invoiceNumber: string;
  importedAt?: string;
}

/**
 * Throws DuplicateInvoiceError if invoiceNumber is already present. `existing`
 * is whatever the app DB already holds (a Set or list of imported invoices).
 */
export function assertNotDuplicate(
  invoiceNumber: string,
  existing: Iterable<ImportedInvoice> | Set<string>,
): void {
  if (existing instanceof Set) {
    if (existing.has(invoiceNumber)) throw new DuplicateInvoiceError(invoiceNumber);
    return;
  }
  for (const inv of existing) {
    if (inv.invoiceNumber === invoiceNumber) {
      throw new DuplicateInvoiceError(invoiceNumber, inv.importedAt);
    }
  }
}
