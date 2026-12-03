// Shared normalization layer — used identically by the xlsx/CSV and PDF sources.
// This is the highest-risk code in the system: every wrong number the tool
// reports traces back to a bug here, so it is exhaustively unit-tested.

import type { ChargeClass } from "./types.js";

// ---------------------------------------------------------------------------
// Money → integer cents
// ---------------------------------------------------------------------------
// Handles both export format (dot decimal: "135.79") and Spanish/PDF format
// (comma decimal, dot thousands: "1.062,63"), plus leading and trailing-minus
// credits ("-5,00", "22.683,54-").

export function parseAmountToCents(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new Error(`bad amount: ${raw}`);
    return Math.round(raw * 100);
  }
  let s = raw.trim();
  if (s === "") throw new Error("empty amount");

  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  }
  if (s.endsWith("-")) {
    // trailing-minus credit notation, e.g. "22.683,54-"
    negative = true;
    s = s.slice(0, -1);
  }

  s = s.replace(/[^0-9.,]/g, ""); // strip currency symbols / spaces
  if (s === "") throw new Error(`bad amount: ${raw}`);

  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");

  let cents: number;
  if (lastDot === -1 && lastComma === -1) {
    cents = Math.round(parseInt(s, 10) * 100);
  } else {
    const decSep = lastDot > lastComma ? "." : ",";
    const thouSep = decSep === "." ? "," : ".";
    const normalized = s.split(thouSep).join("").replace(decSep, ".");
    const value = Number(normalized);
    if (!Number.isFinite(value)) throw new Error(`bad amount: ${raw}`);
    cents = Math.round(value * 100);
  }
  return negative ? -cents : cents;
}

/** Display-edge only: cents → "135.79". Never used in the math. */
export function centsToEuroString(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Dates — Excel serial → ISO (yyyy-mm-dd)
// ---------------------------------------------------------------------------
// Base 1899-12-30 accounts for Excel's 1900 leap-year bug for dates after
// 1900-03-01 (all real invoice dates). Fractional serials (time) are dropped.

const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;

export function excelSerialToISODate(serial: number | string): string {
  const n = typeof serial === "number" ? serial : Number(serial);
  if (!Number.isFinite(n)) throw new Error(`bad excel serial: ${serial}`);
  const d = new Date(EXCEL_EPOCH_UTC + Math.floor(n) * MS_PER_DAY);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Invoice number — undo xlsx scientific-notation / float coercion
// ---------------------------------------------------------------------------
// "1.23456789012E11" -> "123456789012"; "123456789012.0" -> "123456789012".

export function parseInvoiceNumber(raw: string | number): string {
  if (typeof raw === "number") return bigIntStringFromFinite(raw);
  const s = String(raw).trim();
  if (s === "") throw new Error("empty invoice number");
  if (/e/i.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`bad invoice number: ${raw}`);
    return bigIntStringFromFinite(n);
  }
  return s.replace(/\.0+$/, "");
}

function bigIntStringFromFinite(n: number): string {
  // Invoice numbers (~2e11) are well within Number's exact-integer range (2^53),
  // so rounding then BigInt is lossless.
  return BigInt(Math.round(n)).toString();
}

// ---------------------------------------------------------------------------
// Country → ISO-2
// ---------------------------------------------------------------------------
// Export already gives ISO-2 ("US", "ES"); PDF gives Spanish names. Returns
// null for unknowns so the caller can route to MISSING_FIELDS rather than guess.

const NAME_TO_ISO2: Record<string, string> = {
  // Spanish names (accent-stripped, upper) → ISO-2. Covers the carriers' EU +
  // common international destinations seen on real UPS Returns invoices.
  ESPANA: "ES", SPAIN: "ES",
  "ESTADOS UNIDOS": "US", "UNITED STATES": "US", EEUU: "US",
  FRANCIA: "FR", FRANCE: "FR",
  ALEMANIA: "DE", GERMANY: "DE", DEUTSCHLAND: "DE",
  ANDORRA: "AD",
  PORTUGAL: "PT",
  ITALIA: "IT", ITALY: "IT",
  "REINO UNIDO": "GB", "UNITED KINGDOM": "GB", "GRAN BRETANA": "GB",
  "PAISES BAJOS": "NL", NETHERLANDS: "NL", HOLANDA: "NL",
  BELGICA: "BE", BELGIUM: "BE",
  AUSTRIA: "AT",
  LUXEMBURGO: "LU", LUXEMBOURG: "LU",
  POLONIA: "PL", DINAMARCA: "DK", SUECIA: "SE", SUIZA: "CH", GRECIA: "GR",
  AUSTRALIA: "AU", CROACIA: "HR", LITUANIA: "LT", FINLANDIA: "FI", HUNGRIA: "HU",
  LETONIA: "LV", BULGARIA: "BG", RUMANIA: "RO", IRLANDA: "IE", NORUEGA: "NO",
  ISLANDIA: "IS", ESLOVENIA: "SI", SLOVENIA: "SI", ESTONIA: "EE",
  ESLOVAQUIA: "SK", ESLOUAQUIA: "SK", "ESLOVAQUIA REPUBLICA": "SK",
  "REPUBLICA CHECA": "CZ", "CHECA REPUBLICA": "CZ", CHEQUIA: "CZ",
  MALTA: "MT", CHIPRE: "CY",
  CANADA: "CA", MEXICO: "MX", BRASIL: "BR", ARGENTINA: "AR", CHILE: "CL",
  "HONG KONG": "HK", CHINA: "CN", JAPON: "JP", "COREA DEL SUR": "KR",
  SINGAPUR: "SG", TAIWAN: "TW", ISRAEL: "IL", "NUEVA ZELANDA": "NZ",
  "EMIRATOS ARABES": "AE", "EMIRATOS ARABES UNIDOS": "AE", "ARABIA SAUDITA": "SA",
  TURQUIA: "TR", INDIA: "IN", TAILANDIA: "TH", "SUDAFRICA": "ZA",
};

function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

export function countryToIso2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (s === "") return null;
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();
  const key = stripAccents(s).toUpperCase().replace(/\s+/g, " ");
  return NAME_TO_ISO2[key] ?? null;
}

// ---------------------------------------------------------------------------
// Weight → kg (actual + billed)
// ---------------------------------------------------------------------------
// Single value -> actual == billed. Dual "1,0/5,0" -> actual / billed (the
// dimensional/reweighed value is the second). Unit "K" = kg; "L" = lb -> kg.

const LB_TO_KG = 0.45359237;

export function parseWeightKg(
  raw: string | number,
  unit?: string | null,
): { actualKg: number; billedKg: number } {
  const parts = String(raw)
    .trim()
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (parts.length === 0) throw new Error(`bad weight: ${raw}`);

  const nums = parts.map(parseDecimal);
  let actual = nums[0]!;
  let billed = nums.length > 1 ? nums[1]! : nums[0]!;

  if (unit && unit.trim().toUpperCase().startsWith("L")) {
    actual *= LB_TO_KG;
    billed *= LB_TO_KG;
  }
  return { actualKg: actual, billedKg: billed };
}

/** Parse a single decimal token that may use comma or dot as the separator. */
export function parseDecimal(token: string): number {
  const s = token.trim();
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normalized: string;
  if (lastDot === -1 && lastComma === -1) {
    normalized = s;
  } else {
    const decSep = lastDot > lastComma ? "." : ",";
    const thouSep = decSep === "." ? "," : ".";
    normalized = s.split(thouSep).join("").replace(decSep, ".");
  }
  const v = Number(normalized);
  if (!Number.isFinite(v)) throw new Error(`bad decimal: ${token}`);
  return v;
}

// ---------------------------------------------------------------------------
// Charge classification code
// ---------------------------------------------------------------------------

const KNOWN_CLASSES: ChargeClass[] = ["FRT", "FSC", "ACC", "BRK", "TAX", "EXM", "CUS"];

export function chargeClass(code: string | null | undefined): ChargeClass {
  const c = (code ?? "").trim().toUpperCase();
  return (KNOWN_CLASSES as string[]).includes(c) ? (c as ChargeClass) : "OTHER";
}

/** The transport line we audit is `Código de clasificación de cargo == FRT`. */
export function isTransport(code: string | null | undefined): boolean {
  return chargeClass(code) === "FRT";
}
