// Los datos de salud se guardan cifrados en la base de datos (revisión legal y de seguridad).
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createAppointment } from "@/modules/scheduling";
import { exportClinical, getClinicalRecord, recordInjection } from "@/modules/clinical";
import { lotRecall } from "@/modules/inventory";
import { makeClinic } from "./helpers";

describe("cifrado de datos de salud", () => {
  it("la zona de inyección y las notas de la cita no se guardan en claro", async () => {
    const c = await makeClinic();
    const startsAt = new Date(Date.now() + 3 * 86400_000);
    startsAt.setHours(9, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.botox.id, startsAt,
      notes: "Embarazada: consultar antes",
    });
    const rawAppt = await db.appointment.findUniqueOrThrow({ where: { id: appt.id } });
    expect(rawAppt.notes).toMatch(/^v1:/);

    const inj = await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "labio superior", quantity: 4 });
    const rawInj = await db.injectionRecord.findUniqueOrThrow({ where: { id: inj.id } });
    expect(rawInj.zone).toMatch(/^v1:/);

    // Quien tiene permiso lo sigue viendo en claro.
    expect((await getClinicalRecord(c.ctx.DOCTOR, c.patient.id)).injections[0].zone).toBe("labio superior");
    expect((await lotRecall(c.ctx.DOCTOR, c.lot.id)).injections[0].zone).toBe("labio superior");
    expect((await exportClinical(c.ctx.DOCTOR, c.patient.id)).injections[0].zone).toBe("labio superior");
  });
});
