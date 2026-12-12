// Registro de accesos también para LECTURAS (OPDo art. 4): quién consultó listados, agenda y facturas.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { listAppointments, listPatientAppointments } from "@/modules/scheduling";
import { listAnamneses, listPatients } from "@/modules/patients";
import { listInvoices, listPatientInvoices } from "@/modules/billing";
import { listPhotos, recordInjection } from "@/modules/clinical";
import { lotRecall } from "@/modules/inventory";
import { listAudit } from "@/lib/audit";
import { makeClinic, signTreatmentConsent } from "./helpers";

describe("registro de lecturas", () => {
  it("cada consulta de datos de pacientes deja rastro, sin guardar lo que se buscó", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c);
    await listPatients(c.ctx.RECEPTION, "Meier");
    await listAppointments(c.ctx.RECEPTION, new Date(), new Date(Date.now() + 86400_000));
    await listPatientAppointments(c.ctx.RECEPTION, c.patient.id);
    await listInvoices(c.ctx.RECEPTION);
    await listPatientInvoices(c.ctx.RECEPTION, c.patient.id);
    await listAnamneses(c.ctx.DOCTOR, c.patient.id);
    await listPhotos(c.ctx.DOCTOR, c.patient.id);

    const logs = await db.auditLog.findMany({ where: { clinicId: c.clinic.id }, orderBy: { id: "asc" } });
    expect(logs.map((l) => l.action)).toEqual([
      "patient.list", "agenda.view", "appointment.list_patient", "invoice.list", "invoice.list_patient", "anamnesis.view", "photo.list",
    ]);
    expect(logs[0].userId).toBe(c.users.RECEPTION.id);
    expect(JSON.stringify(logs[0].detail)).not.toContain("Meier");
    // Qué pacientes salieron en la búsqueda (ids internos), para responder a «¿quién ha visto mis datos?».
    expect(logs[0].detail).toMatchObject({ search: true, patientIds: [c.patient.id] });
  });

  it("la retirada de lote registra qué pacientes se vieron, y consultar el registro también queda registrado", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c);
    await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 2, warningsReviewed: true });
    await lotRecall(c.ctx.DOCTOR, c.lot.id);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "lot.recall_view", entityId: c.lot.id } });
    expect(log.detail).toMatchObject({ patients: 1, patientIds: [c.patient.id] });
    await listAudit(c.ctx.OWNER);
    expect(await db.auditLog.count({ where: { clinicId: c.clinic.id, action: "audit.view" } })).toBe(1);
  });
});
