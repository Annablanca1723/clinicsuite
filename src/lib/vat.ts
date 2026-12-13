// IVA de un servicio según quién hace el tratamiento (revisión fiscal PR 13).
// - Curativo por profesional autorizado: excluido del IVA (art. 21 al. 2 núm. 3 LIVA). Se configura como CURATIVE
//   (clasificación expresa; revisión fiscal PR 26): solo así la línea de la cita sale marcada «curativa».
//   Un FIXED 0 NO cuenta como curativo: si lo hace enfermería, la factura no se emite sin la marca.
// - Solo estético: excluido SOLO si lo hace personalmente un médico o dentista autorizado en Suiza
//   (art. 34 al. 3 letra a OIVA; práctica AFC). Si lo hace enfermería o una esteticista, 8,1 %, también con
//   supervisión médica mientras la fiduciaria no confirme otra cosa.
// - Producto vendido aparte: FIXED 810 (cosmética) o 260 (medicamento).
// Ojo: si una factura muestra IVA sobre algo excluido, ese IVA se debe igual (art. 27 al. 2 LIVA).
import type { Role, ServiceVatRule } from "@prisma/client";
import { isPhysician, physicianFlag } from "./rbac";

export const STANDARD_VAT_BP = 810;
export const SWISS_VAT_RATES_BP = [0, 260, 380, 810] as const;

export function serviceVatRateBp(
  service: { vatRule: ServiceVatRule; vatRateBp: number },
  performer: { role: Role; gln: string | null; glnVerifiedAt?: Date | null } | null,
): number {
  if (service.vatRule === "FIXED") return service.vatRateBp;
  const physician = !!performer && isPhysician({ role: performer.role, physician: physicianFlag(performer) });
  if (service.vatRule === "CURATIVE") {
    // Asistencia curativa (art. 21 al. 2 núm. 3 LIVA): solo excluida si la presta un profesional sanitario.
    return performer && (performer.role === "NURSE" || physician) ? 0 : STANDARD_VAT_BP;
  }
  return physician ? 0 : STANDARD_VAT_BP;
}

/** Día (en Zúrich) de un instante, como fecha sin hora para columnas DATE. */
export function swissDay(d: Date): Date {
  return new Date(`${d.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" })}T00:00:00Z`);
}

/**
 * ¿Puede esta persona prestar asistencia sanitaria excluida del IVA (art. 21 al. 2 núm. 3 LIVA, art. 35 OIVA)?
 * Médicos (también dirección con GLN) y enfermería DE LA MISMA CLÍNICA (revisión fiscal PR 24, R1).
 * Una esteticista, recepción o dirección sin GLN, nunca: en un centro inscrito en el IVA, sus prestaciones
 * llevan IVA (ronda de 117 pruebas, 77). Misma regla que is_health_professional_of_clinic() en la base.
 */
export function isHealthProfessional(
  performer: { role: Role; gln: string | null; glnVerifiedAt?: Date | null; clinicId: string } | null | undefined,
  clinicId: string,
): boolean {
  if (!performer || performer.clinicId !== clinicId) return false;
  return performer.role === "NURSE" || isPhysician({ role: performer.role, physician: physicianFlag(performer) });
}

/** Médico (o dirección con GLN) de la misma clínica: puede poner el 0 % sin marcar «curativa». */
export function isPhysicianOf(performer: { role: Role; gln: string | null; glnVerifiedAt?: Date | null; clinicId: string } | null | undefined, clinicId: string): boolean {
  return !!performer && performer.clinicId === clinicId && isPhysician({ role: performer.role, physician: physicianFlag(performer) });
}

export const ZERO_VAT_NEEDS_HEALTH_PROFESSIONAL =
  "Sin IVA solo si el tratamiento lo hace un médico o enfermería (asistencia sanitaria). Lo que hace una esteticista u otra persona lleva IVA (8,1 %): cambia el IVA de la línea o indica quién hizo el tratamiento.";

export const PRODUCT_NEVER_ZERO_VAT =
  "Un producto nunca va sin IVA: cosmética 8,1 %, medicamento 2,6 %.";

export const NURSE_ZERO_VAT_NEEDS_CURATIVE =
  "Si lo hace enfermería, sin IVA solo la asistencia sanitaria curativa: marca «Asistencia sanitaria curativa (no estética)». Lo estético de enfermería lleva el 8,1 %.";
