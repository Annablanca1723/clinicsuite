import sharp from "sharp";
import type { PhotoKind } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decryptOpt, encryptOpt, sha256 } from "@/lib/crypto";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { getDecrypted, newStorageKey, putEncrypted, removeBlob } from "@/lib/storage";
import type { Ctx } from "@/lib/context";
import { assertPatient } from "@/modules/patients";
import { assertAppointment } from "@/modules/scheduling";

export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const MAX_SIDE = 3000;
/** 50 megapíxeles: caben las fotos de móviles de 48 MP y se evita agotar la memoria. */
const MAX_INPUT_PIXELS = 50_000_000;
sharp.concurrency(1); // una imagen cada vez por proceso: memoria acotada aunque suban varias a la vez

/**
 * ¿Puede hacerse fotos clínicas a esta paciente? Solo si ha FIRMADO (y no revocado) un consentimiento
 * de una plantilla de tipo «fotos clínicas». No hay casilla que lo active a mano.
 */
export async function hasPhotoConsent(ctx: Ctx, patientId: string) {
  await assertPatient(ctx, patientId);
  const n = await db.consent.count({ where: { patientId, revokedAt: null, signatureData: { not: null }, template: { kind: "PHOTOS", clinicId: ctx.clinicId } } });
  return n > 0;
}

/**
 * Sube una foto clínica. Se vuelve a codificar como JPEG, lo que elimina los metadatos
 * (GPS, modelo del móvil, fecha original) y cualquier contenido escondido en el fichero.
 * Exige el consentimiento de fotos firmado (hasPhotoConsent).
 */
export async function uploadPhoto(
  ctx: Ctx,
  input: { patientId: string; kind: PhotoKind; file: Buffer; zone?: string | null; note?: string | null; appointmentId?: string | null },
) {
  assertCan(ctx.role, "clinical.edit");
  if (!(await hasPhotoConsent(ctx, input.patientId))) {
    throw new BusinessError("Falta el consentimiento firmado para fotos clínicas");
  }
  if (input.appointmentId) await assertAppointment(ctx, input.appointmentId, input.patientId);
  if (input.file.length === 0) throw new BusinessError("No se ha recibido ninguna foto");
  if (input.file.length > MAX_PHOTO_BYTES) throw new BusinessError("La foto supera 15 MB");

  let jpeg: Buffer, width: number, height: number;
  try {
    const out = await sharp(input.file, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate() // aplica la orientación EXIF antes de quitarla
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 88 })
      .toBuffer({ resolveWithObject: true });
    jpeg = out.data; width = out.info.width; height = out.info.height;
  } catch {
    throw new BusinessError("El fichero no es una imagen válida (JPEG, PNG o WebP)");
  }

  const storageKey = newStorageKey(ctx.clinicId, "photos");
  await putEncrypted(storageKey, jpeg);
  let photo;
  try {
    photo = await db.clinicalPhoto.create({
      data: {
        patientId: input.patientId, appointmentId: input.appointmentId || null, kind: input.kind,
        zone: encryptOpt(input.zone?.trim() || null), note: encryptOpt(input.note?.trim() || null),
        storageKey, mime: "image/jpeg", bytes: jpeg.length, width, height, sha256: sha256(jpeg), uploadedById: ctx.userId,
      },
    });
  } catch (e) {
    await removeBlob(storageKey); // sin registro en la base de datos no puede quedar un fichero huérfano
    throw e;
  }
  await audit(ctx, "photo.upload", "ClinicalPhoto", photo.id, { patientId: input.patientId, kind: input.kind });
  return photo;
}


export async function listPhotos(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  await assertPatient(ctx, patientId);
  const rows = await db.clinicalPhoto.findMany({ where: { patientId, deletedAt: null }, orderBy: { takenAt: "desc" } });
  await audit(ctx, "photo.list", "Patient", patientId, { count: rows.length });
  // La clave del almacén no sale del módulo.
  return rows.map((r) => ({
    id: r.id, kind: r.kind, zone: decryptOpt(r.zone), takenAt: r.takenAt, width: r.width, height: r.height,
    appointmentId: r.appointmentId, note: decryptOpt(r.note),
  }));
}

/** Devuelve la imagen descifrada para mostrarla; cada visualización queda en el registro de accesos. */
export async function readPhoto(ctx: Ctx, photoId: string) {
  assertCan(ctx.role, "clinical.view");
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  let data: Buffer;
  try {
    data = await getDecrypted(p.storageKey);
    if (sha256(data) !== p.sha256) throw new Error("huella distinta");
  } catch (e) {
    // Señal de manipulación o daño del almacén: queda registrado y se avisa en los registros del servidor.
    await audit(ctx, "photo.integrity_failed", "ClinicalPhoto", p.id, { patientId: p.patientId });
    console.error(`[ALERTA] Foto ${p.id}: falla la comprobación de integridad`, e instanceof Error ? e.message : e);
    throw new BusinessError("La foto no se puede mostrar: no supera la comprobación de integridad. Avisa a soporte.");
  }
  await audit(ctx, "photo.view", "ClinicalPhoto", p.id, { patientId: p.patientId });
  return { data, mime: p.mime };
}

/** Retirar una foto equivocada: deja de mostrarse, pero se conserva (deber de documentación) y queda registrado. */
export async function retractPhoto(ctx: Ctx, photoId: string, reason: string) {
  assertCan(ctx.role, "clinical.edit");
  if (!reason.trim()) throw new BusinessError("Indica por qué se retira la foto");
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  await db.clinicalPhoto.update({ where: { id: photoId }, data: { deletedAt: new Date(), retractReason: encryptOpt(reason.trim()) } });
  await audit(ctx, "photo.retract", "ClinicalPhoto", photoId, { patientId: p.patientId, hasReason: true });
}
