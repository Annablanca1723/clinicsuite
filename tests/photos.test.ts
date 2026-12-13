import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { copyFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { activeLegalHold, createNote, signNote, exportPhotoFiles, hasPhotoConsent, releaseLegalHold, listPhotos, listRetractedPhotos, readPhoto, retractPhoto, revokeConsent, uploadPhoto } from "@/modules/clinical";
import { addAnamnesis, updatePatient } from "@/modules/patients";
import type { Ctx } from "@/lib/context";
import { executePhotoDestruction, exportPatientData, planPhotoDestruction } from "@/modules/privacy";
import { SIGNATURE, makeClinic, collect } from "./helpers";

type TestClinic = Awaited<ReturnType<typeof makeClinic>>;

/** La paciente firma en la tablet el consentimiento de fotos clínicas (plantilla de tipo PHOTOS). */
/** Dirección que es médico (con GLN): la única dirección que ve datos de salud. */
const mdOwner = (c: TestClinic): Ctx => ({ ...c.ctx.OWNER, physician: true });

async function signPhotoConsent(c: TestClinic, ctx: Ctx = c.ctx.DOCTOR) {
  const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, kind: "PHOTOS", title: "Fotos clínicas", body: "Autorizo fotos para mi historia clínica." } });
  return collect(ctx, { patientId: c.patient.id, templateId: t.id, signedByName: "Paciente Prueba", signatureData: SIGNATURE });
}

async function filesIn(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { recursive: true, withFileTypes: true })).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name));
  } catch {
    return [];
  }
}

process.env.STORAGE_DIR = path.join(process.cwd(), "storage-test");

/** JPEG de prueba con metadatos (incluida una «ubicación» en EXIF) que deben desaparecer. */
async function sampleJpeg() {
  return sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 150, b: 130 } } })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Copyright: "Calle Secreta 1, Zúrich", Make: "MiMovil" } } })
    .toBuffer();
}

describe("fotos clínicas", () => {
  it("solo un consentimiento de fotos FIRMADO y no revocado permite fotos (revisión M1)", async () => {
    const c = await makeClinic();
    const file = await sampleJpeg();
    await expect(uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file })).rejects.toThrow(/consentimiento/);

    // Recepción ya no tiene ninguna casilla que lo active: el campo se ignora.
    await updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "Ana", lastName: "Prueba", photoConsent: true } as never);
    expect(await hasPhotoConsent(c.ctx.DOCTOR, c.patient.id)).toBe(false);

    // Un consentimiento firmado de OTRO tipo (tratamiento) no sirve.
    const tr = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, title: "Toxina", body: "Texto" } });
    await collect(c.ctx.RECEPTION, { patientId: c.patient.id, templateId: tr.id, signedByName: "Paciente Prueba", signatureData: SIGNATURE });
    await expect(uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file })).rejects.toThrow(/consentimiento/);

    // Solo con el nombre, sin firma en la tablet, no se acepta.
    const ph0 = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, kind: "PHOTOS", title: "Fotos", body: "Texto" } });
    await expect(collect(c.ctx.RECEPTION, { patientId: c.patient.id, templateId: ph0.id, signedByName: "Paciente Prueba" })).rejects.toThrow(/firma/);
    expect(await hasPhotoConsent(c.ctx.DOCTOR, c.patient.id)).toBe(false);

    // Firmado: queda constancia de quién, cuándo y qué texto; ya se pueden tomar fotos.
    const consent = await signPhotoConsent(c, c.ctx.RECEPTION);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "consent.sign", entityId: consent.id } });
    expect(log.userId).toBe(c.users.RECEPTION.id);
    await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file });

    // Revocado: no más fotos.
    await revokeConsent(c.ctx.RECEPTION, consent.id);
    await expect(uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "AFTER", file })).rejects.toThrow(/consentimiento/);

    // El consentimiento de otra clínica no cuenta.
    const other = await makeClinic();
    await signPhotoConsent(other);
    expect(await hasPhotoConsent(c.ctx.DOCTOR, c.patient.id)).toBe(false);
  });

  it("se guarda cifrada, sin metadatos, y solo la ve personal clínico", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const original = await sampleJpeg();
    expect((await sharp(original).metadata()).exif).toBeDefined();

    const ph = await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", zone: "labios", note: "pre", file: original });

    // En disco no hay JPEG en claro.
    const raw = await readFile(path.join(process.env.STORAGE_DIR!, ph.storageKey));
    expect(raw.subarray(0, 4).toString()).toBe("CSF1");
    expect(raw.includes(Buffer.from([0xff, 0xd8, 0xff]))).toBe(false);

    const { data } = await readPhoto(c.ctx.DOCTOR, ph.id);
    const meta = await sharp(data).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.exif).toBeUndefined();
    expect(data.includes(Buffer.from("Calle Secreta"))).toBe(false);

    await expect(readPhoto(c.ctx.RECEPTION, ph.id)).rejects.toThrow(/Sin permiso/);
    await expect(readPhoto(c.ctx.THERAPIST, ph.id)).rejects.toThrow(/Sin permiso/);
    await expect(uploadPhoto(c.ctx.THERAPIST, { patientId: c.patient.id, kind: "AFTER", file: original })).rejects.toThrow(/Sin permiso/);

    const views = await db.auditLog.count({ where: { clinicId: c.clinic.id, action: "photo.view", entityId: ph.id } });
    expect(views).toBe(1);

    const list = await listPhotos(c.ctx.DOCTOR, c.patient.id);
    expect(list).toHaveLength(1);
    expect(list[0].note).toBe("pre");
    expect("storageKey" in list[0]).toBe(false);
  });

  it("otra clínica no puede verla; retirarla la oculta pero la conserva", async () => {
    const a = await makeClinic();
    const b = await makeClinic();
    await signPhotoConsent(a);
    const ph = await uploadPhoto(a.ctx.DOCTOR, { patientId: a.patient.id, kind: "AFTER", file: await sampleJpeg() });
    await expect(readPhoto(b.ctx.DOCTOR, ph.id)).rejects.toThrow(/no encontrad/);

    await expect(retractPhoto(a.ctx.DOCTOR, ph.id, "")).rejects.toThrow(/motivo|Indica/);
    await expect(retractPhoto(a.ctx.DOCTOR, ph.id, "Paciente equivocada")).rejects.toThrow(/Indica/);
    await retractPhoto(a.ctx.DOCTOR, ph.id, "DUPLICATE");
    expect(await listPhotos(a.ctx.DOCTOR, a.patient.id)).toHaveLength(0);
    expect(await db.clinicalPhoto.count({ where: { id: ph.id } })).toBe(1);
    const exp = await exportPatientData(a.ctx.DOCTOR, a.patient.id);
    expect(exp.photos![0].retractedAt).not.toBeNull();
  });

  it("rechaza ficheros que no son imágenes", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    await expect(uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file: Buffer.from("%PDF-1.4 no soy foto") })).rejects.toThrow(/imagen válida/);
  });

  it("la zona del cuerpo se guarda cifrada (revisión M4)", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const ph = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", zone: "labios", file: await sampleJpeg() });
    const row = await db.clinicalPhoto.findUniqueOrThrow({ where: { id: ph.id } });
    expect(row.zone).toMatch(/^v1:/);
    expect((await listPhotos(c.ctx.DOCTOR, c.patient.id))[0].zone).toBe("labios");
  });

  it("quita metadatos escondidos: comentario JPEG, datos pegados al final y texto en PNG", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const SECRET = "SECRETO-PACIENTE-47.3769N";
    const base = sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 200, g: 150, b: 130 } } });
    const jpeg = await base.clone().jpeg().toBuffer();
    const com = Buffer.from(SECRET);
    const withCom = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, com.length + 2]), com, jpeg.subarray(2), Buffer.from(`PK<html>${SECRET}`)]);
    const png = await base.clone().png().toBuffer();
    const text = Buffer.from(`Comment\0${SECRET}`);
    const chunk = Buffer.concat([Buffer.from([0, 0, 0, text.length]), Buffer.from("tEXt"), text, Buffer.alloc(4)]);
    const withText = Buffer.concat([png.subarray(0, png.length - 12), chunk, png.subarray(png.length - 12)]);
    let checked = 0;
    for (const file of [withCom, withText]) {
      expect(file.includes(Buffer.from(SECRET))).toBe(true);
      const ph = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file }).catch(() => null);
      if (!ph) continue; // si el decodificador rechaza el bloque mal formado, tampoco se guarda nada
      const { data } = await readPhoto(c.ctx.DOCTOR, ph.id);
      expect(data.includes(Buffer.from(SECRET))).toBe(false);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(1);
  });

  it("detecta un fichero cambiado en el almacén y lo registra (revisión B2)", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const a = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file: await sampleJpeg() });
    const b = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "AFTER", file: await sharp({ create: { width: 300, height: 300, channels: 3, background: "#000" } }).jpeg().toBuffer() });
    const dir = process.env.STORAGE_DIR!;
    await copyFile(path.join(dir, b.storageKey), path.join(dir, a.storageKey));
    await expect(readPhoto(c.ctx.DOCTOR, a.id)).rejects.toThrow(/integridad/);
    expect(await db.auditLog.count({ where: { action: "photo.integrity_failed", entityId: a.id } })).toBe(1);
  });

  it("si falla el registro en la base de datos no queda un fichero huérfano (revisión M3)", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const before = (await filesIn(path.join(process.env.STORAGE_DIR!, c.clinic.id))).length;
    await expect(uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "NO_EXISTE" as never, file: await sampleJpeg() })).rejects.toThrow();
    expect((await filesIn(path.join(process.env.STORAGE_DIR!, c.clinic.id))).length).toBe(before);
  });

  it("retirar una foto registra a qué paciente pertenece y un motivo de lista cerrada", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const ph = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file: await sampleJpeg() });
    await expect(retractPhoto(c.ctx.DOCTOR, ph.id, "toString")).rejects.toThrow(/Indica/);
    await retractPhoto(c.ctx.DOCTOR, ph.id, "DUPLICATE");
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "photo.retract", entityId: ph.id } });
    expect(log.detail).toEqual({ patientId: c.patient.id, reason: "DUPLICATE" });
    expect((await db.clinicalPhoto.findUniqueOrThrow({ where: { id: ph.id } })).retractReason).toBe("DUPLICATE");
    await expect(db.clinicalPhoto.update({ where: { id: ph.id }, data: { retractReason: "texto libre" } })).rejects.toThrow();
  });
});

describe("fotos: derecho de acceso, retiradas y fin de conservación", () => {
  it("la exportación nLPD incluye las imágenes, también las retiradas, y lo registra", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const a = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", zone: "labios", file: await sampleJpeg() });
    const b = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "AFTER", file: await sampleJpeg() });
    await retractPhoto(c.ctx.DOCTOR, b.id, "DUPLICATE");
    const exp = await exportPatientData(c.ctx.DOCTOR, c.patient.id);
    expect(exp.photoFiles!.map((p) => p.id)).toEqual([a.id, b.id]);
    expect(exp.photoFiles![0].image).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    expect(exp.photoFiles![0].zone).toBe("labios");
    expect(exp.photoFiles![1].retractedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: "photo.export", entityId: c.patient.id } })).toBe(1);
  });

  it("las retiradas solo las consulta dirección o un médico, con motivo registrado", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const ph = await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file: await sampleJpeg() });
    await retractPhoto(c.ctx.NURSE, ph.id, "QUALITY");
    await expect(listRetractedPhotos(c.ctx.NURSE, c.patient.id, "PATIENT_REQUEST")).rejects.toThrow(/Solo un médico/);
    // Dirección sin GLN (no sanitaria) tampoco: secreto médico.
    await expect(listRetractedPhotos(c.ctx.OWNER, c.patient.id, "PATIENT_REQUEST")).rejects.toThrow(/Solo un médico/);
    await expect(listRetractedPhotos(mdOwner(c), c.patient.id, "porque sí, Sra. Meier")).rejects.toThrow(/motivo/);
    await expect(listRetractedPhotos(mdOwner(c), c.patient.id, "toString")).rejects.toThrow(/motivo/);
    const list = await listRetractedPhotos(mdOwner(c), c.patient.id, "PATIENT_REQUEST");
    expect(list).toHaveLength(1);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "photo.view_retracted", entityId: c.patient.id } });
    expect(log.detail).toEqual({ reason: "PATIENT_REQUEST", photos: [ph.id] });
    const other = await makeClinic();
    await expect(listRetractedPhotos(mdOwner(other), c.patient.id, "PATIENT_REQUEST")).rejects.toThrow(/no encontrad/);
  });

  it("enfermería no exporta; la foto de OTRA paciente nunca sale en la exportación (revisión A2)", async () => {
    const c = await makeClinic();
    await signPhotoConsent(c);
    const mine = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file: await sampleJpeg() });
    const wrong = await uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "AFTER", zone: "zona-de-OTRA", file: await sampleJpeg() });
    await retractPhoto(c.ctx.DOCTOR, wrong.id, "WRONG_PATIENT");
    await expect(exportPatientData(c.ctx.NURSE, c.patient.id)).rejects.toThrow(/Solo/);
    await expect(exportPhotoFiles(c.ctx.NURSE, c.patient.id)).rejects.toThrow(/Solo un médico/);
    await expect(exportPhotoFiles(c.ctx.OWNER, c.patient.id)).rejects.toThrow(/Solo un médico/);
    expect(await db.auditLog.count({ where: { action: "patient.export_denied", entityId: c.patient.id } })).toBe(1);
    const exp = await exportPatientData(mdOwner(c), c.patient.id);
    expect(exp.photoFiles!.map((p) => p.id)).toEqual([mine.id]);
    expect(exp.photos!.map((p) => p.id)).toEqual([mine.id]); // tampoco en el inventario (revisión R1)
    expect(JSON.stringify(exp)).not.toContain("zona-de-OTRA");
    // Para consultar la retirada por otra paciente hay que venir a corregirla.
    expect(await listRetractedPhotos(c.ctx.DOCTOR, c.patient.id, "PATIENT_REQUEST")).toHaveLength(0);
    expect((await listRetractedPhotos(c.ctx.DOCTOR, c.patient.id, "CORRECTION")).map((p) => p.id)).toEqual([wrong.id]);
  });

  it("el plazo mínimo es 20 años, también en la base de datos (revisión M1)", async () => {
    const c = await makeClinic();
    expect(c.clinic.retentionYears).toBe(20);
    await expect(db.clinic.update({ where: { id: c.clinic.id }, data: { retentionYears: 19 } })).rejects.toThrow();
    await expect(planPhotoDestruction(c.clinic.id, 10)).rejects.toThrow(/20 años/);
  });

  it("cualquier actividad dentro del plazo protege las fotos; sin actividad, se destruyen con la huella confirmada (revisión A1)", async () => {
    const c = await makeClinic();
    const longAgo = new Date(Date.now() - 21 * 365 * 86400_000);
    const recent = new Date(Date.now() - 86400_000);
    // Seis pacientes con fotos antiguas; cada una con un tipo de actividad reciente distinto (o ninguna).
    const mk = async (name: string) => {
      const p = await db.patient.create({ data: { clinicId: c.clinic.id, firstName: name, lastName: "Prueba" } });
      // Consentimiento de fotos firmado hace años (la fecha se pone al firmar: después ya no se puede cambiar).
      const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, kind: "PHOTOS", title: "Fotos clínicas", body: "Autorizo fotos." } });
      await db.consent.create({ data: { patientId: p.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "x", signatureData: "v1:firma", witnessUserId: c.users.DOCTOR.id, signedAt: longAgo } });
      const ph = await uploadPhoto(c.ctx.DOCTOR, { patientId: p.id, kind: "BEFORE", zone: "labios", file: await sampleJpeg() });
      await db.clinicalPhoto.update({ where: { id: ph.id }, data: { takenAt: longAgo } });
      return { p, ph };
    };
    const idle = await mk("Inactiva");
    const anam = await mk("Anamnesis");
    await addAnamnesis(c.ctx.DOCTOR, anam.p.id, { alergias: "ninguna" }, 0);
    const appt = await mk("Cita");
    await db.appointment.create({ data: { clinicId: c.clinic.id, patientId: appt.p.id, serviceId: c.services.facial.id, roomId: c.room.id, practitionerId: c.users.DOCTOR.id, startsAt: recent, endsAt: new Date(recent.getTime() + 3600_000), status: "DONE", createdAt: longAgo } });
    const inv = await mk("Factura");
    await db.invoice.create({ data: { clinicId: c.clinic.id, patientId: inv.p.id, createdAt: recent } });
    const note = await mk("Nota");
    const n = await createNote(c.ctx.DOCTOR, note.p.id, "control");
    await db.$executeRaw`UPDATE "ClinicalNote" SET "createdAt" = ${longAgo}, "updatedAt" = ${longAgo} WHERE id = ${n.id}`;
    // Escrita hace años pero firmada hoy: la firma cuenta como actividad.
    await signNote(c.ctx.DOCTOR, n.id);
    const held = await mk("Reclamacion");
    await retractPhoto(c.ctx.DOCTOR, held.ph.id, "QUALITY");
    await db.clinicalPhoto.update({ where: { id: held.ph.id }, data: { deletedAt: longAgo } });
    await listRetractedPhotos(mdOwner(c), held.p.id, "CLAIM"); // bloqueo legal automático
    expect(await activeLegalHold(mdOwner(c), held.p.id)).not.toBeNull();

    const plan = await planPhotoDestruction(c.clinic.id, 20);
    expect(plan.photoIds).toEqual([idle.ph.id]);
    expect(plan.patients).toEqual([{ patientId: idle.p.id, photoIds: [idle.ph.id] }]);

    await expect(executePhotoDestruction(c.clinic.id, 20, "", plan.fingerprint)).rejects.toThrow(/quién/);
    await expect(executePhotoDestruction(c.clinic.id, 20, "Operador", "0000000000000000")).rejects.toThrow(/huella/);
    expect((await db.clinicalPhoto.findUniqueOrThrow({ where: { id: idle.ph.id } })).destroyedAt).toBeNull();

    const r = await executePhotoDestruction(c.clinic.id, 20, "Operador", plan.fingerprint);
    expect(r).toMatchObject({ destroyed: 1, removed: 1, pending: 0 });
    const row = await db.clinicalPhoto.findUniqueOrThrow({ where: { id: idle.ph.id } });
    expect(row.destroyedAt).not.toBeNull();
    expect(row.blobRemovedAt).not.toBeNull();
    expect(row.zone).toBeNull();
    expect(await db.clinicalPhoto.count({ where: { patient: { clinicId: c.clinic.id }, destroyedAt: { not: null } } })).toBe(1);
    expect(await listPhotos(c.ctx.DOCTOR, idle.p.id)).toHaveLength(0);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "photo.destroyed", entityId: idle.ph.id } });
    expect(log.detail).toMatchObject({ patientId: idle.p.id, operator: "Operador", retentionYears: 20 });
    // El inventario de la exportación deja constancia de la destrucción.
    const exp = await exportPatientData(mdOwner(c), idle.p.id);
    expect(exp.photos![0].destroyedAt).not.toBeNull();
    expect(exp.photoFiles).toHaveLength(0);

    // Levantado el bloqueo (y sin otra actividad), la paciente de la reclamación entra en la lista.
    await expect(releaseLegalHold(c.ctx.DOCTOR, held.p.id)).rejects.toThrow(/Solo dirección/);
    await releaseLegalHold(c.ctx.OWNER, held.p.id);
    expect((await planPhotoDestruction(c.clinic.id, 20)).photoIds).toEqual([held.ph.id]);
  });
});
