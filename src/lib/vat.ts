// IVA de un servicio según quién hace el tratamiento (revisión fiscal PR 13).
// - Curativo por profesional autorizado: excluido del IVA (art. 21 al. 2 núm. 3 LIVA). Se configura como FIXED 0.
// - Solo estético: excluido SOLO si lo hace personalmente un médico o dentista autorizado en Suiza
//   (art. 34 al. 3 letra a OIVA; práctica AFC). Si lo hace enfermería o una esteticista, 8,1 %, también con
//   supervisión médica mientras la fiduciaria no confirme otra cosa.
// - Producto vendido aparte: FIXED 810 (cosmética) o 260 (medicamento).
// Ojo: si una factura muestra IVA sobre algo excluido, ese IVA se debe igual (art. 27 al. 2 LIVA).
import type { Role, ServiceVatRule } from "@prisma/client";
import { isPhysician } from "./rbac";

export const STANDARD_VAT_BP = 810;
export const SWISS_VAT_RATES_BP = [0, 260, 380, 810] as const;

export function serviceVatRateBp(
  service: { vatRule: ServiceVatRule; vatRateBp: number },
  performer: { role: Role; gln: string | null } | null,
): number {
  if (service.vatRule === "FIXED") return service.vatRateBp;
  return performer && isPhysician({ role: performer.role, physician: !!performer.gln }) ? 0 : STANDARD_VAT_BP;
}

/** Día (en Zúrich) de un instante, como fecha sin hora para columnas DATE. */
export function swissDay(d: Date): Date {
  return new Date(`${d.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" })}T00:00:00Z`);
}
