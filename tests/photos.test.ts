import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { listPhotos, readPhoto, retractPhoto, uploadPhoto } from "@/modules/clinical";
import { exportPatientData } from "@/modules/privacy";
import { makeClinic } from "./helpers";

process.env.STORAGE_DIR = path.join(process.cwd(), "storage-test");

/** JPEG de prueba con metadatos (incluida una «ubicación» en EXIF) que deben desaparecer. */
async function sampleJpeg() {
  return sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 150, b: 130 } } })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Copyright: "Calle Secreta 1, Zúrich", Make: "MiMovil" } } })
    .toBuffer();
}

describe("fotos clínicas", () => {
  it("exige consentimiento de fotos", async () => {
    const c = await makeClinic();
    await expect(uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file: await sampleJpeg() })).rejects.toThrow(/consentimiento/);
  });

  it("se guarda cifrada, sin metadatos, y solo la ve personal clínico", async () => {
    const c = await makeClinic();
    await db.patient.update({ where: { id: c.patient.id }, data: { photoConsent: true } });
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
    await db.patient.update({ where: { id: a.patient.id }, data: { photoConsent: true } });
    const ph = await uploadPhoto(a.ctx.DOCTOR, { patientId: a.patient.id, kind: "AFTER", file: await sampleJpeg() });
    await expect(readPhoto(b.ctx.DOCTOR, ph.id)).rejects.toThrow(/no encontrad/);

    await expect(retractPhoto(a.ctx.DOCTOR, ph.id, "")).rejects.toThrow(/motivo|Indica/);
    await retractPhoto(a.ctx.DOCTOR, ph.id, "Paciente equivocada");
    expect(await listPhotos(a.ctx.DOCTOR, a.patient.id)).toHaveLength(0);
    expect(await db.clinicalPhoto.count({ where: { id: ph.id } })).toBe(1);
    const exp = await exportPatientData(a.ctx.DOCTOR, a.patient.id);
    expect(exp.photos[0].retractedAt).not.toBeNull();
  });

  it("rechaza ficheros que no son imágenes", async () => {
    const c = await makeClinic();
    await db.patient.update({ where: { id: c.patient.id }, data: { photoConsent: true } });
    await expect(uploadPhoto(c.ctx.DOCTOR, { patientId: c.patient.id, kind: "BEFORE", file: Buffer.from("%PDF-1.4 no soy foto") })).rejects.toThrow(/imagen válida/);
  });
});
