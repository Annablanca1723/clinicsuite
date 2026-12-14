// Exportación de los datos de una paciente (derecho de acceso, nLPD art. 25) en SEGUNDO PLANO.
// La pantalla solo encola la petición; el worker prepara un ZIP (datos.json + fotos/…) en flujo, lo
// cifra mientras lo escribe y lo sube al almacén. Así una exportación de 500 MB no toca la memoria
// del servidor web (auditoría de estabilidad, P0-6 y R7). El fichero caduca a los 7 días.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import yazl from "yazl";
import type { Ctx } from "@/lib/context";
import { audit, auditSystem } from "@/lib/audit";
import { db } from "@/lib/db";
import { violatedConstraint } from "@/lib/db-errors";
import { safeErrorSummary } from "@/lib/safe-error";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { defineQueue, enqueue, exponential, openJobPayloadValues, PermanentJobError } from "@/lib/jobs";
import { can } from "@/lib/rbac";
import { blobStore } from "@/lib/storage";
import { decryptStream, encryptStream } from "@/lib/stream-crypto";
import { ctxForBackgroundUser } from "@/lib/users";
import * as patients from "@/modules/patients";
import { exportPatientDataLazy } from "./index";
import { readableExportHtml } from "./readable";
import { clinicDisplayName } from "@/lib/clinic";

export const EXPORT_TTL_DAYS = 7;

export const exportQueue = defineQueue({
  name: "privacy.export",
  timeoutMs: 20 * 60_000,
  maxAttempts: 3,
  backoffMs: exponential(60_000, 15 * 60_000),
  // Auditoría P0-6: como mucho 2 exportaciones a la vez en total y 1 por clínica.
  concurrency: 2,
  perClinic: 1,
  // Sin .strict(): un worker anterior tiene que aceptar campos nuevos (ARQUITECTURA.md, compatibilidad).
  parse: (p: unknown) => z.object({ requestId: z.string().min(1).max(64) }).parse(p),
  example: { requestId: "ejemplo" },
});

const deniedMessage = (ctx: Ctx) => ctx.edition === "MEDICAL"
  ? "Solo un médico (o dirección con GLN) puede exportar los datos de una paciente"
  : "Solo dirección puede exportar los datos de una clienta";

/** Pide una exportación. Devuelve al instante; el worker la prepara. */
export async function requestExport(ctx: Ctx, patientId: string) {
  if (!can(ctx, "privacy.export")) {
    await audit(ctx, "patient.export_denied", "Patient", patientId);
    throw new BusinessError(deniedMessage(ctx));
  }
  await patients.getPatient(ctx, patientId); // existe y es de esta clínica
  try {
    return await db.$transaction(async (tx) => {
      const req = await tx.exportRequest.create({ data: { clinicId: ctx.clinicId, patientId, requestedById: ctx.userId } });
      await enqueue(exportQueue, { requestId: req.id }, { clinicId: ctx.clinicId, dedupeKey: req.id }, tx);
      await audit(ctx, "patient.export_requested", "Patient", patientId, { requestId: req.id }, tx);
      return req;
    });
  } catch (e) {
    // Índice único parcial ExportRequest_one_open_per_clinic (Prisma lo da como P2002 sobre clinicId).
    const p2002 = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
    if (violatedConstraint(e) === "ExportRequest_one_open_per_clinic" || p2002) {
      throw new BusinessError("Ya se está preparando otra exportación en esta clínica. Espera unos minutos y vuelve a intentarlo.");
    }
    throw e;
  }
}

/** Exportaciones de una paciente (las últimas 20), para la pantalla. */
export async function listExports(ctx: Ctx, patientId: string) {
  if (!can(ctx, "privacy.export")) throw new BusinessError(deniedMessage(ctx));
  await patients.getPatient(ctx, patientId);
  const rows = await db.exportRequest.findMany({
    where: { clinicId: ctx.clinicId, patientId },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, status: true, bytes: true, sha256: true, photoCount: true, error: true, createdAt: true, finishedAt: true, expiresAt: true },
  });
  return rows.map((r) => ({ ...r, bytes: r.bytes === null ? null : Number(r.bytes) }));
}

/** Abre una exportación lista para descargarla (descifrada en flujo). Cada descarga queda registrada. */
export async function openExport(ctx: Ctx, requestId: string) {
  if (!can(ctx, "privacy.export")) throw new BusinessError(deniedMessage(ctx));
  const r = await db.exportRequest.findFirst({ where: { id: requestId, clinicId: ctx.clinicId } });
  if (!r) throw new NotFoundError("Exportación");
  if (r.status !== "READY" || !r.storageKey || !r.expiresAt || r.expiresAt <= new Date()) {
    throw new BusinessError("Esta exportación ya no está disponible. Pide una nueva.");
  }
  const encrypted = await blobStore().getStream(r.storageKey);
  await audit(ctx, "patient.export_download", "Patient", r.patientId, { requestId: r.id });
  const plain = new PassThrough();
  pipeline(encrypted, decryptStream(), plain).catch((e) => {
    console.error(`[ALERTA] Exportación ${r.id}: la descarga falló a mitad`, safeErrorSummary(e));
  });
  return { stream: plain, fileName: `exportacion-${r.createdAt.toISOString().slice(0, 10)}-${r.id.slice(-6)}.zip`, bytes: Number(r.bytes) };
}

const safe = (x: string) => x.toLowerCase().replace(/[^a-z0-9-]/g, "");
/**
 * Un fichero por INTENTO (revisión PR 20, B1): un intento tardío nunca borra ni pisa el fichero de otro.
 * Solo el intento que consigue marcar la petición como lista se queda; el resto borra lo suyo.
 */
const storageKeyFor = (r: { clinicId: string; id: string }, attemptTag: string) => `${r.clinicId}/exports/${safe(r.id)}/${safe(attemptTag)}`;

/** Lo ejecuta el worker. Se puede repetir sin efectos dobles (misma clave de fichero; si ya está lista, no hace nada). */
export async function runExport(requestId: string, signal: AbortSignal, attemptTag = "manual") {
  const r = await db.exportRequest.findUnique({ where: { id: requestId } });
  if (!r) throw new PermanentJobError("La petición de exportación no existe");
  if (r.status === "READY" || r.status === "EXPIRED" || r.status === "FAILED") return;
  const ctx = await ctxForBackgroundUser(r.requestedById, r.clinicId);
  if (!ctx || !can(ctx, "privacy.export")) {
    await markFailed(r.id, "Quien la pidió ya no tiene permiso para exportar.");
    throw new PermanentJobError("Quien pidió la exportación ya no tiene permiso");
  }
  await db.exportRequest.updateMany({ where: { id: r.id, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "RUNNING" } });

  const dir = await mkdtemp(path.join(tmpdir(), "exportacion-"));
  const file = path.join(dir, "zip.csf2");
  try {
    const data = await exportPatientDataLazy(ctx, r.patientId);
    const photos = data.photoFiles ?? [];
    const zip = new yazl.ZipFile();
    const json = { ...data, photoFiles: data.photoFiles && photos.map((p) => ({ id: p.id, kind: p.kind, takenAt: p.takenAt, zone: p.zone, retractedAt: p.retractedAt, sha256: p.sha256, file: `fotos/${p.fileName}` })) };
    const jsonText = JSON.stringify(json, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
    zip.addBuffer(Buffer.from(jsonText), "datos.json");
    // Lo mismo, legible con doble clic (ronda de pruebas 31). Se genera de la MISMA cadena que datos.json (revisión
    // PR 36, O1): solo datos planos (sin Decimal, Date ni prototipos), y los dos ficheros dicen exactamente lo mismo.
    zip.addBuffer(Buffer.from(readableExportHtml(JSON.parse(jsonText) as Record<string, unknown>, await clinicDisplayName(r.clinicId), ctx.edition)), "LEEME-datos.html");
    for (const p of photos) {
      // La foto se lee del almacén solo cuando el ZIP llega a ella: una a una, memoria constante.
      const source = Readable.from((async function* () {
        if (signal.aborted) throw signal.reason;
        yield await p.load();
      })());
      // yazl no pasa los errores de una entrada al ZIP: sin esto, una foto ilegible (almacén caído,
      // huella distinta) dejaría la exportación colgada hasta el tiempo máximo (lo reproduce una prueba).
      source.once("error", (e) => (zip.outputStream as unknown as Readable).destroy(e));
      zip.addReadStream(source, `fotos/${p.fileName}`, { compress: false, mtime: p.takenAt });
    }
    zip.end();

    const hash = createHash("sha256");
    let plainBytes = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _e, cb) { hash.update(chunk); plainBytes += chunk.length; cb(null, chunk); },
    });
    await pipeline(zip.outputStream, tap, encryptStream(), createWriteStream(file, { mode: 0o600 }), { signal });

    const key = storageKeyFor(r, attemptTag);
    const store = blobStore();
    await store.putFile(key, file, signal);
    signal.throwIfAborted();
    const sha256 = hash.digest("hex");
    const expiresAt = new Date(Date.now() + EXPORT_TTL_DAYS * 86_400_000);
    const encryptedBytes = (await stat(file)).size;
    // Solo se marca lista si nadie lo ha hecho antes: la huella y el fichero son siempre del mismo intento.
    const won = await db.$transaction(async (tx) => {
      const n = await tx.exportRequest.updateMany({
        where: { id: r.id, status: "RUNNING" },
        data: { status: "READY", storageKey: key, bytes: BigInt(plainBytes), sha256, photoCount: photos.length, finishedAt: new Date(), expiresAt, error: null },
      });
      if (n.count === 1) await auditSystem(r.clinicId, "patient.export_ready", "Patient", r.patientId, { requestId: r.id, bytes: plainBytes, photos: photos.length, encryptedBytes }, tx);
      return n.count === 1;
    });
    if (!won) {
      await store.remove(key).catch((e) => console.error(`[ALERTA] Exportación ${r.id}: no se pudo borrar el fichero de un intento sobrante`, safeErrorSummary(e)));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function markFailed(requestId: string, error: string) {
  await db.exportRequest.updateMany({
    where: { id: requestId, status: { in: ["PENDING", "RUNNING"] } },
    data: { status: "FAILED", error, finishedAt: new Date() },
  });
}

/** El worker la llama cuando la exportación agota los intentos. */
export async function exportGaveUp(requestId: string) {
  await markFailed(requestId, "No se pudo preparar la exportación. Vuelve a pedirla; si se repite, avisa a soporte.");
}

/**
 * Mantenimiento (cada pocos minutos en el worker):
 *  - borra los ficheros caducados (7 días) y los marca EXPIRED;
 *  - marca FAILED las peticiones cuyo trabajo se dio por perdido (p. ej. el worker murió en el último intento).
 */
export async function exportMaintenance(now = new Date()) {
  const expired = await db.exportRequest.findMany({ where: { status: "READY", expiresAt: { lte: now } }, select: { id: true, clinicId: true, patientId: true, storageKey: true } });
  let removed = 0;
  for (const r of expired) {
    try {
      if (r.storageKey) await blobStore().remove(r.storageKey);
      await db.exportRequest.update({ where: { id: r.id }, data: { status: "EXPIRED" } });
      await auditSystem(r.clinicId, "patient.export_expired", "Patient", r.patientId, { requestId: r.id });
      removed++;
    } catch (e) {
      console.error(`[ALERTA] No se pudo borrar la exportación caducada ${r.id}`, safeErrorSummary(e));
    }
  }
  const open = await openJobPayloadValues(exportQueue.name, "requestId");
  const stuck = await db.exportRequest.findMany({
    where: { status: { in: ["PENDING", "RUNNING"] }, createdAt: { lt: new Date(now.getTime() - 60_000) } },
    select: { id: true },
  });
  let orphaned = 0;
  for (const r of stuck) {
    if (open.has(r.id)) continue;
    await exportGaveUp(r.id);
    orphaned++;
  }
  return { expired: removed, orphaned };
}

