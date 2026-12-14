import { BusinessError } from "./errors";
// Importes en céntimos (Rappen). IVA en puntos básicos (810 = 8,1 %).

/** Redondeo suizo a 5 céntimos, usado en el total a pagar. */
export function roundTo5(rappen: number): number {
  return Math.round(rappen / 5) * 5;
}

export function vatOf(netRappen: number, vatRateBp: number): number {
  return Math.round((netRappen * vatRateBp) / 10000);
}

export interface LineInput {
  quantity: number;
  unitPriceRappen: number;
  vatRateBp: number;
  /** Descuento de la línea en puntos básicos (1000 = 10 %). El IVA se calcula sobre el importe ya rebajado. */
  discountBp?: number;
  /** Importe ya guardado de la línea (manda sobre el cálculo: p. ej. el resto de la última línea de un abono). */
  lineTotalRappen?: number;
}

export function lineNet(l: LineInput): number {
  const d = l.discountBp ?? 0;
  // Siempre en enteros exactos (como round() de PostgreSQL, que lo comprueba igual): cantidad en
  // centésimas × precio × (10000 − descuento) / 1 000 000, redondeado al céntimo (mitades hacia arriba).
  const num = BigInt(Math.round(l.quantity * 100)) * BigInt(l.unitPriceRappen) * BigInt(10000 - d);
  const den = BigInt(1_000_000);
  return Number((num * BigInt(2) + den) / (den * BigInt(2)));
}

/** «10» o «12,5» (por ciento) → puntos básicos. Vacío = sin descuento. */
export function parseDiscountPercent(raw: string): number {
  const t = raw.trim().replace(",", ".").replace(/\s*%$/, "");
  if (!t) return 0;
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(t)) throw new BusinessError("Descuento no válido: escribe un porcentaje entre 0 y 99,99 (por ejemplo 10)");
  return Math.round(Number(t) * 100);
}

/** Totales de una factura; el IVA se calcula agrupado por tipo, como en el decreto de IVA. */
export function invoiceTotals(lines: LineInput[]) {
  const byRate = new Map<number, number>();
  let subtotal = 0;
  for (const l of lines) {
    const net = l.lineTotalRappen ?? lineNet(l);
    subtotal += net;
    byRate.set(l.vatRateBp, (byRate.get(l.vatRateBp) ?? 0) + net);
  }
  let vat = 0;
  const vatBreakdown: { rateBp: number; netRappen: number; vatRappen: number }[] = [];
  for (const [rateBp, net] of [...byRate.entries()].sort((a, b) => a[0] - b[0])) {
    const v = vatOf(net, rateBp);
    vat += v;
    vatBreakdown.push({ rateBp, netRappen: net, vatRappen: v });
  }
  return { subtotal, vat, total: roundTo5(subtotal + vat), vatBreakdown };
}

export function chf(rappen: number): string {
  return new Intl.NumberFormat("de-CH", { style: "currency", currency: "CHF" }).format(rappen / 100);
}

/**
 * Importe escrito por una persona → Rappen. Admite «45», «45.50», «45,50», «1'200.00» y «CHF 45».
 * Cualquier otra cosa («abc», «-5», «4.5.6») es un error: nunca se convierte en 0 sin avisar (F7).
 */
export function parseChf(input: string): number {
  const s = input.trim().replace(/^CHF\s*/i, "").replace(/['’\s]/g, "");
  if (!/^\d{1,9}([.,]\d{1,2})?$/.test(s)) throw new BusinessError("Importe no válido: escribe por ejemplo 45 o 45.50");
  return Math.round(Number(s.replace(",", ".")) * 100);
}

export const vatLabel = (bp: number) => (bp === 0 ? "sin IVA" : `${(bp / 100).toLocaleString("es-CH")} %`);
