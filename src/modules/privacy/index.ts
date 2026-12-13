// Módulo PROTECCIÓN DE DATOS — reúne lo que cada módulo sabe de un paciente.
// No tiene tablas propias: solo usa las entradas públicas de los demás.
import type { Ctx } from "@/lib/context";
import { audit } from "@/lib/audit";
import { can } from "@/lib/rbac";
import { sha256 } from "@/lib/crypto";
import { BusinessError } from "@/lib/errors";
import * as patients from "@/modules/patients";
import * as scheduling from "@/modules/scheduling";
import * as clinical from "@/modules/clinical";
import * as billing from "@/modules/billing";

const { getPatient, listAnamneses } = patients;
const { listPatientAppointments } = scheduling;
const { exportClinical, exportPhotoFiles, exportPhotoList } = clinical;
const { exportBilling } = billing;

/** Derecho de acceso (nLPD art. 25): exporta todos los datos de un paciente (imágenes dentro, en base64). */
export async function exportPatientData(ctx: Ctx, patientId: string) {
  const { photoFiles, ...rest } = await collectPatientData(ctx, patientId, false);
  return { ...rest, ...(photoFiles && { photoFiles }) };
}

/**
 * Lo mismo para el ZIP del worker: las fotos van como lista con `load()` (se leen de una en una al escribirlas).
 */
export async function exportPatientDataLazy(ctx: Ctx, patientId: string) {
  return collectPatientData(ctx, patientId, true);
}

async function collectPatientData<L extends boolean>(ctx: Ctx, patientId: string, lazy: L) {
  if (!can(ctx, "privacy.export")) {
    await audit(ctx, "patient.export_denied", "Patient", patientId);
    throw new BusinessError(ctx.edition === "MEDICAL"
      ? "Solo un médico (o dirección con GLN) puede exportar los datos de una paciente"
      : "Solo dirección puede exportar los datos de una clienta");
  }
  const medical = ctx.edition === "MEDICAL";
  const [patient, anamneses, clinicalData, appointments, invoices, files] = await Promise.all([
    getPatient(ctx, patientId),
    medical ? listAnamneses(ctx, patientId) : [],
    medical ? exportClinical(ctx, patientId) : null,
    listPatientAppointments(ctx, patientId),
    can(ctx, "billing.view") ? exportBilling(ctx, patientId) : [],
    medical ? (lazy ? exportPhotoList(ctx, patientId) : exportPhotoFiles(ctx, patientId)) : null,
  ]);
  await audit(ctx, "patient.export", "Patient", patientId);
  return {
    exportedAt: new Date().toISOString(),
    patient,
    ...(medical && { anamneses, ...clinicalData }),
    appointments: appointments.map((a) => ({ startsAt: a.startsAt, service: a.service.name, status: a.status, notes: a.notes })),
    invoices,
    // Imágenes, incluidas las retiradas, salvo las que eran de OTRA paciente.
    photoFiles: files as (L extends true ? Awaited<ReturnType<typeof exportPhotoList>> : Awaited<ReturnType<typeof exportPhotoFiles>>) | null,
  };
}

// ---------- Fin del plazo de conservación (fotos) ----------

/** Mínimo legal: 20 años desde el fin del tratamiento (art. 128a CO; FMH; EDÖB). La base de datos lo impone también. */
export const MIN_RETENTION_YEARS = 20;

/**
 * Qué fotos se destruirían hoy. Una paciente queda protegida si tiene CUALQUIER actividad dentro del
 * plazo (anamnesis, citas, facturas o pagos, notas, inyecciones, fotos, consentimientos) o un bloqueo
 * legal activo. La huella identifica exactamente la lista: para ejecutar hay que confirmarla.
 */
export async function planPhotoDestruction(clinicId: string, retentionYears: number, now = new Date()) {
  if (!Number.isInteger(retentionYears) || retentionYears < MIN_RETENTION_YEARS) {
    throw new BusinessError(`El plazo de conservación no puede ser inferior a ${MIN_RETENTION_YEARS} años`);
  }
  const cutoff = new Date(now);
  cutoff.setFullYear(cutoff.getFullYear() - retentionYears);
  const sets = await Promise.all([
    patients.patientsWithActivitySince(clinicId, cutoff),
    scheduling.patientsWithActivitySince(clinicId, cutoff),
    billing.patientsWithActivitySince(clinicId, cutoff),
    clinical.patientsWithClinicalActivitySince(clinicId, cutoff),
  ]);
  const protectedIds = [...new Set(sets.flat())];
  const photos = await clinical.photosEligibleForDestruction(clinicId, protectedIds);
  const ids = photos.map((p) => p.id).sort();
  const byPatient = new Map<string, string[]>();
  for (const p of photos) byPatient.set(p.patientId, [...(byPatient.get(p.patientId) ?? []), p.id]);
  return {
    cutoff,
    photoIds: ids,
    patients: [...byPatient].map(([patientId, photoIds]) => ({ patientId, photoIds })),
    fingerprint: sha256(Buffer.from(`${clinicId}|${retentionYears}|${ids.join(",")}`)).slice(0, 16),
  };
}

/** Ejecuta la destrucción solo si la lista sigue siendo exactamente la que el operador revisó (misma huella). */
export async function executePhotoDestruction(clinicId: string, retentionYears: number, operator: string, confirm: string, now = new Date()) {
  if (!operator.trim()) throw new BusinessError("Indica quién ejecuta la destrucción (--operador)");
  const plan = await planPhotoDestruction(clinicId, retentionYears, now);
  if (plan.fingerprint !== confirm) {
    throw new BusinessError("La huella no coincide: la lista ha cambiado desde que se revisó. Vuelve a revisarla.");
  }
  const blobs = await clinical.destroyPhotos(clinicId, plan.photoIds, { operator: operator.trim(), retentionYears });
  return { destroyed: plan.photoIds.length, ...blobs };
}

export { EXPORT_TTL_DAYS, exportGaveUp, exportMaintenance, exportQueue, listExports, openExport, requestExport, runExport } from "./exports";
