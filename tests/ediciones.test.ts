import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { can } from "@/lib/rbac";
import { createUser } from "@/lib/users";
import { addAnamnesis, createPatient, updatePatient } from "@/modules/patients";
import { completeAppointment, createAppointment } from "@/modules/scheduling";
import { collectConsent, createNote, recordInjection } from "@/modules/clinical";
import { createInvoice } from "@/modules/billing";
import { createProduct } from "@/modules/inventory";
import { exportPatientData } from "@/modules/privacy";
import { bootstrapOwner } from "@/lib/bootstrap";
import { makeBeautyClinic, makeClinic } from "./helpers";

describe("ediciones: la estética (BEAUTY) no tiene nada médico", () => {
  it("permisos: los módulos médicos no existen en la edición estética", () => {
    for (const p of ["clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect"] as const) {
      expect(can({ role: "OWNER", edition: "BEAUTY" }, p)).toBe(false);
      expect(can({ role: "OWNER", edition: "MEDICAL", physician: true }, p)).toBe(true);
    }
    expect(can({ role: "OWNER", edition: "BEAUTY" }, "billing.edit")).toBe(true);
    expect(can({ role: "THERAPIST", edition: "BEAUTY" }, "agenda.edit")).toBe(true);
    // Un rol médico en una clínica estética no puede nada, aunque llegara a existir.
    expect(can({ role: "DOCTOR", edition: "BEAUTY" }, "agenda.view")).toBe(false);
  });

  it("la aplicación rechaza todo lo médico", async () => {
    const b = await makeBeautyClinic();
    const id = b.patient.id;
    await expect(createNote(b.ctx.OWNER, id, "nota")).rejects.toThrow(/Sin permiso/);
    await expect(addAnamnesis(b.ctx.OWNER, id, { alergias: "polen" }, 0)).rejects.toThrow(/Sin permiso/);
    await expect(collectConsent(b.ctx.OWNER, { patientId: id, templateId: "x", signedByName: "X", shownSha256: "" })).rejects.toThrow(/Sin permiso/);
    await expect(recordInjection(b.ctx.OWNER, { patientId: id, lotId: "x", zone: "z", quantity: 1 })).rejects.toThrow(/Sin permiso/);
    await expect(createPatient(b.ctx.RECEPTION, { firstName: "A", lastName: "B", ahvNumber: "756.1234.5678.97" })).rejects.toThrow(/datos de salud/);
    await expect(updatePatient(b.ctx.OWNER, id, { firstName: "Sara", lastName: "Keller", alerts: "embarazo" })).rejects.toThrow(/datos de salud/);
    await expect(createInvoice(b.ctx.RECEPTION, id, "TARDOC")).rejects.toThrow(/TARDOC/);
    await expect(createProduct(b.ctx.OWNER, { name: "Toxina", unit: "UNIT", isInjectable: true })).rejects.toThrow(/inyectables/);
    await expect(createUser(b.ctx.OWNER, { name: "Dr. X", email: `dr-${Date.now()}@test.ch`, role: "DOCTOR", initialPassword: "Una-contraseña-larga-2026" })).rejects.toThrow(/rol/);
  });

  it("la base de datos lo impide aunque la aplicación fallara", async () => {
    const b = await makeBeautyClinic();
    const pid = b.patient.id;
    const uid = b.ctx.OWNER.userId;
    const attempts: Array<() => Promise<unknown>> = [
      () => db.clinicalNote.create({ data: { patientId: pid, authorId: uid, body: "x" } }),
      () => db.anamnesis.create({ data: { patientId: pid, version: 1, data: "x", createdById: uid } }),
      () => db.consentTemplate.create({ data: { clinicId: b.clinic.id, title: "x", body: "x" } }),
      () => db.clinicalHold.create({ data: { patientId: pid, reason: "CLAIM", createdById: uid } }),
      () => db.patient.update({ where: { id: pid }, data: { ahvNumber: "v1:x" } }),
      () => db.patient.update({ where: { id: pid }, data: { alerts: "v1:x" } }),
      () => db.patient.update({ where: { id: pid }, data: { insurer: "CSS" } }),
      () => db.service.create({ data: { clinicId: b.clinic.id, name: "Consulta", durationMin: 20, priceRappen: 1, vatRateBp: 0, billingType: "TARDOC" } }),
      () => db.invoice.create({ data: { clinicId: b.clinic.id, patientId: pid, billingType: "TARDOC" } }),
      () => db.product.create({ data: { clinicId: b.clinic.id, name: "Relleno", unit: "ML", isInjectable: true } }),
      () => db.user.create({ data: { clinicId: b.clinic.id, role: "NURSE", name: "N", email: `n-${Date.now()}@test.ch`, passwordHash: "x" } }),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow(/edición estética/);
  });

  it("una clínica médica no puede pasar a estética; una estética sí puede ampliarse a médica", async () => {
    const m = await makeClinic();
    // Tampoco por la vía de mover a una paciente con historia a otra clínica (revisión C2).
    const other = await makeBeautyClinic();
    await expect(db.patient.update({ where: { id: m.patient.id }, data: { clinicId: other.clinic.id } })).rejects.toThrow(/no puede cambiar de clínica/);
    await expect(db.clinic.update({ where: { id: m.clinic.id }, data: { edition: "BEAUTY" } })).rejects.toThrow(/no puede pasar/);
    const b = await makeBeautyClinic();
    await db.clinic.update({ where: { id: b.clinic.id }, data: { edition: "MEDICAL", retentionYears: 20 } });
    expect((await db.clinic.findUniqueOrThrow({ where: { id: b.clinic.id } })).edition).toBe("MEDICAL");
  });

  it("conservación: estética mínimo 10 años, médica mínimo 20", async () => {
    const b = await makeBeautyClinic();
    await db.clinic.update({ where: { id: b.clinic.id }, data: { retentionYears: 10 } });
    await expect(db.clinic.update({ where: { id: b.clinic.id }, data: { retentionYears: 9 } })).rejects.toThrow();
    const m = await makeClinic();
    await expect(db.clinic.update({ where: { id: m.clinic.id }, data: { retentionYears: 10 } })).rejects.toThrow();
  });

  it("agenda, caja y exportación funcionan sin datos médicos", async () => {
    const b = await makeBeautyClinic();
    const a = await createAppointment(b.ctx.RECEPTION, {
      patientId: b.patient.id, practitionerId: b.ctx.THERAPIST.userId, serviceId: b.services.facial.id, roomId: b.room.id,
      startsAt: new Date(new Date(Date.now() + 86400_000).setUTCHours(9, 0, 0, 0)), notes: "prefiere té",
    });
    await completeAppointment(b.ctx.THERAPIST, a.id);
    const inv = await createInvoice(b.ctx.RECEPTION, b.patient.id);
    expect(inv.billingType).toBe("PRIVATE");

    await expect(exportPatientData(b.ctx.THERAPIST, b.patient.id)).rejects.toThrow(/Solo dirección/);
    const exp = await exportPatientData(b.ctx.OWNER, b.patient.id);
    expect(exp.patient.lastName).toBe("Keller");
    expect(exp.appointments).toHaveLength(1);
    expect(exp.appointments[0].notes).toBe("prefiere té");
    expect(exp).not.toHaveProperty("anamneses");
    expect(exp).not.toHaveProperty("photoFiles");
    expect(exp).not.toHaveProperty("notes");
  });

  it("en producción no se da de alta un instituto hasta que exista el borrado de datos de clientas (candado M1)", async () => {
    const env = process.env as Record<string, string | undefined>;
    const prev = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      await expect(bootstrapOwner({ clinicName: "Instituto X", canton: "ZH", name: "Ana Pérez", email: `ana-${Date.now()}@test.ch`, operator: "Operador", edition: "estetica" })).rejects.toThrow(/borrado de datos de clientas/);
    } finally {
      env.NODE_ENV = prev;
    }
  });
});
