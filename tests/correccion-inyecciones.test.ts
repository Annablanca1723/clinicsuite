// Corregir una inyección mal anotada (F14), según revisiones/decision-f14-correccion-inyecciones.md.
// Son las pruebas que pidió el especialista clínico: por la aplicación y atacando la base directamente.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import {
  correctInjection, exportClinical, getClinicalRecord, moveInjectionToPatient, recentInjectionVoids, recordInjection, revokeConsent, voidInjection,
} from "@/modules/clinical";
import { lotRecall } from "@/modules/inventory";
import { makeClinic, signTreatmentConsent } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;
const DAY = 86_400_000;
const WHY = "Se anotó mal al registrar la sesión";

async function setup() {
  const c = await makeClinic();
  const consent = await signTreatmentConsent(c, new Date(Date.now() - 60 * DAY));
  const lot2 = await db.lot.create({ data: { productId: c.product.id, lotNumber: `L2-${c.lot.lotNumber}`, expiresAt: new Date(Date.now() + 100 * DAY), quantity: 50 } });
  return { c, consent, lot2 };
}

const inject = (c: C, ctx = c.ctx.DOCTOR, extra: Record<string, unknown> = {}) =>
  recordInjection(ctx, {
    patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 4, warningsReviewed: true,
    ...(ctx.role === "NURSE" && { supervisingDoctorId: c.users.DOCTOR.id }), ...extra,
  });

/** Lleva una inyección al pasado (como si se hubiera puesto hace `days` días). Solo para preparar la prueba. */
async function backdate(id: string, days: number) {
  await db.$executeRawUnsafe(`ALTER TABLE "InjectionRecord" DISABLE TRIGGER USER`);
  try {
    const at = new Date(Date.now() - days * DAY);
    await db.injectionRecord.update({ where: { id }, data: { administeredAt: at, createdAt: at } });
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "InjectionRecord" ENABLE TRIGGER USER`);
  }
}

const lotQty = async (id: string) => Number((await db.lot.findUniqueOrThrow({ where: { id } })).quantity);

describe("corregir una inyección mal anotada (F14)", () => {
  it("corregir el lote: original anulado y enlazado, registro bueno con lo mismo salvo el lote, stock devuelto y consumido", async () => {
    const { c, lot2 } = await setup();
    const orig = await inject(c);
    expect(await lotQty(c.lot.id)).toBe(96);
    const { replacement, voided } = await correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 });
    expect(await lotQty(c.lot.id)).toBe(100);
    expect(await lotQty(lot2.id)).toBe(46);
    expect(voided.replacementId).toBe(replacement.id);
    expect(replacement).toMatchObject({
      correctsId: orig.id, patientId: orig.patientId, practitionerId: orig.practitionerId, consentId: orig.consentId,
      appointmentId: orig.appointmentId, administeredAt: orig.administeredAt, lotId: lot2.id,
    });
    const reversal = await db.stockMovement.findFirstOrThrow({ where: { reversedInjectionId: orig.id } });
    expect(reversal).toMatchObject({ type: "INJECTION_REVERSAL", lotId: c.lot.id });
    // La ficha: el original sigue, anulado y con enlace al bueno.
    const rec = await getClinicalRecord(c.ctx.DOCTOR, c.patient.id);
    const shown = rec.injections.find((i) => i.id === orig.id)!;
    expect(shown.void?.replacement?.id).toBe(replacement.id);
    expect(shown.void?.detail).toBe(WHY);
    // El registro de accesos: solo ids y códigos, nunca la explicación.
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "injection.correct", entityId: orig.id } });
    expect(JSON.stringify(log.detail)).not.toContain("anotó mal");
    expect(log.detail).toMatchObject({ reasons: ["LOTE_ERRONEO"], warningsReviewedOf: orig.id, hold: false });
    // No se anula dos veces.
    await expect(correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["ZONA_ERRONEA"], detail: WHY, lotId: c.lot.id, zone: "frente", quantity: 4 }))
      .rejects.toThrow(/ya está anulada/);
    // El bueno sí se puede corregir a su vez (cadena).
    const second = await correctInjection(c.ctx.DOCTOR, replacement.id, { reasons: ["ZONA_ERRONEA"], detail: WHY, lotId: lot2.id, zone: "frente", quantity: 4 });
    expect(second.replacement.correctsId).toBe(replacement.id);
  });

  it("lo marcado tiene que ser lo que cambia; sin stock en el lote bueno, se pide un ajuste antes", async () => {
    const { c, lot2 } = await setup();
    const orig = await inject(c);
    await expect(correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["ZONA_ERRONEA"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 }))
      .rejects.toThrow(/sin marcarlo/);
    await expect(correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["LOTE_ERRONEO"], detail: "corto", lotId: lot2.id, zone: "glabela", quantity: 4 }))
      .rejects.toThrow(/al menos 10/);
    await db.lot.update({ where: { id: lot2.id }, data: { quantity: 1 } });
    await expect(correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 }))
      .rejects.toThrow(/ajuste de stock/);
    // Nada a medias.
    expect(await db.injectionVoid.count({ where: { injectionId: orig.id } })).toBe(0);
    expect(await lotQty(c.lot.id)).toBe(96);
  });

  it("consentimiento revocado DESPUÉS de la inyección: la corrección vale; revocado ANTES: la base la rechaza", async () => {
    const { c, consent } = await setup();
    const orig = await inject(c);
    await revokeConsent(c.ctx.DOCTOR, consent.id);
    const ok = await correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["CANTIDAD_ERRONEA"], detail: WHY, lotId: c.lot.id, zone: "glabela", quantity: 6 });
    expect(ok.replacement.consentId).toBe(consent.id);

    // Caducado después (firmado hace 13 meses, inyección hace 2 meses): vale.
    const c2 = await makeClinic();
    const old = await signTreatmentConsent(c2, new Date(Date.now() - 395 * DAY));
    await expect(inject(c2)).rejects.toThrow(); // hoy ya está caducado: no se puede inyectar…
    // …pero la inyección de hace 2 meses (cuando valía) sí se corrige.
    await db.$executeRawUnsafe(`ALTER TABLE "InjectionRecord" DISABLE TRIGGER USER`);
    let past;
    try {
      past = await db.injectionRecord.create({
        data: { patientId: c2.patient.id, practitionerId: c2.users.DOCTOR.id, lotId: c2.lot.id, zone: encrypt("labio"), quantity: 1, consentId: old.id, administeredAt: new Date(Date.now() - 60 * DAY) },
      });
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE "InjectionRecord" ENABLE TRIGGER USER`);
    }
    const fixed = await correctInjection(c2.ctx.DOCTOR, past.id, { reasons: ["ZONA_ERRONEA"], detail: WHY, lotId: c2.lot.id, zone: "labio superior", quantity: 1 });
    expect(fixed.voided.late).toBe(true);

    // Revocado ANTES de la inyección (dato imposible por la app; se prepara a mano): la base no lo deja corregir.
    const c3 = await setup();
    const inj3 = await inject(c3.c);
    await db.$executeRawUnsafe(`ALTER TABLE "Consent" DISABLE TRIGGER USER`);
    try {
      await db.consent.update({ where: { id: c3.consent.id }, data: { revokedAt: new Date(Date.now() - DAY) } });
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE "Consent" ENABLE TRIGGER USER`);
    }
    await expect(correctInjection(c3.c.ctx.DOCTOR, inj3.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: c3.lot2.id, zone: "glabela", quantity: 4 }))
      .rejects.toThrow(/no era válido en la fecha/);
  });

  it("un producto que el consentimiento no cubre no es una corrección: es un incidente", async () => {
    const { c } = await setup();
    const other = await db.product.create({ data: { clinicId: c.clinic.id, name: "Ácido hialurónico 1 ml", unit: "ML", isInjectable: true } });
    const otherLot = await db.lot.create({ data: { productId: other.id, lotNumber: "HA-1", expiresAt: new Date(Date.now() + 100 * DAY), quantity: 10 } });
    const orig = await inject(c);
    await expect(correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: otherLot.id, zone: "glabela", quantity: 4 }))
      .rejects.toThrow(/es un incidente/);
  });

  it("quién: enfermería corrige lo suyo hasta 7 días; tardía o de otra persona, no; anular sin registro bueno, solo médico", async () => {
    const { c, lot2 } = await setup();
    const mine = await inject(c, c.ctx.NURSE);
    const byDoctor = await inject(c, c.ctx.DOCTOR, { zone: "frente" });
    await expect(correctInjection(c.ctx.NURSE, byDoctor.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "frente", quantity: 4 }))
      .rejects.toThrow(/Solo corrige quien la registró/);
    const ok = await correctInjection(c.ctx.NURSE, mine.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 });
    expect(ok.replacement.supervisingDoctorId).toBe(c.users.DOCTOR.id);

    const late = await inject(c, c.ctx.NURSE, { zone: "mentón" });
    await backdate(late.id, 8);
    await expect(correctInjection(c.ctx.NURSE, late.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "mentón", quantity: 4 }))
      .rejects.toThrow(/más de 7 días/);
    await expect(voidInjection(c.ctx.NURSE, late.id, { reason: "NO_ADMINISTRADA", detail: WHY })).rejects.toThrow(/solo lo puede hacer un médico/);
    // Tampoco escribiendo en la base: anular sin registro bueno siendo enfermería.
    await expect(db.injectionVoid.create({ data: { clinicId: c.clinic.id, injectionId: late.id, reasons: ["NO_ADMINISTRADA"], detail: encrypt(WHY), voidedById: c.users.NURSE.id } }))
      .rejects.toThrow(/médico/);
    // El médico sí, y queda «tardía».
    const v = await voidInjection(c.ctx.DOCTOR, late.id, { reason: "NO_ADMINISTRADA", detail: WHY });
    expect(v.voided.late).toBe(true);
    // Aviso de inicio para dirección y médicos (sin datos de la paciente).
    expect((await recentInjectionVoids(c.ctx.OWNER)).map((r) => r.reason)).toContain("NO_ADMINISTRADA");
    expect(await recentInjectionVoids(c.ctx.NURSE)).toEqual([]);
  });

  it("lote bueno ya caducado el día de la inyección: solo un médico, y queda marcado", async () => {
    const { c } = await setup();
    const expired = await db.lot.create({ data: { productId: c.product.id, lotNumber: "CAD-1", expiresAt: new Date(Date.now() - 3 * DAY), quantity: 10 } });
    const mine = await inject(c, c.ctx.NURSE);
    await expect(correctInjection(c.ctx.NURSE, mine.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: expired.id, zone: "glabela", quantity: 4 }))
      .rejects.toThrow(/caducad|médico/);
    const ok = await correctInjection(c.ctx.DOCTOR, mine.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: expired.id, zone: "glabela", quantity: 4 });
    expect(ok.replacement.expiredAtAdministration).toBe(true);
    // Un lote que caducó DESPUÉS de la inyección no bloquea a nadie.
    const later = await db.lot.create({ data: { productId: c.product.id, lotNumber: "CAD-2", expiresAt: new Date(Date.now() - DAY), quantity: 10 } });
    const old = await inject(c, c.ctx.NURSE, { zone: "frente" });
    await backdate(old.id, 3);
    const fixed = await correctInjection(c.ctx.NURSE, old.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: later.id, zone: "frente", quantity: 4 });
    expect(fixed.replacement.expiredAtAdministration).toBe(false);
  });

  it("dos correcciones a la vez de la misma inyección: solo una gana y el stock cuadra", async () => {
    const { c, lot2 } = await setup();
    const orig = await inject(c);
    const tries = await Promise.allSettled(Array.from({ length: 10 }, (_, k) =>
      correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["CANTIDAD_ERRONEA", "LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 1 + k })));
    expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(1);
    expect(await db.injectionRecord.count({ where: { correctsId: orig.id } })).toBe(1);
    expect(await lotQty(c.lot.id)).toBe(100);
    const good = await db.injectionRecord.findFirstOrThrow({ where: { correctsId: orig.id } });
    expect(await lotQty(lot2.id)).toBe(50 - Number(good.quantity));
  });

  it("retirada de los dos lotes: el anulado aparece marcado; el bueno, con la fecha de la inyección", async () => {
    const { c, lot2 } = await setup();
    const orig = await inject(c);
    await backdate(orig.id, 2);
    const { replacement } = await correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 });
    const r1 = await lotRecall(c.ctx.DOCTOR, c.lot.id);
    const row = r1.injections.find((i) => i.id === orig.id)!;
    expect(row.void?.replacement?.lot.lotNumber).toBe(lot2.lotNumber);
    const r2 = await lotRecall(c.ctx.DOCTOR, lot2.id);
    const good = r2.injections.find((i) => i.id === replacement.id)!;
    expect(good.administeredAt).toEqual((await db.injectionRecord.findUniqueOrThrow({ where: { id: orig.id } })).administeredAt);
    expect(good.void).toBeNull();
  });

  it("paciente equivocada de principio a fin: anulada en una, anotada en la otra con su consentimiento, fuera de la exportación de la primera", async () => {
    const { c } = await setup();
    const right = await db.patient.create({ data: { clinicId: c.clinic.id, firstName: "Sofia", lastName: "Keller" } });
    const orig = await inject(c);
    await expect(moveInjectionToPatient(c.ctx.NURSE, orig.id, { patientId: right.id, detail: WHY, warningsReviewed: true })).rejects.toThrow(/médico/);
    await expect(moveInjectionToPatient(c.ctx.DOCTOR, orig.id, { patientId: right.id, detail: WHY })).rejects.toThrow(/Revisa la anamnesis/);
    // La correcta no tiene consentimiento: es un incidente (y nada se queda a medias).
    await expect(moveInjectionToPatient(c.ctx.DOCTOR, orig.id, { patientId: right.id, detail: WHY, warningsReviewed: true })).rejects.toThrow(/es un incidente/);
    expect(await db.injectionVoid.count({ where: { injectionId: orig.id } })).toBe(0);
    // Con su consentimiento firmado antes de la inyección.
    const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos" } });
    await db.consent.create({ data: { patientId: right.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "Sofia Keller", signatureData: "v1:firma", witnessUserId: c.users.NURSE.id, informedById: c.users.DOCTOR.id, signedAt: new Date(Date.now() - 30 * DAY) } });
    const moved = await moveInjectionToPatient(c.ctx.DOCTOR, orig.id, { patientId: right.id, detail: WHY, warningsReviewed: true });
    expect(moved).toMatchObject({ patientId: right.id, wrongPatientOfId: orig.id, administeredAt: orig.administeredAt, lotId: orig.lotId });
    expect(await lotQty(c.lot.id)).toBe(96); // vuelve y vuelve a salir: el stock no cambia
    // Exportación nLPD de la paciente equivocada: esa inyección no es dato suyo.
    expect((await exportClinical(c.ctx.DOCTOR, c.patient.id)).injections.find((i) => i.id === orig.id)).toBeUndefined();
    // En la correcta sí, con la fecha de la inyección.
    const exp = await exportClinical(c.ctx.DOCTOR, right.id);
    expect(exp.injections.find((i) => i.id === moved.id)?.date).toEqual(orig.administeredAt);
    // No se pasa dos veces.
    await expect(moveInjectionToPatient(c.ctx.DOCTOR, orig.id, { patientId: right.id, detail: WHY, warningsReviewed: true })).rejects.toThrow(/ya se pasó/);
  });

  it("anulaciones y correcciones salen marcadas en la exportación nLPD (salvo paciente equivocada)", async () => {
    const { c, lot2 } = await setup();
    const a = await inject(c);
    await correctInjection(c.ctx.DOCTOR, a.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 });
    const exp = await exportClinical(c.ctx.DOCTOR, c.patient.id);
    expect(exp.injections.find((i) => i.id === a.id)?.voided?.reasons).toEqual(["LOTE_ERRONEO"]);
    expect(exp.injections.find((i) => i.correctionOf === a.id)).toBeTruthy();
  });

  it("la base: sin fechas atrasadas fuera de una corrección; InjectionVoid inalterable; corrección con datos cambiados, rechazada", async () => {
    const { c, consent, lot2 } = await setup();
    const base = { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, lotId: c.lot.id, zone: encrypt("glabela"), quantity: 1, consentId: consent.id };
    await expect(db.injectionRecord.create({ data: { ...base, administeredAt: new Date(Date.now() - 2 * DAY) } })).rejects.toThrow();
    await expect(db.injectionRecord.create({ data: { ...base, administeredAt: new Date(Date.now() + DAY) } })).rejects.toThrow();

    const orig = await inject(c);
    const { voided, replacement } = await correctInjection(c.ctx.DOCTOR, orig.id, { reasons: ["LOTE_ERRONEO"], detail: WHY, lotId: lot2.id, zone: "glabela", quantity: 4 });
    await expect(db.injectionVoid.update({ where: { id: voided.id }, data: { reasons: ["ZONA_ERRONEA"] } })).rejects.toThrow();
    await expect(db.injectionVoid.delete({ where: { id: voided.id } })).rejects.toThrow();
    await expect(db.$executeRawUnsafe(`TRUNCATE "InjectionVoid" CASCADE`)).rejects.toThrow();
    await expect(db.injectionRecord.update({ where: { id: replacement.id }, data: { administeredAt: new Date() } })).rejects.toThrow();
    expect(await db.injectionVoid.count({ where: { id: voided.id } })).toBe(1);

    // Un «registro bueno» a mano con otra paciente u otra fecha: el trigger diferido lo rechaza al confirmar.
    const other = await db.patient.create({ data: { clinicId: c.clinic.id, firstName: "Mia", lastName: "Schmid" } });
    const orig2 = await inject(c, c.ctx.DOCTOR, { zone: "frente" });
    await expect(db.$transaction(async (tx) => {
      const r = await tx.injectionRecord.create({ data: { ...base, patientId: other.id, administeredAt: orig2.administeredAt, correctsId: orig2.id } });
      await tx.injectionVoid.create({ data: { clinicId: c.clinic.id, injectionId: orig2.id, reasons: ["LOTE_ERRONEO"], detail: encrypt(WHY), voidedById: c.users.DOCTOR.id, replacementId: r.id } });
    })).rejects.toThrow();
    // Un registro con correctsId sin su anulación: tampoco.
    await expect(db.injectionRecord.create({ data: { ...base, administeredAt: orig2.administeredAt, correctsId: orig2.id } })).rejects.toThrow();
    expect(await db.injectionRecord.count({ where: { correctsId: orig2.id } })).toBe(0);
  });
});
