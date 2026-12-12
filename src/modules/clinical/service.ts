import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decrypt, decryptOpt, encrypt, encryptOpt, sha256 } from "@/lib/crypto";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { publish } from "@/lib/events";
import type { Ctx } from "@/lib/context";
import { assertPatient, clinicalWarnings } from "@/modules/patients";
import { assertAppointment } from "@/modules/scheduling";
import { consumeForInjection, lotProductId } from "@/modules/inventory";

// ---------- Historia clínica ----------

export async function getClinicalRecord(ctx: Ctx, patientId: string) {
  assertCan(ctx, "clinical.view");
  await assertPatient(ctx, patientId);
  const [notes, injections, consents] = await Promise.all([
    db.clinicalNote.findMany({
      where: { patientId },
      include: { author: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.injectionRecord.findMany({
      where: { patientId },
      include: { lot: { include: { product: true } }, practitioner: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.consent.findMany({ where: { patientId }, include: { template: true }, orderBy: { signedAt: "desc" } }),
  ]);
  await audit(ctx, "clinical.view", "Patient", patientId);
  return {
    notes: notes.map((n) => ({ ...n, body: decrypt(n.body) })),
    injections: injections.map((i) => ({ ...i, zone: decrypt(i.zone) })),
    consents: consents.map(({ signatureData, ...c }) => ({ ...c, hasSignature: !!signatureData })),
  };
}

export async function createNote(ctx: Ctx, patientId: string, body: string, appointmentId?: string | null) {
  assertCan(ctx, "clinical.edit");
  await assertPatient(ctx, patientId);
  if (!body.trim()) throw new BusinessError("La nota está vacía");
  if (appointmentId) await assertAppointment(ctx, appointmentId, patientId);
  const n = await db.clinicalNote.create({
    data: { patientId, appointmentId: appointmentId || null, authorId: ctx.userId, body: encrypt(body) },
  });
  await audit(ctx, "note.create", "ClinicalNote", n.id, { patientId });
  return n;
}

async function ownUnsignedNote(ctx: Ctx, noteId: string) {
  const n = await db.clinicalNote.findFirst({ where: { id: noteId, patient: { clinicId: ctx.clinicId } } });
  if (!n) throw new NotFoundError("Nota");
  if (n.signedAt) throw new BusinessError("La nota está firmada y no se puede cambiar");
  if (n.authorId !== ctx.userId) throw new BusinessError("Solo el autor puede modificar o firmar su nota");
  return n;
}

export async function updateNote(ctx: Ctx, noteId: string, body: string) {
  assertCan(ctx, "clinical.edit");
  await ownUnsignedNote(ctx, noteId);
  await db.clinicalNote.update({ where: { id: noteId }, data: { body: encrypt(body) } });
  await audit(ctx, "note.update", "ClinicalNote", noteId);
}

/** Firmar bloquea la nota para siempre (además lo impide un trigger en la base de datos). */
export async function signNote(ctx: Ctx, noteId: string) {
  assertCan(ctx, "clinical.sign");
  await ownUnsignedNote(ctx, noteId);
  const n = await db.clinicalNote.update({ where: { id: noteId }, data: { signedAt: new Date() } });
  await audit(ctx, "note.sign", "ClinicalNote", noteId);
  return n;
}

// ---------- Consentimientos ----------

export async function listConsentTemplates(ctx: Ctx) {
  assertCan(ctx, "consent.collect");
  return db.consentTemplate.findMany({ where: { clinicId: ctx.clinicId, active: true }, orderBy: { title: "asc" } });
}

export async function collectConsent(
  ctx: Ctx,
  input: { patientId: string; templateId: string; signedByName: string; signatureData?: string | null },
) {
  assertCan(ctx, "consent.collect");
  await assertPatient(ctx, input.patientId);
  const t = await db.consentTemplate.findFirst({ where: { id: input.templateId, clinicId: ctx.clinicId, active: true } });
  if (!t) throw new NotFoundError("Plantilla de consentimiento");
  if (!input.signedByName.trim()) throw new BusinessError("Falta el nombre de quien firma");
  // Todo consentimiento necesita prueba de la firma: trazo de la paciente en la tablet (también lo exige la base de datos).
  if (!input.signatureData?.startsWith("data:image/")) {
    throw new BusinessError("Falta la firma de la paciente en la tablet");
  }
  const text = `${t.title} (v${t.version})\n\n${t.body}`;
  const c = await db.consent.create({
    data: {
      patientId: input.patientId,
      templateId: t.id,
      textSnapshot: text,
      textSha256: sha256(text),
      signedByName: input.signedByName.trim(),
      signatureData: encryptOpt(input.signatureData),
      witnessUserId: ctx.userId,
    },
  });
  await audit(ctx, "consent.sign", "Consent", c.id, { patientId: input.patientId, templateId: t.id, sha256: c.textSha256 });
  return c;
}

export async function revokeConsent(ctx: Ctx, consentId: string) {
  assertCan(ctx, "consent.collect");
  const c = await db.consent.findFirst({ where: { id: consentId, patient: { clinicId: ctx.clinicId } } });
  if (!c) throw new NotFoundError("Consentimiento");
  await db.consent.update({ where: { id: consentId }, data: { revokedAt: new Date() } });
  await audit(ctx, "consent.revoke", "Consent", consentId);
}

// ---------- Inyectables con lote ----------

export async function recordInjection(
  ctx: Ctx,
  input: { patientId: string; lotId: string; zone: string; quantity: number; appointmentId?: string | null; warningsReviewed?: boolean },
) {
  assertCan(ctx, "injection.create");
  await assertPatient(ctx, input.patientId);
  // Seguridad clínica: consentimiento firmado y vigente que cubra este producto, y avisos revisados.
  const productId = await lotProductId(ctx, input.lotId);
  const consent = await db.consent.findFirst({
    where: { patientId: input.patientId, revokedAt: null, signatureData: { not: null }, template: { clinicId: ctx.clinicId, kind: "TREATMENT", productIds: { has: productId } } },
    select: { id: true },
  });
  if (!consent) throw new BusinessError("Falta el consentimiento firmado de la paciente para este producto");
  const warnings = await clinicalWarnings(ctx, input.patientId);
  if (warnings.length && !input.warningsReviewed) {
    throw new BusinessError("Revisa las alergias y la medicación de la paciente y marca que las has revisado");
  }
  if (!(input.quantity > 0)) throw new BusinessError("La cantidad debe ser mayor que cero");
  if (!input.zone.trim()) throw new BusinessError("Indica la zona");
  if (input.appointmentId) await assertAppointment(ctx, input.appointmentId, input.patientId);
  const qty = new Prisma.Decimal(input.quantity);

  return db.$transaction(async (tx) => {
    const inj = await tx.injectionRecord.create({
      data: {
        patientId: input.patientId,
        appointmentId: input.appointmentId || null,
        practitionerId: ctx.userId,
        lotId: input.lotId,
        zone: encrypt(input.zone.trim()),
        quantity: qty,
      },
    });
    // El stock lo gestiona su módulo; si no hay existencias o está caducado, se deshace todo.
    await consumeForInjection(tx, ctx, { lotId: input.lotId, quantity: qty, injectionId: inj.id });
    await publish(tx, ctx, "injection.recorded", {
      injectionId: inj.id, patientId: input.patientId, lotId: input.lotId, quantity: qty.toString(),
    });
    // Solo identificadores: qué producto recibió qué paciente es un dato de salud y ya está en la historia.
    await audit(ctx, "injection.create", "InjectionRecord", inj.id, {
      patientId: input.patientId, lotId: input.lotId, consentId: consent.id, warningsReviewed: warnings.length > 0,
    }, tx);
    return inj;
  }).catch((e) => {
    // Lote inexistente u otra clínica: la FK falla antes de llegar a stock.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") throw new NotFoundError("Lote");
    throw e;
  });
}

/** Datos clínicos de un paciente para la exportación nLPD. */
export async function exportClinical(ctx: Ctx, patientId: string) {
  assertCan(ctx, "clinical.view");
  await assertPatient(ctx, patientId);
  const [consents, notes, injections, photos] = await Promise.all([
    db.consent.findMany({ where: { patientId }, select: { textSnapshot: true, signedByName: true, signedAt: true, revokedAt: true } }),
    db.clinicalNote.findMany({ where: { patientId } }),
    db.injectionRecord.findMany({ where: { patientId }, include: { lot: { include: { product: true } } } }),
    // Una foto retirada por ser de OTRA paciente no es dato de esta: ni imagen, ni zona, ni fecha, ni huella.
    db.clinicalPhoto.findMany({ where: { patientId, OR: [{ retractReason: null }, { retractReason: { not: "WRONG_PATIENT" } }] } }),
  ]);
  await audit(ctx, "clinical.export", "Patient", patientId);
  return {
    // Las imágenes se entregan aparte (ficheros); aquí va el inventario con su huella de integridad.
    photos: photos.map((p) => ({ id: p.id, takenAt: p.takenAt, kind: p.kind, zone: decryptOpt(p.zone), sha256: p.sha256, retractedAt: p.deletedAt, retractReason: p.retractReason, destroyedAt: p.destroyedAt })),
    consents,
    notes: notes.map((n) => ({ createdAt: n.createdAt, signedAt: n.signedAt, body: decrypt(n.body) })),
    injections: injections.map((i) => ({
      date: i.createdAt, product: i.lot.product.name, lot: i.lot.lotNumber, zone: decrypt(i.zone), quantity: i.quantity.toString(),
    })),
  };
}
