const TZ = "Europe/Zurich";
export const fDate = (d?: Date | null) => (d ? d.toLocaleDateString("es-CH", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric" }) : "");
export const fTime = (d: Date) => d.toLocaleTimeString("es-CH", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
export const fDateTime = (d: Date) => `${fDate(d)} ${fTime(d)}`;
export const isoDay = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: TZ });

export const STATUS_LABEL: Record<string, string> = {
  BOOKED: "Reservada", CONFIRMED: "Confirmada", ARRIVED: "En clínica", DONE: "Hecha", CANCELLED: "Anulada", NO_SHOW: "No vino",
  DRAFT: "Borrador", ISSUED: "Pendiente", PAID: "Pagada",
};
export const METHOD_LABEL: Record<string, string> = { CASH: "Efectivo", CARD: "Tarjeta", TWINT: "TWINT", TRANSFER: "Transferencia" };
export const UNIT_LABEL: Record<string, string> = { UNIT: "U", ML: "ml", PIECE: "ud." };

/** «AAAA-MM-DD» real (rechaza «2026-02-31»); null si no lo es. */
export function parseIsoDay(s: string | undefined | null): string | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? s : null;
}

/** Instante en que empieza el día «AAAA-MM-DD» en Zúrich (00:00 hora suiza, con o sin horario de verano). */
export function zurichDayStart(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const utc = Date.UTC(y, m - 1, d);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(utc));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const offset = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - utc;
  return new Date(utc - offset);
}

/** El día siguiente a «AAAA-MM-DD» (sin husos: aritmética de calendario). */
export function nextIsoDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
