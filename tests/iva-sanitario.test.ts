// IVA 0 % solo en asistencia sanitaria (ronda de 117 pruebas, 77): un HydraFacial hecho por una esteticista se
// emitía «sin IVA». Art. 21 al. 2 núm. 3 LIVA / art. 35 OIVA (asistencia sanitaria) y art. 34 al. 3 a OIVA.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { addLine, createInvoice, issueInvoice, setInvoiceService } from "@/modules/billing";
import { completeAppointment, createAppointment } from "@/modules/scheduling";
import { isHealthProfessional, swissDay } from "@/lib/vat";
import { makeClinic } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;
const today = () => swissDay(new Date()).toISOString().slice(0, 10);

async function draft(c: C, providerId: string | null, vatRateBp = 0, description = "HydraFacial") {
  const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
  if (providerId) await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: today(), providerId });
  await db.invoiceLine.create({ data: { invoiceId: inv.id, description, quantity: 1, unitPriceRappen: 22000, vatRateBp, lineTotalRappen: 22000 } });
  await db.invoice.update({ where: { id: inv.id }, data: { subtotalRappen: 22000, totalRappen: 22000 } });
  return inv;
}

describe("IVA 0 % solo si trata un profesional sanitario", () => {
  it("la regla: médico (también dirección con GLN) y enfermería sí; esteticista, recepción y dirección sin GLN no", () => {
    const k = "c1";
    expect(isHealthProfessional({ role: "DOCTOR", gln: "7601000000002", glnVerifiedAt: new Date(), clinicId: k }, k)).toBe(true);
    expect(isHealthProfessional({ role: "OWNER", gln: "7601000000002", glnVerifiedAt: new Date(), clinicId: k }, k)).toBe(true);
    expect(isHealthProfessional({ role: "NURSE", gln: null, clinicId: k }, k)).toBe(true);
    expect(isHealthProfessional({ role: "THERAPIST", gln: null, clinicId: k }, k)).toBe(false);
    expect(isHealthProfessional({ role: "RECEPTION", gln: null, clinicId: k }, k)).toBe(false);
    expect(isHealthProfessional({ role: "OWNER", gln: null, clinicId: k }, k)).toBe(false);
    expect(isHealthProfessional(null, k)).toBe(false);
    // R1: el médico de OTRA clínica no justifica el 0 % aquí.
    expect(isHealthProfessional({ role: "DOCTOR", gln: "7601000000002", glnVerifiedAt: new Date(), clinicId: "otra" }, k)).toBe(false);
  });

  it("el caso de la prueba 77: esteticista + línea sin IVA → NO se emite, con un mensaje que dice qué hacer", async () => {
    const c = await makeClinic();
    const inv = await draft(c, c.users.THERAPIST.id);
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/esteticista.*lleva IVA \(8,1 %\)/);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("DRAFT");
  });

  it("y ni siquiera se deja añadir la línea sin IVA si ya consta la esteticista", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: today(), providerId: c.users.THERAPIST.id });
    await expect(addLine(c.ctx.RECEPTION, inv.id, { description: "HydraFacial", quantity: 1, unitPriceRappen: 22000, vatRateBp: 0 })).rejects.toThrow(/lleva IVA/);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "HydraFacial", quantity: 1, unitPriceRappen: 22000, vatRateBp: 810 });
    const issued = await issueInvoice(c.ctx.RECEPTION, inv.id);
    expect(issued.vatRappen).toBeGreaterThan(0);
  });

  it("sin nadie indicado y una línea sin IVA: no se emite (hay que decir quién trató)", async () => {
    const c = await makeClinic();
    await expect(issueInvoice(c.ctx.RECEPTION, (await draft(c, null)).id)).rejects.toThrow(/indica quién hizo el tratamiento/);
  });

  it("médico o enfermería: sin IVA sí se emite", async () => {
    const c = await makeClinic();
    for (const who of [c.users.DOCTOR.id, c.users.NURSE.id]) {
      const d = await draft(c, who, 0, "Consulta");
      // Enfermería: la línea sin IVA tiene que estar marcada como curativa (revisión fiscal PR 24, R3).
      if (who === c.users.NURSE.id) await db.invoiceLine.updateMany({ where: { invoiceId: d.id }, data: { curative: true } });
      const inv = await issueInvoice(c.ctx.RECEPTION, d.id);
      expect(inv.status).toBe("ISSUED");
      expect(inv.vatRappen).toBe(0);
    }
  });

  it("centro NO inscrito en el IVA: todo va sin IVA y se emite, la haga quien la haga", async () => {
    const c = await makeClinic();
    await db.clinic.update({ where: { id: c.clinic.id }, data: { vatRegistered: false, vatNumber: null } });
    const inv = await issueInvoice(c.ctx.RECEPTION, (await draft(c, c.users.THERAPIST.id)).id);
    expect(inv.status).toBe("ISSUED");
  });

  it("tratamiento estético con cita de la esteticista: el IVA sale solo (8,1 %) y se emite", async () => {
    const c = await makeClinic();
    const service = await db.service.create({ data: { clinicId: c.clinic.id, name: "Depilación láser", durationMin: 30, priceRappen: 29000, vatRateBp: 810, vatRule: "AESTHETIC" } });
    const startsAt = new Date(); startsAt.setDate(startsAt.getDate() - 1); startsAt.setHours(10, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: service.id, startsAt, backdated: true });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const d = await db.invoice.findFirstOrThrow({ where: { appointmentId: appt.id }, include: { lines: true } });
    expect(d.lines[0].vatRateBp).toBe(810);
    expect((await issueInvoice(c.ctx.RECEPTION, d.id)).status).toBe("ISSUED");
  });

  it("la base lo impide también si alguien se salta la aplicación", async () => {
    const c = await makeClinic();
    const inv = await draft(c, c.users.THERAPIST.id);
    await expect(db.invoice.update({
      where: { id: inv.id },
      data: {
        status: "ISSUED", number: `X-${Date.now()}`, issuedAt: new Date(), dueAt: new Date(Date.now() + 30 * 86400_000),
        paymentReference: "RF18539007547034", creditorSnapshot: { name: "x" }, serviceDate: swissDay(new Date()),
      },
    })).rejects.toThrow(/profesional sanitario/);
  });
});
