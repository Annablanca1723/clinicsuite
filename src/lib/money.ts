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
}

export function lineNet(l: LineInput): number {
  return Math.round(l.quantity * l.unitPriceRappen);
}

/** Totales de una factura; el IVA se calcula agrupado por tipo, como en el decreto de IVA. */
export function invoiceTotals(lines: LineInput[]) {
  const byRate = new Map<number, number>();
  let subtotal = 0;
  for (const l of lines) {
    const net = lineNet(l);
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

export function parseChf(input: string): number {
  const n = Number(input.replace(/[^0-9.,-]/g, "").replace(",", "."));
  if (!Number.isFinite(n)) throw new Error("Importe no válido");
  return Math.round(n * 100);
}

export const vatLabel = (bp: number) => (bp === 0 ? "exento" : `${(bp / 100).toLocaleString("es-CH")} %`);
