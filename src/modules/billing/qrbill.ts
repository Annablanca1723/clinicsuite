// QR-factura suiza (Swiss Payment Standards, «Swiss Implementation Guidelines for the QR-bill», v2.3).
// Solo direcciones estructuradas (tipo S): las combinadas (K) no se admiten desde noviembre de 2025.
import { compactIban, isQrIban, mod97 } from "@/lib/swiss";

export interface QrAddress {
  name: string;
  street?: string | null;
  houseNumber?: string | null;
  postalCode: string;
  town: string;
  country: string; // ISO 3166-1 alfa-2
}

export interface QrBillData {
  iban: string;
  creditor: QrAddress;
  amountRappen: number | null; // null = importe en blanco
  debtor: QrAddress | null;
  reference: { type: "QRR" | "SCOR" | "NON"; value: string };
  message?: string | null; // «Mitteilungen» sin estructura, máx. 140
}

/** Dígito de control de la referencia QR (módulo 10 recursivo). */
export function mod10Recursive(digits: string): number {
  const table = [0, 9, 4, 6, 8, 2, 7, 1, 3, 5];
  let carry = 0;
  for (const d of digits) carry = table[(carry + Number(d)) % 10];
  return (10 - carry) % 10;
}

/** Referencia QR (27 cifras) a partir de un número de factura como «2026-00012». */
export function qrReference(invoiceNumber: string): string {
  const base = invoiceNumber.replace(/\D/g, "").padStart(26, "0");
  if (base.length > 26) throw new Error("Número de factura demasiado largo para la referencia QR");
  return base + mod10Recursive(base);
}

/** Referencia del acreedor ISO 11649 («RF» + 2 cifras de control + hasta 21 caracteres). */
export function scorReference(invoiceNumber: string): string {
  const body = invoiceNumber.replace(/[^0-9A-Z]/gi, "").toUpperCase();
  if (!body || body.length > 21) throw new Error("Número de factura no válido para la referencia");
  const check = 98 - mod97(body + "RF00");
  return `RF${String(check).padStart(2, "0")}${body}`;
}

/** Con QR-IBAN la referencia QR es obligatoria; con IBAN normal se usa la referencia ISO 11649. */
export function referenceFor(iban: string, invoiceNumber: string): QrBillData["reference"] {
  return isQrIban(iban) ? { type: "QRR", value: qrReference(invoiceNumber) } : { type: "SCOR", value: scorReference(invoiceNumber) };
}

/** Juego de caracteres de la IG v2.3, apartado 4.1.1: latín básico, Latin-1, Latin Extended-A, Ș ș Ț ț y €; el resto se sustituye. */
function clean(s: string | null | undefined, max: number): string {
  return (s ?? "").replace(/[\r\n]+/g, " ").normalize("NFC").replace(/[^\u0020-\u007E\u00A0-\u017F\u0218-\u021B\u20AC]/gu, ".").trim().slice(0, max);
}

function address(a: QrAddress | null): string[] {
  if (!a) return ["", "", "", "", "", "", ""];
  return ["S", clean(a.name, 70), clean(a.street, 70), clean(a.houseNumber, 16), clean(a.postalCode, 16), clean(a.town, 35), a.country];
}

/** Texto que va dentro del código QR (separado por saltos de línea, sin salto final). */
export function qrPayload(d: QrBillData): string {
  if (d.amountRappen !== null && (d.amountRappen < 1 || d.amountRappen > 99_999_999_999)) throw new Error("Importe fuera de rango para la QR-factura");
  const amount = d.amountRappen === null ? "" : (d.amountRappen / 100).toFixed(2);
  return [
    "SPC", "0200", "1",
    compactIban(d.iban),
    ...address(d.creditor),
    "", "", "", "", "", "", "", // acreedor final: reservado
    amount, "CHF",
    ...address(d.debtor),
    d.reference.type, d.reference.type === "NON" ? "" : d.reference.value,
    clean(d.message, 140),
    "EPD",
  ].join("\n");
}

/** Referencia impresa en grupos (QR: 2+5×5; ISO 11649: grupos de 4). */
export function formatReference(r: QrBillData["reference"]): string {
  if (r.type === "QRR") return `${r.value.slice(0, 2)} ${r.value.slice(2).replace(/(.{5})/g, "$1 ").trim()}`;
  if (r.type === "SCOR") return r.value.replace(/(.{4})/g, "$1 ").trim();
  return "";
}
