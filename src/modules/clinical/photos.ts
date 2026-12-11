import sharp from "sharp";
import type { PhotoKind } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decryptOpt, encryptOpt, sha256 } from "@/lib/crypto";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { getDecrypted, newStorageKey, putEncrypted } from "@/lib/storage";
import type { Ctx } from "@/lib/context";
import { assertPatient } from "@/modules/patients";
import { assertAppointment } from "@/modules/scheduling";

export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const MAX_SIDE = 3000;

/**
 * Sube una foto clínica. Se vuelve a codificar como JPEG, lo que elimina los metadatos
 * (GPS, modelo del móvil, fecha original) y cualquier contenido escondido en el fichero.
 * Exige que el paciente haya aceptado las fotos clínicas.
 */
export async function uploadPhoto(
  ctx: Ctx,
  input: { patientId: string; kind: PhotoKind; file: Buffer; zone?: string | null; note?: string | null; appointmentId?: string | null },
) {
  assertCan(ctx.role, "clinical.edit");
  const patient = await assertPatient(ctx, input.patientId);
  if (!patient.photoConsent) throw new BusinessError("La paciente no ha dado su consentimiento para fotos clínicas");
  if (input.appointmentId) await assertAppointment(ctx, input.appointmentId, input.patientId);
  if (input.file.length === 0) throw new BusinessError("No se ha recibido ninguna foto");
  if (input.file.length > MAX_PHOTO_BYTES) throw new BusinessError("La foto supera 15 MB");

  let jpeg: Buffer, width: number, height: number;
  try {
    const out = await sharp(input.file, { limitInputPixels: 60_000_000 })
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
  const photo = await db.clinicalPhoto.create({
    data: {
      patientId: input.patientId, appointmentId: input.appointmentId || null, kind: input.kind,
      zone: input.zone?.trim() || null, note: encryptOpt(input.note?.trim() || null),
      storageKey, mime: "image/jpeg", bytes: jpeg.length, width, height, sha256: sha256(jpeg), uploadedById: ctx.userId,
    },
  });
  await audit(ctx, "photo.upload", "ClinicalPhoto", photo.id, { patientId: input.patientId, kind: input.kind });
  return photo;
}


export async function listPhotos(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  await assertPatient(ctx, patientId);
  const rows = await db.clinicalPhoto.findMany({ where: { patientId, deletedAt: null }, orderBy: { takenAt: "desc" } });
  // La clave del almacén no sale del módulo.
  return rows.map((r) => ({
    id: r.id, kind: r.kind, zone: r.zone, takenAt: r.takenAt, width: r.width, height: r.height,
    appointmentId: r.appointmentId, note: decryptOpt(r.note),
  }));
}

/** Devuelve la imagen descifrada para mostrarla; cada visualización queda en el registro de accesos. */
export async function readPhoto(ctx: Ctx, photoId: string) {
  assertCan(ctx.role, "clinical.view");
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  const data = await getDecrypted(p.storageKey);
  if (sha256(data) !== p.sha256) throw new Error("La foto no supera la comprobación de integridad");
  await audit(ctx, "photo.view", "ClinicalPhoto", p.id, { patientId: p.patientId });
  return { data, mime: p.mime };
}

/** Retirar una foto equivocada: deja de mostrarse, pero se conserva (deber de documentación) y queda registrado. */
export async function retractPhoto(ctx: Ctx, photoId: string, reason: string) {
  assertCan(ctx.role, "clinical.edit");
  if (!reason.trim()) throw new BusinessError("Indica por qué se retira la foto");
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  await db.clinicalPhoto.update({ where: { id: photoId }, data: { deletedAt: new Date() } });
  await audit(ctx, "photo.retract", "ClinicalPhoto", photoId, { reason });
}
