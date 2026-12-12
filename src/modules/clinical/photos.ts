import sharp from "sharp";
import type { PhotoKind } from "@prisma/client";
import { db } from "@/lib/db";
import { audit, auditSystem } from "@/lib/audit";
import { decryptOpt, encryptOpt, sha256 } from "@/lib/crypto";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { getDecrypted, newStorageKey, putEncrypted, removeBlob } from "@/lib/storage";
import type { Role } from "@prisma/client";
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
  const rows = await db.clinicalPhoto.findMany({ where: { patientId, deletedAt: null, destroyedAt: null }, orderBy: { takenAt: "desc" } });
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
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, destroyedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  const data = await verifiedBytes(ctx, p);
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

/** Descifra y comprueba la huella. Un fallo es señal de manipulación o daño: se registra y se avisa. */
async function verifiedBytes(ctx: Ctx, p: { id: string; patientId: string; storageKey: string; sha256: string }) {
  try {
    const data = await getDecrypted(p.storageKey);
    if (sha256(data) !== p.sha256) throw new Error("huella distinta");
    return data;
  } catch (e) {
    await audit(ctx, "photo.integrity_failed", "ClinicalPhoto", p.id, { patientId: p.patientId });
    console.error(`[ALERTA] Foto ${p.id}: falla la comprobación de integridad`, e instanceof Error ? e.message : e);
    throw new BusinessError("La foto no se puede mostrar: no supera la comprobación de integridad. Avisa a soporte.");
  }
}

const toDataUrl = (data: Buffer, mime: string) => `data:${mime};base64,${data.toString("base64")}`;

/**
 * Derecho de acceso (nLPD art. 25): las imágenes de la paciente, también las retiradas,
 * para entregárselas junto con el resto de sus datos. Queda registrado.
 */
export async function exportPhotoFiles(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  await assertPatient(ctx, patientId);
  const rows = await db.clinicalPhoto.findMany({ where: { patientId, destroyedAt: null }, orderBy: { takenAt: "asc" } });
  const out = [];
  for (const r of rows) {
    out.push({
      id: r.id, kind: r.kind, takenAt: r.takenAt, zone: decryptOpt(r.zone), retractedAt: r.deletedAt, sha256: r.sha256,
      image: toDataUrl(await verifiedBytes(ctx, r), r.mime),
    });
  }
  await audit(ctx, "photo.export", "Patient", patientId, { count: out.length });
  return out;
}

/** Quién puede consultar fotos retiradas (deber de documentación: tribunal, paciente, autoridad). */
const RETRACTED_VIEWERS: Role[] = ["OWNER", "DOCTOR"];

/** Motivos posibles (lista cerrada: el registro de accesos no guarda texto libre). */
export const RETRACTED_ACCESS_REASONS = {
  PATIENT_REQUEST: "Solicitud de la paciente",
  AUTHORITY: "Requerimiento judicial o de una autoridad",
  CLAIM: "Reclamación o seguro de responsabilidad",
  CORRECTION: "Comprobar o corregir la retirada",
} as const;
export type RetractedAccessReason = keyof typeof RETRACTED_ACCESS_REASONS;

/** Fotos retiradas de una paciente: solo dirección o médico, con motivo, y cada consulta queda registrada. */
export async function listRetractedPhotos(ctx: Ctx, patientId: string, reason: string) {
  if (!RETRACTED_VIEWERS.includes(ctx.role)) throw new BusinessError("Solo dirección o un médico pueden consultar fotos retiradas");
  if (!Object.hasOwn(RETRACTED_ACCESS_REASONS, reason)) throw new BusinessError("Indica el motivo de la consulta");
  await assertPatient(ctx, patientId);
  const rows = await db.clinicalPhoto.findMany({ where: { patientId, deletedAt: { not: null }, destroyedAt: null }, orderBy: { takenAt: "asc" } });
  await audit(ctx, "photo.view_retracted", "Patient", patientId, { reason, photos: rows.map((r) => r.id) });
  const out = [];
  for (const r of rows) {
    out.push({
      id: r.id, kind: r.kind, takenAt: r.takenAt, retractedAt: r.deletedAt!, zone: decryptOpt(r.zone), note: decryptOpt(r.note),
      image: toDataUrl(await verifiedBytes(ctx, r), r.mime),
    });
  }
  return out;
}

/**
 * Fin del plazo de conservación: destruye los ficheros de las pacientes sin ninguna anotación clínica
 * (nota, inyección, foto o consentimiento) en los últimos `retentionYears` años. Deja solo el rastro
 * (fecha de destrucción) y una entrada en el registro con el operador. Por defecto solo simula.
 * Se ejecuta desde scripts/conservacion.ts, nunca desde la web.
 */
export async function destroyExpiredPhotos(
  clinicId: string,
  opts: { retentionYears: number; operator: string; execute: boolean; now?: Date },
) {
  if (opts.retentionYears < 10) throw new BusinessError("El plazo de conservación no puede ser inferior a 10 años");
  if (opts.operator.trim().length < 3) throw new BusinessError("Indica quién ejecuta la destrucción");
  const cutoff = new Date(opts.now ?? new Date());
  cutoff.setFullYear(cutoff.getFullYear() - opts.retentionYears);
  const recent = { gte: cutoff };
  const candidates = await db.clinicalPhoto.findMany({
    where: {
      destroyedAt: null,
      patient: {
        clinicId,
        notes: { none: { createdAt: recent } },
        injections: { none: { createdAt: recent } },
        photos: { none: { takenAt: recent } },
        consents: { none: { signedAt: recent } },
      },
    },
    select: { id: true, patientId: true, storageKey: true },
  });
  if (!opts.execute) return { destroyed: 0, wouldDestroy: candidates.length };
  for (const c of candidates) {
    await db.clinicalPhoto.update({ where: { id: c.id }, data: { destroyedAt: new Date(), zone: null, note: null } });
    await removeBlob(c.storageKey);
    await auditSystem(clinicId, "photo.destroyed", "ClinicalPhoto", c.id, { patientId: c.patientId, operator: opts.operator.trim(), retentionYears: opts.retentionYears });
  }
  return { destroyed: candidates.length, wouldDestroy: candidates.length };
}
