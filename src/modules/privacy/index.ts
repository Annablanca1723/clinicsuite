// Módulo PROTECCIÓN DE DATOS — reúne lo que cada módulo sabe de un paciente.
// No tiene tablas propias: solo usa las entradas públicas de los demás.
import type { Ctx } from "@/lib/context";
import { audit } from "@/lib/audit";
import { assertCan } from "@/lib/rbac";
import { can } from "@/lib/rbac";
import { getPatient, listAnamneses } from "@/modules/patients";
import { listPatientAppointments } from "@/modules/scheduling";
import { exportClinical, exportPhotoFiles } from "@/modules/clinical";
import { exportBilling } from "@/modules/billing";

/** Derecho de acceso (nLPD art. 25): exporta todos los datos de un paciente. */
export async function exportPatientData(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  const [patient, anamneses, clinical, appointments, invoices, photoFiles] = await Promise.all([
    getPatient(ctx, patientId),
    listAnamneses(ctx, patientId),
    exportClinical(ctx, patientId),
    listPatientAppointments(ctx, patientId),
    can(ctx.role, "billing.view") ? exportBilling(ctx, patientId) : [],
    exportPhotoFiles(ctx, patientId),
  ]);
  await audit(ctx, "patient.export", "Patient", patientId);
  return {
    exportedAt: new Date().toISOString(),
    patient,
    anamneses,
    ...clinical,
    appointments: appointments.map((a) => ({ startsAt: a.startsAt, service: a.service.name, status: a.status, notes: a.notes })),
    invoices,
    // Imágenes (JPEG en base64), incluidas las retiradas: forman parte de los datos de la paciente.
    photoFiles,
  };
}
