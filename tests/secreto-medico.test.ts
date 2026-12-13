import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { can, isPhysician } from "@/lib/rbac";
import type { Ctx } from "@/lib/context";
import { activeLegalHold, getClinicalRecord, placeLegalHold, recordInjection, releaseLegalHold } from "@/modules/clinical";
import { getPatient, listAnamneses } from "@/modules/patients";
import { exportPatientData } from "@/modules/privacy";
import { lotRecall } from "@/modules/inventory";
import { listActiveDoctors } from "@/lib/users";
import { makeClinic, signTreatmentConsent, collect, SIGNATURE } from "./helpers";
import { encrypt } from "@/lib/crypto";

const HEALTH = ["clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect", "privacy.export"] as const;

describe("secreto médico: dirección sin título sanitario no ve datos de salud (revisión PR 4)", () => {
  it("permisos: dirección sin GLN gestiona la clínica pero no tiene ningún permiso de salud", () => {
    const admin = { role: "OWNER" as const, edition: "MEDICAL" as const };
    for (const p of HEALTH) {
      expect(can(admin, p)).toBe(false);
      expect(can({ ...admin, physician: true }, p)).toBe(true);
    }
    for (const p of ["agenda.edit", "billing.edit", "stock.edit", "settings.edit", "audit.view", "patient.edit"] as const) expect(can(admin, p)).toBe(true);
    // En la estética no hay datos de salud: la exportación de datos de la clienta sigue siendo de dirección.
    expect(can({ role: "OWNER", edition: "BEAUTY" }, "privacy.export")).toBe(true);
    expect(isPhysician(admin)).toBe(false);
    expect(isPhysician({ role: "OWNER", physician: true })).toBe(true);
    expect(isPhysician({ role: "NURSE", physician: true })).toBe(false);
  });

  it("dirección sin GLN: no lee historia, anamnesis, alertas, retirada de lote ni exporta; tampoco inyecta", async () => {
    const c = await makeClinic();
    await db.patient.update({ where: { id: c.patient.id }, data: { alerts: encrypt("Alergia a la lidocaína") } });
    const admin = c.ctx.OWNER;
    await expect(getClinicalRecord(admin, c.patient.id)).rejects.toThrow(/Sin permiso/);
    await expect(listAnamneses(admin, c.patient.id)).rejects.toThrow(/Sin permiso/);
    await expect(lotRecall(admin, c.lot.id)).rejects.toThrow(/Sin permiso/);
    await expect(exportPatientData(admin, c.patient.id)).rejects.toThrow(/Solo un médico/);
    await expect(recordInjection(admin, { patientId: c.patient.id, lotId: c.lot.id, zone: "g", quantity: 1, warningsReviewed: true })).rejects.toThrow(/Sin permiso/);
    const p = await getPatient(admin, c.patient.id);
    expect(p.alerts).toBeNull(); // ve que hay alertas, no cuáles
    expect(p.hasAlerts).toBe(true);
  });

  it("médico-director (dirección con GLN): ve la historia, inyecta sin supervisor y puede informar o supervisar", async () => {
    const c = await makeClinic();
    await db.user.update({ where: { id: c.users.OWNER.id }, data: { gln: "7601000000019", glnVerifiedAt: new Date(), glnVerifiedBy: "pruebas" } });
    const md: Ctx = { ...c.ctx.OWNER, physician: true };
    await expect(getClinicalRecord(md, c.patient.id)).resolves.toBeTruthy();
    expect((await listActiveDoctors(md)).map((d) => d.id).sort()).toEqual([c.users.DOCTOR.id, c.users.OWNER.id].sort());
    const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos" } });
    const s = await collect(c.ctx.RECEPTION, { patientId: c.patient.id, templateId: t.id, signedByName: "Laura", signatureData: SIGNATURE, informedById: c.users.OWNER.id });
    expect(s.informedById).toBe(c.users.OWNER.id);
    const inj = await recordInjection(md, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 1, warningsReviewed: true });
    expect(inj.supervisingDoctorId).toBeNull();
    const byNurse = await recordInjection(c.ctx.NURSE, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 1, warningsReviewed: true, supervisingDoctorId: c.users.OWNER.id });
    expect(byNurse.supervisingDoctorId).toBe(c.users.OWNER.id);
  });

  it("en la base: dirección sin GLN no cuenta como médico (ni informa, ni supervisa, ni inyecta sin supervisor)", async () => {
    const c = await makeClinic();
    const s = await signTreatmentConsent(c);
    const base = { patientId: c.patient.id, lotId: c.lot.id, zone: "x", quantity: 1, consentId: s.id };
    await expect(db.injectionRecord.create({ data: { ...base, practitionerId: c.users.OWNER.id } })).rejects.toThrow(/médico responsable/);
    await expect(db.injectionRecord.create({ data: { ...base, practitionerId: c.users.NURSE.id, supervisingDoctorId: c.users.OWNER.id } })).rejects.toThrow(/médico responsable/);
    const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "T", body: "B" } });
    await expect(db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "X", signatureData: "v1:f", witnessUserId: c.users.RECEPTION.id, informedById: c.users.OWNER.id } })).rejects.toThrow(/médico que ha informado/);
    // Con GLN sí.
    // Con un GLN válido pero SIN comprobar en MedReg, tampoco (revisión PR 28, G1: un GLN se puede inventar).
    await db.user.update({ where: { id: c.users.OWNER.id }, data: { gln: "7601000000019" } });
    await expect(db.injectionRecord.create({ data: { ...base, practitionerId: c.users.OWNER.id } })).rejects.toThrow(/médico responsable/);
    // Comprobado: sí.
    await db.user.update({ where: { id: c.users.OWNER.id }, data: { glnVerifiedAt: new Date(), glnVerifiedBy: "pruebas" } });
    await expect(db.injectionRecord.create({ data: { ...base, practitionerId: c.users.OWNER.id } })).resolves.toBeTruthy();
  });

  it("bloqueo legal: dirección sin GLN lo ve y lo levanta (no muestra datos de salud); un médico no lo levanta", async () => {
    const c = await makeClinic();
    await placeLegalHold(c.ctx.DOCTOR, c.patient.id, "CLAIM");
    expect(await activeLegalHold(c.ctx.OWNER, c.patient.id)).toMatchObject({ reason: "CLAIM" });
    await expect(releaseLegalHold(c.ctx.DOCTOR, c.patient.id)).rejects.toThrow(/Solo dirección/);
    await releaseLegalHold(c.ctx.OWNER, c.patient.id);
    expect(await activeLegalHold(c.ctx.OWNER, c.patient.id)).toBeNull();
    expect(await db.auditLog.count({ where: { action: "hold.release", entityId: c.patient.id, userId: c.users.OWNER.id } })).toBe(1);
  });
});
