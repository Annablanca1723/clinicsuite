import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { encrypt, sha256 } from "@/lib/crypto";
import { consentText, recordInjection, revokeConsent, validTreatmentConsents } from "@/modules/clinical";
import { addAnamnesis, clinicalWarnings } from "@/modules/patients";
import { assertDrawnSignature } from "@/lib/signature";
import { makeClinic, signaturePng, SIGNATURE, collect } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;
const inject = (c: C, extra: { warningsReviewed?: boolean } = {}) =>
  recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 4, warningsReviewed: true, ...extra });
const template = (c: C, productIds: string[] = [c.product.id], extra: Record<string, unknown> = {}) =>
  db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds, title: "Toxina", body: "Riesgos", ...extra } });
const sign = (c: C, templateId: string) =>
  collect(c.ctx.NURSE, { patientId: c.patient.id, templateId, signedByName: "Laura Meier", signatureData: SIGNATURE });
/** Consentimiento firmado en una fecha pasada (la fecha se fija al firmar; después ya no se puede cambiar). */
const signedOn = (c: C, templateId: string, signedAt: Date) =>
  db.consent.create({ data: { patientId: c.patient.id, templateId, textSnapshot: "x", textSha256: "x", signedByName: "X", signatureData: "v1:firma", witnessUserId: c.users.NURSE.id, informedById: c.users.DOCTOR.id, signedAt } });

describe("seguridad clínica antes de inyectar (pruebas de usuaria F1-F4)", () => {
  it("F1: sin consentimiento firmado y vigente que cubra el producto, no se inyecta", async () => {
    const c = await makeClinic();
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);

    // Un consentimiento firmado de OTRO producto no sirve.
    await sign(c, (await template(c, ["otro-producto"])).id);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);

    const signed = await sign(c, (await template(c)).id);
    const inj = await inject(c);
    expect(inj.consentId).toBe(signed.id); // C3: el vínculo está en la inyección, no solo en el registro
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "injection.create", entityId: inj.id } });
    expect(log.detail).toMatchObject({ consentId: signed.id });

    // Revocado: deja de valer.
    await revokeConsent(c.ctx.NURSE, signed.id);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
    await expect(revokeConsent(c.ctx.NURSE, signed.id)).rejects.toThrow(/ya está revocado/);
    expect(await db.injectionRecord.count({ where: { patientId: c.patient.id } })).toBe(1);
  });

  it("F2 y B1: ningún consentimiento sin firma real (PNG con trazo), tampoco escribiendo en la base de datos", async () => {
    const c = await makeClinic();
    const t = await template(c);
    const tryWith = (signatureData?: string) => collect(c.ctx.NURSE, { patientId: c.patient.id, templateId: t.id, signedByName: "Laura Meier", signatureData });
    await expect(tryWith()).rejects.toThrow(/firma/);
    await expect(tryWith("data:image/")).rejects.toThrow(/firma/); // PoC P5
    await expect(tryWith("data:image/png;base64,AAAA")).rejects.toThrow(/firma/);
    await expect(tryWith(signaturePng(false))).rejects.toThrow(/vacía/); // lienzo en blanco
    await expect(tryWith(`data:image/png;base64,${Buffer.alloc(300_000).toString("base64")}`)).rejects.toThrow(/demasiado grande/);
    expect(() => assertDrawnSignature(SIGNATURE)).not.toThrow();
    await expect(db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "X", witnessUserId: c.users.NURSE.id } })).rejects.toThrow();
  });

  it("B2: si la plantilla cambió entre mostrarla y firmar, no se guarda", async () => {
    const c = await makeClinic();
    const t = await template(c);
    const input = { patientId: c.patient.id, templateId: t.id, signedByName: "Laura Meier", signatureData: SIGNATURE };
    await expect(collect(c.ctx.NURSE, { ...input, shownSha256: sha256("otro texto") })).rejects.toThrow(/ha cambiado/);
    await expect(collect(c.ctx.NURSE, { ...input, shownSha256: sha256(consentText(t)) })).resolves.toBeTruthy();
  });

  it("F4 y C4: siempre se muestra la anamnesis (o que falta) y hay que marcar que se ha revisado", async () => {
    const c = await makeClinic();
    await sign(c, (await template(c)).id);
    // Sin anamnesis: se avisa (PoC P4) y hace falta la casilla.
    expect((await clinicalWarnings(c.ctx.DOCTOR, c.patient.id)).items).toContain("No hay anamnesis registrada");
    await expect(inject(c, { warningsReviewed: false })).rejects.toThrow(/Revisa la anamnesis/);
    const first = await inject(c);
    expect((await db.auditLog.findFirstOrThrow({ where: { entityId: first.id } })).detail).toMatchObject({ warningsReviewed: true, anamnesisVersion: null });
    // Alergia en la ficha.
    await db.patient.update({ where: { id: c.patient.id }, data: { alerts: encrypt("Alergia a la lidocaína") } });
    expect((await clinicalWarnings(c.ctx.DOCTOR, c.patient.id)).items).toContain("Alerta: Alergia a la lidocaína");
    await expect(inject(c, { warningsReviewed: false })).rejects.toThrow(/Revisa la anamnesis/);
    // Anticoagulantes y herpes en la anamnesis; las respuestas «no» no se muestran. Se ve la fecha de la última.
    await db.patient.update({ where: { id: c.patient.id }, data: { alerts: null } });
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "no", anticoagulantes: "Xarelto 20 mg", herpes: "sí, 2 veces al año" }, 0);
    const w = await clinicalWarnings(c.ctx.DOCTOR, c.patient.id);
    expect(w.items.some((i) => /^Última anamnesis: \d\d\.\d\d\.\d{4} \(versión 1\)$/.test(i))).toBe(true);
    expect(w.items).toEqual(expect.arrayContaining(["Anticoagulantes: Xarelto 20 mg", "Herpes labial recurrente: sí, 2 veces al año"]));
    expect(w.items.some((i) => i.startsWith("Alergias"))).toBe(false);
    const inj = await inject(c);
    expect((await db.auditLog.findFirstOrThrow({ where: { entityId: inj.id } })).detail).toMatchObject({ anamnesisVersion: 1 });
  });
});

describe("consentimiento inalterable y vinculado (revisión clínica PR 11)", () => {
  it("C1: no se reactiva, no se cambia y no se borra; la revocación es única (PoC P1 y P2)", async () => {
    const c = await makeClinic();
    const s = await sign(c, (await template(c)).id);
    for (const data of [{ textSnapshot: "otro texto" }, { signatureData: "v1:otra" }, { signedAt: new Date(2020, 0, 1) }, { signedByName: "Otra" }, { productIds: ["x"] }, { proofSha256: "x" }]) {
      await expect(db.consent.update({ where: { id: s.id }, data })).rejects.toThrow(/no se puede modificar/);
    }
    await expect(db.consent.delete({ where: { id: s.id } })).rejects.toThrow(/no se puede borrar/);
    await db.consent.update({ where: { id: s.id }, data: { revokedAt: new Date() } });
    await expect(db.consent.update({ where: { id: s.id }, data: { revokedAt: null } })).rejects.toThrow(/no se puede reactivar/);
    await expect(db.consent.update({ where: { id: s.id }, data: { revokedAt: new Date() } })).rejects.toThrow(/no se puede reactivar/);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
  });

  it("C1: huella de la prueba completa, guardada en el consentimiento y en el registro inalterable", async () => {
    const c = await makeClinic();
    const t = await template(c);
    const s = await sign(c, t.id);
    const expected = sha256(JSON.stringify([c.patient.id, consentText(t), "Laura Meier", s.signedAt.toISOString(), SIGNATURE]));
    expect(s.proofSha256).toBe(expected);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "consent.sign", entityId: s.id } });
    expect(log.detail).toMatchObject({ proofSha256: expected, templateVersion: 1, productIds: [c.product.id] });
  });

  it("C2: lo que cubre se fija al firmar y una plantilla con firmas no se puede cambiar (PoC P3)", async () => {
    const c = await makeClinic();
    const t = await template(c, ["acido-hialuronico"], { title: "Relleno", body: "Riesgos del relleno" });
    const s = await sign(c, t.id);
    expect(s.productIds).toEqual(["acido-hialuronico"]);
    await expect(db.consentTemplate.update({ where: { id: t.id }, data: { productIds: { push: c.product.id } } })).rejects.toThrow(/ya tiene firmas/);
    await expect(db.consentTemplate.update({ where: { id: t.id }, data: { body: "otro" } })).rejects.toThrow(/ya tiene firmas/);
    await db.consentTemplate.update({ where: { id: t.id }, data: { active: false } }); // desactivar sí
    // Aunque la copia no la mande la aplicación, la hace la base: un INSERT con otros productos se corrige.
    const forged = await db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "X", signatureData: "v1:f", witnessUserId: c.users.NURSE.id, informedById: c.users.DOCTOR.id, productIds: [c.product.id] } });
    expect(forged.productIds).toEqual(["acido-hialuronico"]);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
    // Una plantilla sin firmas sí se puede corregir.
    const fresh = await template(c);
    await db.consentTemplate.update({ where: { id: fresh.id }, data: { body: "Riesgos corregidos" } });
  });

  it("versión nueva: si es un cambio importante, hay que firmar otra vez; si es de redacción, no", async () => {
    const c = await makeClinic();
    const v1 = await template(c);
    expect(v1.familyId).toBe(v1.id);
    await sign(c, v1.id);
    // Corrección de redacción: la firma de la v1 sigue valiendo.
    await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos (redacción)", familyId: v1.id, version: 2, materialChange: false } });
    await inject(c);
    // No se puede crear una versión menor ni en otra familia de otra clínica.
    await expect(db.consentTemplate.create({ data: { clinicId: c.clinic.id, title: "T", body: "b", familyId: v1.id, version: 2 } })).rejects.toThrow();
    // Riesgos nuevos: la v1 deja de valer.
    const v3 = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina", body: "Riesgos nuevos", familyId: v1.id, version: 3, materialChange: true } });
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
    await sign(c, v3.id);
    await inject(c);
  });

  it("caduca a los 12 meses por defecto; el plazo es de cada clínica (PoC P6)", async () => {
    const c = await makeClinic();
    const t = await template(c);
    const thirteenMonths = new Date(); thirteenMonths.setMonth(thirteenMonths.getMonth() - 13);
    await signedOn(c, t.id, thirteenMonths);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
    expect(await validTreatmentConsents(c.ctx.DOCTOR, c.patient.id)).toEqual([]);
    await db.clinic.update({ where: { id: c.clinic.id }, data: { consentValidityMonths: 24 } });
    const [v] = await validTreatmentConsents(c.ctx.DOCTOR, c.patient.id);
    expect(v.expiresAt.getTime()).toBeGreaterThan(Date.now());
    await inject(c);
    await expect(db.clinic.update({ where: { id: c.clinic.id }, data: { consentValidityMonths: 0 } })).rejects.toThrow();
    await expect(db.clinic.update({ where: { id: c.clinic.id }, data: { consentValidityMonths: 61 } })).rejects.toThrow();
  });

  it("C3: la base no acepta inyecciones sin consentimiento válido, aunque se escriba directamente", async () => {
    const c = await makeClinic();
    const base = { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, lotId: c.lot.id, zone: "x", quantity: 1 };
    await expect(db.injectionRecord.create({ data: base })).rejects.toThrow(/falta el consentimiento/);
    const other = await sign(c, (await template(c, ["otro"])).id);
    await expect(db.injectionRecord.create({ data: { ...base, consentId: other.id } })).rejects.toThrow(/no cubre este producto/);
    const old = new Date(); old.setMonth(old.getMonth() - 13);
    const expired = await signedOn(c, (await template(c)).id, old);
    await expect(db.injectionRecord.create({ data: { ...base, consentId: expired.id } })).rejects.toThrow(/caducado/);
    const ok = await sign(c, (await template(c)).id);
    const inj = await db.injectionRecord.create({ data: { ...base, consentId: ok.id } });
    await expect(db.injectionRecord.update({ where: { id: inj.id }, data: { consentId: other.id } })).rejects.toThrow(/no se puede cambiar/);
    await db.consent.update({ where: { id: ok.id }, data: { revokedAt: new Date() } });
    await expect(db.injectionRecord.create({ data: { ...base, consentId: ok.id } })).rejects.toThrow(/revocado/);
    // De otra paciente.
    const p2 = await db.patient.create({ data: { clinicId: c.clinic.id, firstName: "Otra", lastName: "Paciente" } });
    const ok2 = await sign(c, (await template(c)).id);
    await expect(db.injectionRecord.create({ data: { ...base, patientId: p2.id, consentId: ok2.id } })).rejects.toThrow(/otra paciente/);
  });

  it("revocar mientras se registra una inyección: la base serializa y nunca queda una inyección con consentimiento revocado", async () => {
    const c = await makeClinic();
    const s = await sign(c, (await template(c)).id);
    const base = { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, lotId: c.lot.id, zone: "x", quantity: 1, consentId: s.id };
    // 1) La inyección empieza primero y tarda: la revocación espera a que termine.
    let revokedAt: Date | null = null;
    const slowInjection = db.$transaction(async (tx) => {
      const inj = await tx.injectionRecord.create({ data: base });
      revokedAt = null;
      const revoke = db.consent.update({ where: { id: s.id }, data: { revokedAt: new Date() } }).then((r) => { revokedAt = r.revokedAt; });
      await new Promise((r) => setTimeout(r, 300));
      expect(revokedAt).toBeNull(); // bloqueada por el FOR SHARE de la inyección
      return { inj, revoke };
    });
    const { revoke } = await slowInjection;
    await revoke;
    expect(revokedAt).not.toBeNull();
    // 2) La revocación ya confirmada: la inyección siguiente se rechaza en la base.
    await expect(db.injectionRecord.create({ data: base })).rejects.toThrow(/revocado/);
    // 3) Revocación en curso (sin confirmar) cuando llega la inyección: la inyección espera y luego se rechaza.
    const s2 = await sign(c, (await template(c)).id);
    let injection: Promise<unknown> | null = null;
    await db.$transaction(async (tx) => {
      await tx.consent.update({ where: { id: s2.id }, data: { revokedAt: new Date() } });
      injection = db.injectionRecord.create({ data: { ...base, consentId: s2.id } }).then(() => "ok", (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await injection).toMatch(/revocado/);
  });
});

describe("segunda revisión clínica PR 11 (N1–N5, M1, B5)", () => {
  it("N1: la base rechaza un consentimiento con fecha futura (no caducaría nunca)", async () => {
    const c = await makeClinic();
    const t = await template(c);
    await expect(signedOn(c, t.id, new Date("2099-01-01"))).rejects.toThrow(/fecha de firma no puede ser futura/);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
  });

  it("N5 en la base: el texto y su huella los fija la base desde la plantilla", async () => {
    const c = await makeClinic();
    const t = await template(c);
    const s = await signedOn(c, t.id, new Date());
    expect(s.textSnapshot).toBe(consentText(t));
    expect(s.textSha256).toBe(sha256(consentText(t)));
  });

  it("N2: versión, familia y «cambio importante» no cambian nunca, y una plantilla no se borra", async () => {
    const c = await makeClinic();
    const v1 = await template(c);
    await sign(c, v1.id);
    const v2 = await template(c, [c.product.id], { familyId: v1.id, version: 2, materialChange: true, body: "Riesgos nuevos" });
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
    for (const data of [{ materialChange: false }, { version: 7 }, { familyId: null }, { kind: "PHOTOS" as const }]) {
      await expect(db.consentTemplate.update({ where: { id: v2.id }, data })).rejects.toThrow(/no se pueden cambiar/);
    }
    await expect(db.consentTemplate.delete({ where: { id: v2.id } })).rejects.toThrow(/no se puede borrar/);
    await expect(inject(c)).rejects.toThrow(/Falta el consentimiento/);
  });

  it("N3: una inyección registrada no se cambia ni se borra; si se borra la cita, solo se suelta el enlace", async () => {
    const c = await makeClinic();
    await sign(c, (await template(c)).id);
    const inj = await inject(c);
    for (const data of [{ quantity: 40 }, { practitionerId: c.users.NURSE.id }, { createdAt: new Date("2020-01-01") }, { zone: "x" }]) {
      await expect(db.injectionRecord.update({ where: { id: inj.id }, data })).rejects.toThrow(/no se puede cambiar/);
    }
    await expect(db.injectionRecord.delete({ where: { id: inj.id } })).rejects.toThrow(/no se puede borrar/);
    await expect(db.injectionRecord.update({ where: { id: inj.id }, data: { appointmentId: null } })).resolves.toBeTruthy();
  });

  it("N4: TRUNCATE de consentimientos, plantillas, inyecciones o notas se rechaza (también en cascada)", async () => {
    for (const table of ["Consent", "ConsentTemplate", "InjectionRecord", "ClinicalNote", "Patient"]) {
      await expect(db.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`)).rejects.toThrow(/no se puede vaciar/);
    }
  });

  it("M1: un consentimiento de tratamiento necesita el médico que informó, también si lo recoge recepción", async () => {
    const c = await makeClinic();
    const t = await template(c);
    const input = { patientId: c.patient.id, templateId: t.id, signedByName: "Laura", signatureData: SIGNATURE };
    await expect(collect(c.ctx.RECEPTION, { ...input, informedById: null })).rejects.toThrow(/médico que ha informado/);
    await expect(collect(c.ctx.RECEPTION, { ...input, informedById: c.users.NURSE.id })).rejects.toThrow(/médico que ha informado/);
    const s = await collect(c.ctx.RECEPTION, { ...input, informedById: c.users.DOCTOR.id });
    expect(s.informedById).toBe(c.users.DOCTOR.id);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "consent.sign", entityId: s.id } })).detail).toMatchObject({ informedById: c.users.DOCTOR.id });
    // En la base: sin médico, o con alguien que no es médico, no entra.
    await expect(db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "X", signatureData: "v1:f", witnessUserId: c.users.RECEPTION.id } })).rejects.toThrow(/médico que ha informado/);
    await expect(db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "X", signatureData: "v1:f", witnessUserId: c.users.RECEPTION.id, informedById: c.users.OWNER.id } })).rejects.toThrow(/médico que ha informado/);
  });

  it("B5: si inyecta enfermería, consta el médico responsable (aplicación y base)", async () => {
    const c = await makeClinic();
    const s = await sign(c, (await template(c)).id);
    const nurse = (supervisingDoctorId?: string | null) =>
      recordInjection(c.ctx.NURSE, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 1, warningsReviewed: true, supervisingDoctorId });
    await expect(nurse()).rejects.toThrow(/médico responsable/);
    await expect(nurse(c.users.NURSE.id)).rejects.toThrow(/médico responsable/);
    const inj = await nurse(c.users.DOCTOR.id);
    expect(inj.supervisingDoctorId).toBe(c.users.DOCTOR.id);
    // El médico que inyecta no necesita supervisor.
    expect((await inject(c)).supervisingDoctorId).toBeNull();
    await expect(db.injectionRecord.create({ data: { patientId: c.patient.id, practitionerId: c.users.NURSE.id, lotId: c.lot.id, zone: "x", quantity: 1, consentId: s.id } })).rejects.toThrow(/médico responsable/);
  });
});
