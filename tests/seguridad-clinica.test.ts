import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { collectConsent, recordInjection, revokeConsent } from "@/modules/clinical";
import { addAnamnesis } from "@/modules/patients";
import { makeClinic, SIGNATURE } from "./helpers";

const inject = (c: Awaited<ReturnType<typeof makeClinic>>, extra: { warningsReviewed?: boolean } = {}) =>
  recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 4, ...extra });

describe("seguridad clínica antes de inyectar (pruebas de usuaria F1-F4)", () => {
  it("F1: sin consentimiento firmado y vigente que cubra el producto, no se inyecta", async () => {
    const c = await makeClinic();
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);

    // Un consentimiento firmado de OTRO producto no sirve.
    const other = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: ["otro-producto"], title: "Relleno", body: "Riesgos" } });
    await collectConsent(c.ctx.NURSE, { patientId: c.patient.id, templateId: other.id, signedByName: "Laura Meier", signatureData: SIGNATURE });
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);

    const tox = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos" } });
    const signed = await collectConsent(c.ctx.NURSE, { patientId: c.patient.id, templateId: tox.id, signedByName: "Laura Meier", signatureData: SIGNATURE });
    const inj = await inject(c);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "injection.create", entityId: inj.id } });
    expect(log.detail).toMatchObject({ consentId: signed.id });

    // Revocado: deja de valer.
    await revokeConsent(c.ctx.NURSE, signed.id);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
    expect(await db.injectionRecord.count({ where: { patientId: c.patient.id } })).toBe(1);
  });

  it("F2: ningún consentimiento se guarda sin firma, tampoco escribiendo directamente en la base de datos", async () => {
    const c = await makeClinic();
    const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos" } });
    await expect(collectConsent(c.ctx.NURSE, { patientId: c.patient.id, templateId: t.id, signedByName: "Laura Meier" })).rejects.toThrow(/firma/);
    await expect(db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "X", witnessUserId: c.users.NURSE.id } })).rejects.toThrow();
  });

  it("F4: con alergias o anticoagulantes hay que marcar que se han revisado", async () => {
    const c = await makeClinic();
    const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos" } });
    await collectConsent(c.ctx.NURSE, { patientId: c.patient.id, templateId: t.id, signedByName: "Laura Meier", signatureData: SIGNATURE });
    // Sin avisos no hace falta marcar nada.
    await inject(c);
    // Alergia en la ficha.
    await db.patient.update({ where: { id: c.patient.id }, data: { alerts: encrypt("Alergia a la lidocaína") } });
    await expect(inject(c)).rejects.toThrow(/Revisa las alergias/);
    await inject(c, { warningsReviewed: true });
    // Anticoagulantes en la anamnesis (aunque la ficha no tenga alerta).
    await db.patient.update({ where: { id: c.patient.id }, data: { alerts: null } });
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "no", anticoagulantes: "Xarelto 20 mg" });
    await expect(inject(c)).rejects.toThrow(/Revisa las alergias/);
    const inj = await inject(c, { warningsReviewed: true });
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "injection.create", entityId: inj.id } });
    expect(log.detail).toMatchObject({ warningsReviewed: true });
  });
});
