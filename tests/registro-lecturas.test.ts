// Registro de accesos también para LECTURAS (OPDo art. 4): quién consultó listados, agenda y facturas.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { listAppointments, listPatientAppointments } from "@/modules/scheduling";
import { listAnamneses, listPatients } from "@/modules/patients";
import { listInvoices, listPatientInvoices } from "@/modules/billing";
import { listPhotos } from "@/modules/clinical";
import { makeClinic } from "./helpers";

describe("registro de lecturas", () => {
  it("cada consulta de datos de pacientes deja rastro, sin guardar lo que se buscó", async () => {
    const c = await makeClinic();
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
  });
});
