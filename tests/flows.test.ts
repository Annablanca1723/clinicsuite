import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createPatient, getPatient, updatePatient, addAnamnesis, listAnamneses } from "@/modules/patients";
import { completeAppointment, createAppointment } from "@/modules/scheduling";
import { createNote, getClinicalRecord, recordInjection, signNote, updateNote } from "@/modules/clinical";
import { adjustLot, lotRecall, receiveLot } from "@/modules/inventory";
import { addLine, cancelInvoice, createInvoice, invoiceForAppointment, issueInvoice, registerPayment } from "@/modules/billing";
import { makeClinic, SIGNATURE, signTreatmentConsent, collect } from "./helpers";

const at = (h: number, m = 0) => {
  const d = new Date(Date.now() + 86400_000);
  d.setHours(h, m, 0, 0);
  return d;
};

describe("pacientes", () => {
  it("guarda cifrados AVS y alertas; recepción no ve las alertas", async () => {
    const c = await makeClinic();
    const p = await createPatient(c.ctx.RECEPTION, {
      firstName: "Ana", lastName: "Keller", basicInsurance: true, ahvNumber: "756.1234.5678.97", alerts: "Anticoagulantes",
    });
    const raw = await db.patient.findUniqueOrThrow({ where: { id: p.id } });
    expect(raw.ahvNumber).not.toContain("756");
    expect(raw.alerts).toMatch(/^v1:/);

    const asDoctor = await getPatient(c.ctx.DOCTOR, p.id);
    expect(asDoctor.alerts).toBe("Anticoagulantes");
    const asReception = await getPatient(c.ctx.RECEPTION, p.id);
    expect(asReception.alerts).toBeNull();
    expect(asReception.hasAlerts).toBe(true);

    // Recepción guarda la ficha sin campo de alertas: no se pierden.
    await updatePatient(c.ctx.RECEPTION, p.id, { firstName: "Ana", lastName: "Keller", phone: "+41 79 000 00 00" });
    expect((await getPatient(c.ctx.DOCTOR, p.id)).alerts).toBe("Anticoagulantes");
  });

  it("una clínica no ve pacientes de otra", async () => {
    const a = await makeClinic();
    const b = await makeClinic();
    await expect(getPatient(b.ctx.OWNER, a.patient.id)).rejects.toThrow(/no encontrado/);
  });

  it("la anamnesis se versiona", async () => {
    const c = await makeClinic();
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { embarazo: false }, 0);
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { embarazo: true }, 1);
    const list = await listAnamneses(c.ctx.DOCTOR, c.patient.id);
    expect(list.map((a) => a.version)).toEqual([2, 1]);
    expect(list[0].data).toEqual({ embarazo: true });
    await expect(listAnamneses(c.ctx.RECEPTION, c.patient.id)).rejects.toThrow(/Sin permiso/);
  });
});

describe("agenda", () => {
  it("impide solapes y exige médico para tratamientos médicos", async () => {
    const c = await makeClinic();
    await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.botox.id, roomId: c.room.id, startsAt: at(10),
    });
    await expect(
      createAppointment(c.ctx.RECEPTION, {
        patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.botox.id, startsAt: at(10, 15),
      }),
    ).rejects.toThrow(/ya tiene una cita/);
    // La misma persona no puede estar en dos citas a la vez; otra persona en la misma sala tampoco.
    await expect(
      createAppointment(c.ctx.RECEPTION, {
        patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.facial.id, startsAt: at(10, 15),
      }),
    ).rejects.toThrow(/Esta persona ya tiene otra cita/);
    const other = await createPatient(c.ctx.RECEPTION, { firstName: "Nora", lastName: "Graf" });
    await expect(
      createAppointment(c.ctx.RECEPTION, {
        patientId: other.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.facial.id, roomId: c.room.id, startsAt: at(10, 15),
      }),
    ).rejects.toThrow(/sala está ocupada/);
    await expect(
      createAppointment(c.ctx.RECEPTION, {
        patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.botox.id, startsAt: at(14),
      }),
    ).rejects.toThrow(/requiere un médico/);
  });
});

describe("cita completa: inyectable con lote, nota, consentimiento y factura", () => {
  it("descuenta el lote, permite la retirada y factura", async () => {
    const c = await makeClinic();
    const tpl = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina botulínica", body: "Riesgos..." } });
    await collect(c.ctx.NURSE, { patientId: c.patient.id, templateId: tpl.id, signedByName: "Laura Meier", signatureData: SIGNATURE });

    const appt = await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.botox.id, startsAt: at(9),
    });
    await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, appointmentId: appt.id, lotId: c.lot.id, zone: "glabela", quantity: 20, warningsReviewed: true });
    await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, appointmentId: appt.id, lotId: c.lot.id, zone: "frente", quantity: 10, warningsReviewed: true });

    const lot = await db.lot.findUniqueOrThrow({ where: { id: c.lot.id } });
    expect(lot.quantity.toNumber()).toBe(70);
    await expect(
      recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "patas de gallo", quantity: 80, warningsReviewed: true }),
    ).rejects.toThrow(/No queda suficiente/);
    await expect(
      recordInjection(c.ctx.RECEPTION, { patientId: c.patient.id, lotId: c.lot.id, zone: "x", quantity: 1, warningsReviewed: true }),
    ).rejects.toThrow(/Sin permiso/);

    const recall = await lotRecall(c.ctx.DOCTOR, c.lot.id);
    expect(recall.injections).toHaveLength(2);
    expect(recall.injections[0].patient.lastName).toBe("Meier");

    const note = await createNote(c.ctx.DOCTOR, c.patient.id, "Sin incidencias.", appt.id);
    await signNote(c.ctx.DOCTOR, note.id);
    await expect(updateNote(c.ctx.DOCTOR, note.id, "cambio")).rejects.toThrow(/firmada/);
    // Ni siquiera saltándose la aplicación: el trigger de la base de datos lo impide.
    await expect(db.clinicalNote.update({ where: { id: note.id }, data: { body: "x" } })).rejects.toThrow();

    const record = await getClinicalRecord(c.ctx.DOCTOR, c.patient.id);
    expect(record.notes[0].body).toBe("Sin incidencias.");
    expect(record.consents[0].textSha256).toHaveLength(64);

    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const invoice = (await invoiceForAppointment(c.ctx.RECEPTION, appt.id))!;
    // Estético hecho por el médico en persona: sin IVA (art. 34 al. 3 a OIVA).
    expect(invoice.totalRappen).toBe(45000);
    await addLine(c.ctx.RECEPTION, invoice.id, { description: "Crema post-tratamiento", quantity: 1, unitPriceRappen: 3500, vatRateBp: 810 });
    const issued = await issueInvoice(c.ctx.RECEPTION, invoice.id);
    expect(issued.number).toMatch(/^\d{4}-00001$/);
    const updated = await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(updated.totalRappen).toBe(48785); // 450.00 sin IVA + 35.00 + 2.84 IVA (8,1 %) = 487.84 -> 487.85
    await registerPayment(c.ctx.RECEPTION, invoice.id, "TWINT", 48785);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("PAID");
    await expect(cancelInvoice(c.ctx.RECEPTION, invoice.id, "error")).rejects.toThrow(/cobros/);
  });

  it("no deja inyectar de un lote caducado y registra entradas y ajustes", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c);
    const old = await db.lot.create({
      data: { productId: c.product.id, lotNumber: "OLD", expiresAt: new Date(Date.now() - 86400_000), quantity: 50 },
    });
    await expect(
      recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: old.id, zone: "glabela", quantity: 5, warningsReviewed: true }),
    ).rejects.toThrow(/caducado/);

    const lot = await receiveLot(c.ctx.NURSE, { productId: c.product.id, lotNumber: c.lot.lotNumber, expiresAt: c.lot.expiresAt, quantity: 100 });
    expect(lot.quantity.toNumber()).toBe(200);
    await adjustLot(c.ctx.NURSE, c.lot.id, -2, "Vial roto");
    await expect(adjustLot(c.ctx.NURSE, c.lot.id, -1000, "x")).rejects.toThrow(/negativo/);
    await expect(receiveLot(c.ctx.RECEPTION, { productId: c.product.id, lotNumber: "N", expiresAt: new Date(), quantity: 1 })).rejects.toThrow(/Sin permiso/);
  });
});

describe("facturas TARDOC", () => {
  it("no emite si faltan datos para la caja y no gasta número", async () => {
    const c = await makeClinic();
    const appt = await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(11),
    });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const inv = (await invoiceForAppointment(c.ctx.RECEPTION, appt.id))!;
    expect(inv.billingType).toBe("TARDOC");
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/seguro básico/);
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/AVS/);

    await updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "Laura", lastName: "Meier", basicInsurance: true, insurer: "CSS", ahvNumber: "756.1234.5678.97" });
    const issued = await issueInvoice(c.ctx.RECEPTION, inv.id);
    expect(issued.number).toMatch(/-00001$/);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).externalRef).toMatch(/^MANUAL-/);
  });

  it("numeración correlativa por clínica", async () => {
    const c = await makeClinic();
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
      await addLine(c.ctx.RECEPTION, inv.id, { description: "Producto", quantity: 1, unitPriceRappen: 1000, vatRateBp: 810 });
      ids.push((await issueInvoice(c.ctx.RECEPTION, inv.id)).number);
    }
    expect(ids.map((n) => n!.slice(-5))).toEqual(["00001", "00002", "00003"]);
  });
});

describe("auditoría", () => {
  it("registra los accesos y no se puede modificar ni borrar", async () => {
    const c = await makeClinic();
    await getPatient(c.ctx.RECEPTION, c.patient.id);
    const log = await db.auditLog.findFirstOrThrow({ where: { clinicId: c.clinic.id, action: "patient.view" } });
    expect(log.userId).toBe(c.users.RECEPTION.id);
    await expect(db.auditLog.update({ where: { id: log.id }, data: { action: "x" } })).rejects.toThrow();
    await expect(db.auditLog.delete({ where: { id: log.id } })).rejects.toThrow();
  });
});

describe("eventos entre módulos", () => {
  it("si un módulo que escucha falla, no se guarda nada (todo o nada)", async () => {
    const { subscribe } = await import("@/lib/events");
    const c = await makeClinic();
    const appt = await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.facial.id, startsAt: at(16),
    });
    subscribe("appointment.completed", "prueba-fallo", async (_tx, _ctx, e) => {
      if (e.appointmentId === appt.id) throw new Error("fallo simulado");
    });
    await expect(completeAppointment(c.ctx.RECEPTION, appt.id)).rejects.toThrow(/fallo simulado/);
    expect((await db.appointment.findUniqueOrThrow({ where: { id: appt.id } })).status).toBe("BOOKED");
    expect(await invoiceForAppointment(c.ctx.RECEPTION, appt.id)).toBeNull();
  });

  it("cerrar dos veces la misma cita no duplica la factura", async () => {
    const c = await makeClinic();
    const appt = await createAppointment(c.ctx.RECEPTION, {
      patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.facial.id, startsAt: at(17),
    });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    expect(await db.invoice.count({ where: { appointmentId: appt.id } })).toBe(1);
  });

  it("no se puede inyectar de un lote de otra clínica", async () => {
    const a = await makeClinic();
    const b = await makeClinic();
    await expect(
      recordInjection(b.ctx.DOCTOR, { patientId: b.patient.id, lotId: a.lot.id, zone: "glabela", quantity: 1, warningsReviewed: true }),
    ).rejects.toThrow(/Lote no encontrado/);
    expect(await db.injectionRecord.count({ where: { patientId: b.patient.id } })).toBe(0);
  });
});
