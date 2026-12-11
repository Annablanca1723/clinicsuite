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
