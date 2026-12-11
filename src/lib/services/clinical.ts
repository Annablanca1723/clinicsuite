import { Prisma } from "@prisma/client";
import { db } from "../db";
import { audit } from "../audit";
import { decrypt, encrypt, encryptOpt, sha256 } from "../crypto";
import { assertCan } from "../rbac";
import { BusinessError, NotFoundError } from "../errors";
import type { Ctx } from "../context";
import { getPatientRow } from "./patients";

// ---------- Historia clínica ----------

export async function getClinicalRecord(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  await getPatientRow(ctx, patientId);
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
    injections,
    consents: consents.map(({ signatureData, ...c }) => ({ ...c, hasSignature: !!signatureData })),
  };
}

export async function createNote(ctx: Ctx, patientId: string, body: string, appointmentId?: string | null) {
  assertCan(ctx.role, "clinical.edit");
  await getPatientRow(ctx, patientId);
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
  assertCan(ctx.role, "clinical.edit");
  await ownUnsignedNote(ctx, noteId);
  await db.clinicalNote.update({ where: { id: noteId }, data: { body: encrypt(body) } });
  await audit(ctx, "note.update", "ClinicalNote", noteId);
}

/** Firmar bloquea la nota para siempre (además lo impide un trigger en la base de datos). */
export async function signNote(ctx: Ctx, noteId: string) {
  assertCan(ctx.role, "clinical.sign");
  await ownUnsignedNote(ctx, noteId);
  const n = await db.clinicalNote.update({ where: { id: noteId }, data: { signedAt: new Date() } });
  await audit(ctx, "note.sign", "ClinicalNote", noteId);
  return n;
}

// ---------- Consentimientos ----------

export async function collectConsent(
  ctx: Ctx,
  input: { patientId: string; templateId: string; signedByName: string; signatureData?: string | null },
) {
  assertCan(ctx.role, "consent.collect");
  await getPatientRow(ctx, input.patientId);
  const t = await db.consentTemplate.findFirst({ where: { id: input.templateId, clinicId: ctx.clinicId, active: true } });
  if (!t) throw new NotFoundError("Plantilla de consentimiento");
  if (!input.signedByName.trim()) throw new BusinessError("Falta el nombre de quien firma");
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
  assertCan(ctx.role, "consent.collect");
  const c = await db.consent.findFirst({ where: { id: consentId, patient: { clinicId: ctx.clinicId } } });
  if (!c) throw new NotFoundError("Consentimiento");
  await db.consent.update({ where: { id: consentId }, data: { revokedAt: new Date() } });
  await audit(ctx, "consent.revoke", "Consent", consentId);
}

// ---------- Inyectables con lote ----------

export async function recordInjection(
  ctx: Ctx,
  input: { patientId: string; lotId: string; zone: string; quantity: number; appointmentId?: string | null },
) {
  assertCan(ctx.role, "injection.create");
  await getPatientRow(ctx, input.patientId);
  if (!(input.quantity > 0)) throw new BusinessError("La cantidad debe ser mayor que cero");
  if (!input.zone.trim()) throw new BusinessError("Indica la zona");
  if (input.appointmentId) await assertAppointment(ctx, input.appointmentId, input.patientId);

  return db.$transaction(async (tx) => {
    const lot = await tx.lot.findFirst({
      where: { id: input.lotId, product: { clinicId: ctx.clinicId } },
      include: { product: true },
    });
    if (!lot) throw new NotFoundError("Lote");
    if (!lot.product.isInjectable) throw new BusinessError("El producto no está marcado como inyectable");
    if (lot.expiresAt < new Date()) throw new BusinessError(`El lote ${lot.lotNumber} está caducado`);

    const qty = new Prisma.Decimal(input.quantity);
    // Descuento atómico: solo resta si hay existencias suficientes.
    const { count } = await tx.lot.updateMany({
      where: { id: lot.id, quantity: { gte: qty } },
      data: { quantity: { decrement: qty } },
    });
    if (count === 0) throw new BusinessError(`No queda suficiente en el lote ${lot.lotNumber}`);

    const inj = await tx.injectionRecord.create({
      data: {
        patientId: input.patientId,
        appointmentId: input.appointmentId || null,
        practitionerId: ctx.userId,
        lotId: lot.id,
        zone: input.zone.trim(),
        quantity: qty,
      },
    });
    await tx.stockMovement.create({
      data: { lotId: lot.id, type: "INJECTION", quantity: qty.negated(), userId: ctx.userId, injectionId: inj.id },
    });
    await audit(ctx, "injection.create", "InjectionRecord", inj.id, {
      patientId: input.patientId, lot: lot.lotNumber, product: lot.product.name, quantity: input.quantity,
    }, tx);
    return inj;
  });
}

async function assertAppointment(ctx: Ctx, appointmentId: string, patientId: string) {
  const a = await db.appointment.findFirst({ where: { id: appointmentId, clinicId: ctx.clinicId, patientId } });
  if (!a) throw new NotFoundError("Cita");
}
