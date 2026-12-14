// Pendientes fiscales de la PR 24 (revisiones/revision-pr24-iva-esteticista.md), antes del piloto:
// R1 el profesional es de la misma clínica; R2 un producto nunca va sin IVA; R3 enfermería al 0 % solo
// con la marca «Asistencia sanitaria curativa (no estética)», guardada en la línea y en el registro.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { addLine, createInvoice, issueInvoice, setInvoiceService } from "@/modules/billing";
import { completeAppointment, createAppointment } from "@/modules/scheduling";
import { swissDay } from "@/lib/vat";
import { makeClinic } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;
const today = () => swissDay(new Date()).toISOString().slice(0, 10);

async function draftWith(c: C, providerId: string | null) {
  const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
  if (providerId) await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: today(), providerId });
  return inv;
}
const line = (over: Partial<Parameters<typeof addLine>[2]> = {}) => ({ description: "Cura de herida", quantity: 1, unitPriceRappen: 8000, vatRateBp: 0, ...over });

/** Emite saltándose la aplicación: solo debe pararlo la base. */
const issueRaw = (id: string) => db.invoice.update({
  where: { id },
  data: {
    status: "ISSUED", number: `X-${Date.now()}-${Math.random()}`, issuedAt: new Date(), dueAt: new Date(Date.now() + 30 * 86400_000),
    paymentReference: "RF18539007547034", creditorSnapshot: { name: "x" }, serviceDate: swissDay(new Date()),
  },
});

describe("R1: el 0 % lo justifica un profesional de ESTA clínica", () => {
  it("la base rechaza emitir con el médico de otra clínica como profesional", async () => {
    const c = await makeClinic();
    const other = await makeClinic();
    const inv = await draftWith(c, null);
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Consulta" }));
    await db.invoice.update({ where: { id: inv.id }, data: { providerId: other.users.DOCTOR.id } });
    await expect(issueRaw(inv.id)).rejects.toThrow(/de esta clínica/);
    // Y la aplicación tampoco lo emite.
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/Sin IVA solo si/);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("DRAFT");
  });
});

describe("R2: un producto nunca va sin IVA", () => {
  it("ni con el médico: no se deja añadir y, si se cuela en la base, no se emite", async () => {
    const c = await makeClinic();
    const inv = await draftWith(c, c.users.DOCTOR.id);
    await expect(addLine(c.ctx.RECEPTION, inv.id, line({ description: "Crema solar (venta)", kind: "PRODUCT" }))).rejects.toThrow(/producto nunca va sin IVA/);
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Consulta" }));
    await db.invoiceLine.create({ data: { invoiceId: inv.id, description: "Crema solar", quantity: 1, unitPriceRappen: 3900, vatRateBp: 0, kind: "PRODUCT", lineTotalRappen: 3900 } });
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/producto nunca va sin IVA/);
    await expect(issueRaw(inv.id)).rejects.toThrow(/producto nunca va sin IVA/);
  });

  it("al 8,1 % o al 2,6 % sí, con o sin profesional", async () => {
    const c = await makeClinic();
    const inv = await draftWith(c, null);
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Crema solar", kind: "PRODUCT", vatRateBp: 810, unitPriceRappen: 3900 }));
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Paracetamol", kind: "PRODUCT", vatRateBp: 260, unitPriceRappen: 900 }));
    expect((await issueInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("ISSUED");
  });

  it("centro no inscrito en el IVA: el producto va sin IVA (no hay otra opción) y se emite", async () => {
    const c = await makeClinic();
    await db.clinic.update({ where: { id: c.clinic.id }, data: { vatRegistered: false, vatNumber: null } });
    const inv = await draftWith(c, null);
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Crema solar", kind: "PRODUCT", vatRateBp: 810, unitPriceRappen: 3900 }));
    expect((await issueInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("ISSUED");
  });
});

describe("R3: enfermería al 0 % solo con la marca «curativa»", () => {
  it("sin la marca no se deja añadir; con ella sí, y queda en la línea y en el registro", async () => {
    const c = await makeClinic();
    const inv = await draftWith(c, c.users.NURSE.id);
    await expect(addLine(c.ctx.RECEPTION, inv.id, line({ description: "Mesoterapia" }))).rejects.toThrow(/curativa \(no estética\)/);
    await addLine(c.ctx.RECEPTION, inv.id, line({ curative: true }));
    const l = await db.invoiceLine.findFirstOrThrow({ where: { invoiceId: inv.id } });
    expect(l.curative).toBe(true);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "invoice.line.add", entityId: inv.id } });
    expect(log.userId).toBe(c.users.RECEPTION.id);
    expect(log.detail).toMatchObject({ vatRateBp: 0, kind: "SERVICE", curative: true });
    expect((await issueInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("ISSUED");
  });

  it("línea sin marca añadida antes de elegir a enfermería: no se emite, ni por la aplicación ni por la base", async () => {
    const c = await makeClinic();
    const inv = await draftWith(c, null);
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Mesoterapia" }));
    await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: today(), providerId: c.users.NURSE.id });
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/curativa \(no estética\)/);
    await expect(issueRaw(inv.id)).rejects.toThrow(/curativa/);
  });

  it("el médico no necesita la marca; la marca solo vale en un tratamiento sin IVA", async () => {
    const c = await makeClinic();
    const inv = await draftWith(c, c.users.DOCTOR.id);
    await addLine(c.ctx.RECEPTION, inv.id, line({ description: "Bótox" }));
    await expect(addLine(c.ctx.RECEPTION, inv.id, line({ vatRateBp: 810, curative: true }))).rejects.toThrow(/solo se marca en un tratamiento sin IVA/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, line({ kind: "PRODUCT", vatRateBp: 810, curative: true }))).rejects.toThrow(/solo se marca/);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 1, vatRateBp: 810, curative: true, lineTotalRappen: 1 } }))
      .rejects.toThrow(/InvoiceLine_curative_only_zero_vat_service/);
    expect((await issueInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("ISSUED");
  });

  it("servicio clasificado como CURATIVO: con enfermería sale al 0 % y marcado; con la esteticista, 8,1 %", async () => {
    const c = await makeClinic();
    const service = await db.service.create({ data: { clinicId: c.clinic.id, name: "Cura", durationMin: 30, priceRappen: 8000, vatRateBp: 0, vatRule: "CURATIVE" } });
    const lines = [];
    for (const [i, who] of [c.users.NURSE.id, c.users.THERAPIST.id].entries()) {
      const startsAt = new Date(Date.now() + 86400_000); startsAt.setUTCHours(9 + i, 0, 0, 0);
      const appt = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: who, serviceId: service.id, startsAt });
      await completeAppointment(c.ctx.RECEPTION, appt.id);
      const d = await db.invoice.findFirstOrThrow({ where: { appointmentId: appt.id }, include: { lines: true } });
      lines.push(d.lines[0]);
      expect((await issueInvoice(c.ctx.RECEPTION, d.id)).status).toBe("ISSUED");
    }
    expect(lines[0]).toMatchObject({ vatRateBp: 0, curative: true });
    expect(lines[1]).toMatchObject({ vatRateBp: 810, curative: false });
  });

  it("revisión PR 26: un «sin IVA fijo» NO cuenta como curativo; con enfermería no se emite sin la marca", async () => {
    const c = await makeClinic();
    const service = await db.service.create({ data: { clinicId: c.clinic.id, name: "Peeling (mal configurado)", durationMin: 30, priceRappen: 15000, vatRateBp: 0, vatRule: "FIXED" } });
    const startsAt = new Date(Date.now() + 86400_000); startsAt.setUTCHours(9, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.NURSE.id, serviceId: service.id, startsAt });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const d = await db.invoice.findFirstOrThrow({ where: { appointmentId: appt.id }, include: { lines: true } });
    expect(d.lines[0]).toMatchObject({ vatRateBp: 0, curative: false });
    await expect(issueInvoice(c.ctx.RECEPTION, d.id)).rejects.toThrow(/curativa \(no estética\)/);
  });

  it("cita estética de enfermería: 8,1 % por defecto y sin marca", async () => {
    const c = await makeClinic();
    const service = await db.service.create({ data: { clinicId: c.clinic.id, name: "Peeling", durationMin: 30, priceRappen: 15000, vatRateBp: 810, vatRule: "AESTHETIC" } });
    const startsAt = new Date(Date.now() + 86400_000); startsAt.setUTCHours(10, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.NURSE.id, serviceId: service.id, startsAt });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const d = await db.invoice.findFirstOrThrow({ where: { appointmentId: appt.id }, include: { lines: true } });
    expect(d.lines[0]).toMatchObject({ vatRateBp: 810, curative: false });
  });
});
