import sharp from "sharp";
import type { PhotoKind } from "@prisma/client";
import { db } from "@/lib/db";
import { audit, auditSystem } from "@/lib/audit";
import { decryptOpt, encryptOpt, sha256 } from "@/lib/crypto";
import { assertCan, isPhysician } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { getDecrypted, isStorageUnavailable, newStorageKey, putEncrypted, removeBlob } from "@/lib/storage";
import type { Ctx } from "@/lib/context";
import { safeErrorSummary } from "@/lib/safe-error";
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
  assertCan(ctx, "clinical.edit");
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
    // sin registro en la base de datos no puede quedar un fichero huérfano; si el almacén tampoco
    // responde, el fichero (cifrado y sin nombre) queda huérfano y se avisa para limpiarlo.
    await removeBlob(storageKey).catch((err) =>
      console.error(`[ALERTA] Fichero huérfano ${storageKey}: no se pudo borrar tras fallar el registro`, safeErrorSummary(err)));
    throw e;
  }
  await audit(ctx, "photo.upload", "ClinicalPhoto", photo.id, { patientId: input.patientId, kind: input.kind });
  return photo;
}


export async function listPhotos(ctx: Ctx, patientId: string) {
  assertCan(ctx, "clinical.view");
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
  assertCan(ctx, "clinical.view");
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, destroyedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  const data = await verifiedBytes(ctx, p);
  await audit(ctx, "photo.view", "ClinicalPhoto", p.id, { patientId: p.patientId });
  return { data, mime: p.mime };
}

/** Motivos de retirada (lista cerrada: no hay texto libre en ningún sitio). */
export const RETRACT_REASONS = {
  WRONG_PATIENT: "Es de otra paciente",
  DUPLICATE: "Foto duplicada",
  QUALITY: "No sirve (desenfocada, mal encuadre)",
  OTHER: "Otro motivo",
} as const;
export type RetractReason = keyof typeof RETRACT_REASONS;

/**
 * Retirar una foto: deja de mostrarse, pero se conserva (deber de documentación) y queda registrado.
 * Una foto de OTRA paciente (WRONG_PATIENT) queda en cuarentena: nunca se entrega a esta paciente.
 */
export async function retractPhoto(ctx: Ctx, photoId: string, reason: string) {
  assertCan(ctx, "clinical.edit");
  if (!Object.hasOwn(RETRACT_REASONS, reason)) throw new BusinessError("Indica por qué se retira la foto");
  const p = await db.clinicalPhoto.findFirst({ where: { id: photoId, deletedAt: null, patient: { clinicId: ctx.clinicId } } });
  if (!p) throw new NotFoundError("Foto");
  await db.clinicalPhoto.update({ where: { id: photoId }, data: { deletedAt: new Date(), retractReason: reason } });
  await audit(ctx, "photo.retract", "ClinicalPhoto", photoId, { patientId: p.patientId, reason });
}

/** Descifra y comprueba la huella. Un fallo es señal de manipulación o daño: se registra y se avisa. */
async function verifiedBytes(ctx: Ctx, p: { id: string; patientId: string; storageKey: string; sha256: string }) {
  try {
    const data = await getDecrypted(p.storageKey);
    if (sha256(data) !== p.sha256) throw new Error("huella distinta");
    return data;
  } catch (e) {
    // Si el almacén no responde no es un problema de integridad: se dice tal cual y no se alarma.
    if (isStorageUnavailable(e)) throw e;
    await audit(ctx, "photo.integrity_failed", "ClinicalPhoto", p.id, { patientId: p.patientId });
    console.error(`[ALERTA] Foto ${p.id}: falla la comprobación de integridad`, safeErrorSummary(e));
    throw new BusinessError("La foto no se puede mostrar: no supera la comprobación de integridad. Avisa a soporte.");
  }
}

const toDataUrl = (data: Buffer, mime: string) => `data:${mime};base64,${data.toString("base64")}`;

/** Quién puede exportar los datos de una paciente y ver fotos retiradas. */
/** Fotos retiradas y exportación de imágenes: solo médicos (incluida dirección con GLN; secreto médico). */
const canSeeRetracted = (ctx: Ctx) => isPhysician(ctx);

/**
 * Derecho de acceso (nLPD art. 25): las imágenes de la paciente para entregárselas con el resto de sus
 * datos. Solo un médico (o dirección con GLN). Las retiradas van incluidas (y queda photo.view_retracted), salvo
 * las que son de OTRA paciente, que nunca se entregan.
 */
export async function exportPhotoFiles(ctx: Ctx, patientId: string) {
  const list = await exportPhotoList(ctx, patientId);
  const out = [];
  for (const p of list) {
    const { load, fileName, ...meta } = p;
    void fileName;
    out.push({ ...meta, image: toDataUrl(await load(), "image/jpeg") });
  }
  return out;
}

/**
 * Lo mismo, pero sin cargar ninguna imagen: cada foto trae `load()` para leerla (y comprobar su huella)
 * justo cuando se va a escribir. Lo usa la exportación en ZIP del worker: memoria constante, tenga
 * la paciente 5 fotos o 5000.
 */
export async function exportPhotoList(ctx: Ctx, patientId: string) {
  if (!canSeeRetracted(ctx)) throw new BusinessError("Solo un médico puede exportar los datos de salud de una paciente");
  await assertPatient(ctx, patientId);
  const rows = await db.clinicalPhoto.findMany({
    where: { patientId, destroyedAt: null, OR: [{ retractReason: null }, { retractReason: { not: "WRONG_PATIENT" } }] },
    orderBy: { takenAt: "asc" },
    select: { id: true, patientId: true, kind: true, takenAt: true, zone: true, deletedAt: true, sha256: true, storageKey: true, mime: true },
  });
  const retracted = rows.filter((r) => r.deletedAt).map((r) => r.id);
  if (retracted.length) await audit(ctx, "photo.view_retracted", "Patient", patientId, { reason: "PATIENT_REQUEST", photos: retracted });
  await audit(ctx, "photo.export", "Patient", patientId, { count: rows.length });
  return rows.map((r, i) => ({
    id: r.id, kind: r.kind, takenAt: r.takenAt, zone: decryptOpt(r.zone), retractedAt: r.deletedAt, sha256: r.sha256,
    fileName: `${String(i + 1).padStart(4, "0")}-${r.takenAt.toISOString().slice(0, 10)}-${r.kind.toLowerCase()}.jpg`,
    load: () => verifiedBytes(ctx, r),
  }));
}

/** Motivos posibles (lista cerrada: el registro de accesos no guarda texto libre). */
export const RETRACTED_ACCESS_REASONS = {
  PATIENT_REQUEST: "Solicitud de la paciente",
  AUTHORITY: "Requerimiento judicial o de una autoridad",
  CLAIM: "Reclamación o seguro de responsabilidad",
  CORRECTION: "Comprobar o corregir la retirada",
} as const;
export type RetractedAccessReason = keyof typeof RETRACTED_ACCESS_REASONS;

/** Solo un médico (o dirección con GLN); cualquier otro intento queda registrado. */
export async function assertRetractedViewer(ctx: Ctx, patientId: string) {
  await assertPatient(ctx, patientId);
  if (!canSeeRetracted(ctx)) {
    await audit(ctx, "photo.view_retracted_denied", "Patient", patientId);
    throw new BusinessError("Solo un médico puede consultar fotos retiradas");
  }
}

/** Fotos retiradas de una paciente: solo médico (o dirección con GLN), con motivo, y cada consulta queda registrada. */
export async function listRetractedPhotos(ctx: Ctx, patientId: string, reason: string) {
  await assertRetractedViewer(ctx, patientId);
  if (!Object.hasOwn(RETRACTED_ACCESS_REASONS, reason)) throw new BusinessError("Indica el motivo de la consulta");
  // Reclamación o autoridad: bloqueo legal automático, nada de esta paciente se destruye mientras dure.
  if (reason === "CLAIM" || reason === "AUTHORITY") await placeLegalHold(ctx, patientId, reason);
  // Las fotos de otra paciente solo se ven para corregir la retirada.
  const rows = await db.clinicalPhoto.findMany({
    where: {
      patientId, deletedAt: { not: null }, destroyedAt: null,
      ...(reason !== "CORRECTION" && { OR: [{ retractReason: null }, { retractReason: { not: "WRONG_PATIENT" } }] }),
    },
    orderBy: { takenAt: "asc" },
  });
  await audit(ctx, "photo.view_retracted", "Patient", patientId, { reason, photos: rows.map((r) => r.id) });
  const out = [];
  for (const r of rows) {
    out.push({
      id: r.id, kind: r.kind, takenAt: r.takenAt, retractedAt: r.deletedAt!, zone: decryptOpt(r.zone), note: decryptOpt(r.note),
      retractReason: (r.retractReason ?? "OTHER") as RetractReason,
      image: toDataUrl(await verifiedBytes(ctx, r), r.mime),
    });
  }
  return out;
}

// ---------- Bloqueo legal y fin de conservación ----------

export async function placeLegalHold(ctx: Ctx, patientId: string, reason: "CLAIM" | "AUTHORITY") {
  await assertPatient(ctx, patientId);
  const active = await db.clinicalHold.findFirst({ where: { patientId, releasedAt: null } });
  if (active) return active;
  let h;
  try {
    h = await db.clinicalHold.create({ data: { patientId, reason, createdById: ctx.userId } });
  } catch (e) {
    // Dos consultas a la vez: la base de datos solo admite un bloqueo activo por paciente.
    const existing = await db.clinicalHold.findFirst({ where: { patientId, releasedAt: null } });
    if (existing) return existing;
    throw e;
  }
  await audit(ctx, "hold.place", "Patient", patientId, { reason });
  return h;
}

export async function activeLegalHold(ctx: Ctx, patientId: string) {
  await assertPatient(ctx, patientId);
  return db.clinicalHold.findFirst({ where: { patientId, releasedAt: null } });
}

/**
 * Solo dirección levanta un bloqueo legal (cuando se cierra la reclamación o el requerimiento), sea o no médica:
 * no muestra ningún dato de salud. Se hace desde la ficha de la paciente.
 */
export async function releaseLegalHold(ctx: Ctx, patientId: string) {
  if (ctx.role !== "OWNER") throw new BusinessError("Solo dirección puede levantar un bloqueo legal");
  await assertPatient(ctx, patientId);
  const { count } = await db.clinicalHold.updateMany({ where: { patientId, releasedAt: null }, data: { releasedAt: new Date(), releasedById: ctx.userId } });
  if (count) await audit(ctx, "hold.release", "Patient", patientId);
}

/** Pacientes con actividad clínica desde `since` (o con bloqueo legal activo): NO se destruye nada suyo. */
export async function patientsWithClinicalActivitySince(clinicId: string, since: Date): Promise<string[]> {
  const inClinic = { clinicId };
  const [notes, injections, photos, consents, holds, voids] = await Promise.all([
    db.clinicalNote.findMany({ where: { patient: inClinic, OR: [{ createdAt: { gte: since } }, { updatedAt: { gte: since } }, { signedAt: { gte: since } }] }, select: { patientId: true } }),
    db.injectionRecord.findMany({ where: { patient: inClinic, createdAt: { gte: since } }, select: { patientId: true } }),
    db.clinicalPhoto.findMany({ where: { patient: inClinic, OR: [{ takenAt: { gte: since } }, { deletedAt: { gte: since } }] }, select: { patientId: true } }),
    db.consent.findMany({ where: { patient: inClinic, OR: [{ signedAt: { gte: since } }, { revokedAt: { gte: since } }] }, select: { patientId: true } }),
    db.clinicalHold.findMany({ where: { patient: inClinic, releasedAt: null }, select: { patientId: true } }),
    // C7 (F14): una corrección o anulación de una inyección también cuenta para el plazo de conservación.
    db.injectionVoid.findMany({ where: { clinicId, createdAt: { gte: since } }, select: { injection: { select: { patientId: true } } } }),
  ]);
  return [...new Set([...notes, ...injections, ...photos, ...consents, ...holds, ...voids.map((v) => v.injection)].map((r) => r.patientId))];
}

/** Fotos aún no destruidas de las pacientes de la clínica que NO están en `protectedPatientIds`. */
export async function photosEligibleForDestruction(clinicId: string, protectedPatientIds: string[]) {
  return db.clinicalPhoto.findMany({
    where: { destroyedAt: null, patientId: { notIn: protectedPatientIds }, patient: { clinicId } },
    select: { id: true, patientId: true, takenAt: true },
    orderBy: [{ patientId: "asc" }, { id: "asc" }],
  });
}

/**
 * Destruye las fotos indicadas (ya revisadas y confirmadas por privacy.executePhotoDestruction).
 * Marca y registra en una misma transacción; después borra el fichero. Si el borrado falla, se
 * reintenta en la siguiente ejecución (blobRemovedAt sigue vacío).
 */
export async function destroyPhotos(clinicId: string, photoIds: string[], detail: { operator: string; retentionYears: number }) {
  for (const id of photoIds) {
    const p = await db.clinicalPhoto.findFirst({ where: { id, destroyedAt: null, patient: { clinicId } } });
    if (!p) continue;
    await db.$transaction(async (tx) => {
      await tx.clinicalPhoto.update({ where: { id }, data: { destroyedAt: new Date(), zone: null, note: null } });
      await auditSystem(clinicId, "photo.destroyed", "ClinicalPhoto", id, { patientId: p.patientId, ...detail }, tx);
    });
  }
  return retryBlobRemoval(clinicId);
}

/** Borra del almacén los ficheros de fotos ya destruidas que aún no se han borrado. */
export async function retryBlobRemoval(clinicId: string) {
  const pending = await db.clinicalPhoto.findMany({ where: { destroyedAt: { not: null }, blobRemovedAt: null, patient: { clinicId } }, select: { id: true, storageKey: true } });
  let removed = 0;
  for (const p of pending) {
    try {
      await removeBlob(p.storageKey);
      await db.clinicalPhoto.update({ where: { id: p.id }, data: { blobRemovedAt: new Date() } });
      removed++;
    } catch (e) {
      console.error(`[ALERTA] No se pudo borrar el fichero de la foto destruida ${p.id}`, safeErrorSummary(e));
    }
  }
  return { removed, pending: pending.length - removed };
}
