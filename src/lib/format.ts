const TZ = "Europe/Zurich";
export const fDate = (d?: Date | null) => (d ? d.toLocaleDateString("es-CH", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric" }) : "");
export const fTime = (d: Date) => d.toLocaleTimeString("es-CH", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
export const fDateTime = (d: Date) => `${fDate(d)} ${fTime(d)}`;
export const isoDay = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: TZ });
/** Año en Zúrich de un instante (Nochevieja después de las 23:00 UTC ya es el año nuevo). */
export const swissYear = (d: Date) => Number(isoDay(d).slice(0, 4));
/** Hoy en Zúrich como «AAAA-MM-DD», sin depender de la TZ del proceso. */
export const swissToday = () => isoDay(new Date());

export const STATUS_LABEL: Record<string, string> = {
  BOOKED: "Reservada", CONFIRMED: "Confirmada", ARRIVED: "En clínica", DONE: "Hecha", CANCELLED: "Anulada", NO_SHOW: "No vino",
  DRAFT: "Borrador", ISSUED: "Pendiente", PAID: "Pagada", CREDITED: "Abonada",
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

/** Instante de «AAAA-MM-DD» a las «HH:MM» hora suiza (con o sin horario de verano), sin depender del TZ del servidor. */
export function zurichDateTime(day: string, time: string): Date | null {
  const d = parseIsoDay(day);
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!d || !m) return null;
  const [y, mo, da] = d.split("-").map(Number);
  const wall = Date.UTC(y, mo - 1, da, Number(m[1]), Number(m[2]));
  // Desfase de Zúrich en ese momento (se calcula dos veces por si el primer intento cae al otro lado del cambio de hora).
  let t = wall;
  for (let i = 0; i < 2; i++) t = wall - zurichOffsetMs(new Date(t));
  return new Date(t);
}

/** Minutos desde las 00:00 en Zúrich (para comprobar horarios). */
export function zurichMinutes(d: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return get("hour") * 60 + get("minute");
}

function zurichOffsetMs(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - Math.floor(at.getTime() / 60_000) * 60_000;
}
