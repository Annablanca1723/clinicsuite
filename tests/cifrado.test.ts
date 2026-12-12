// Los datos de salud se guardan cifrados en la base de datos (revisión legal y de seguridad).
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createAppointment, listPatientAppointments } from "@/modules/scheduling";
import { cancelInvoice, createInvoice, getInvoice } from "@/modules/billing";
import { exportPatientData } from "@/modules/privacy";
import { exportClinical, getClinicalRecord, recordInjection } from "@/modules/clinical";
import { adjustLot, lotRecall } from "@/modules/inventory";
import { makeClinic, signTreatmentConsent } from "./helpers";

describe("cifrado de datos de salud", () => {
  it("la zona de inyección y las notas de la cita no se guardan en claro", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c);
    const startsAt = new Date(Date.now() + 3 * 86400_000);
    startsAt.setHours(9, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.botox.id, startsAt,
      notes: "Embarazada: consultar antes",
    });
    const rawAppt = await db.appointment.findUniqueOrThrow({ where: { id: appt.id } });
    expect(rawAppt.notes).toMatch(/^v1:/);

    const inj = await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "labio superior", quantity: 4, warningsReviewed: true });
    const rawInj = await db.injectionRecord.findUniqueOrThrow({ where: { id: inj.id } });
    expect(rawInj.zone).toMatch(/^v1:/);

    // Quien tiene permiso lo sigue viendo en claro.
    expect((await getClinicalRecord(c.ctx.DOCTOR, c.patient.id)).injections[0].zone).toBe("labio superior");
    expect((await lotRecall(c.ctx.DOCTOR, c.lot.id)).injections[0].zone).toBe("labio superior");
    expect((await exportClinical(c.ctx.DOCTOR, c.patient.id)).injections[0].zone).toBe("labio superior");

    // La nota de la cita la ve quien tiene acceso a la agenda y sale en la exportación nLPD (art. 25).
    expect((await listPatientAppointments(c.ctx.RECEPTION, c.patient.id))[0].notes).toBe("Embarazada: consultar antes");
    const exp = await exportPatientData(c.ctx.DOCTOR, c.patient.id);
    expect(exp.appointments[0].notes).toBe("Embarazada: consultar antes");
  });

  it("los motivos en texto libre se guardan cifrados en su tabla y nunca en el registro de accesos", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c);
    const reason = "vial roto al tratar a la Sra. Meier";
    await adjustLot(c.ctx.NURSE, c.lot.id, -1, reason);
    const mv = await db.stockMovement.findFirstOrThrow({ where: { lotId: c.lot.id, type: "ADJUSTMENT" } });
    expect(mv.reason).toMatch(/^v1:/);
    expect((await lotRecall(c.ctx.DOCTOR, c.lot.id)).movements.find((m) => m.type === "ADJUSTMENT")!.reason).toBe(reason);

    const inj = await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 4, warningsReviewed: true });
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await cancelInvoice(c.ctx.RECEPTION, inv.id, "Error: paciente con alergia a la toxina");
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).cancelReason).toMatch(/^v1:/);
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).cancelReason).toBe("Error: paciente con alergia a la toxina");

    const logs = JSON.stringify((await db.auditLog.findMany({ where: { clinicId: c.clinic.id } })).map((l) => l.detail));
    expect(logs).not.toContain("Meier");
    expect(logs).not.toContain("alergia");
    expect(logs).not.toContain(c.product.name); // qué producto recibió qué paciente no va en el registro
    const injLog = await db.auditLog.findFirstOrThrow({ where: { action: "injection.create", entityId: inj.id } });
    expect(Object.keys(injLog.detail as object).sort()).toEqual(["anamnesisVersion", "consentId", "lotId", "patientId", "supervisingDoctorId", "warningsReviewed"]); // solo ids y marcas, sin producto ni zona
  });
});
