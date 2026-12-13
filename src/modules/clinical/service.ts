import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decrypt, decryptOpt, encrypt, encryptOpt, sha256 } from "@/lib/crypto";
import { assertCan, isPhysician } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { publish } from "@/lib/events";
import { addMonths, consentValidityMonths } from "@/lib/clinic";
import { assertDrawnSignature } from "@/lib/signature";
import { assertActiveDoctor } from "@/lib/users";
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
      include: {
        lot: { include: { product: true } }, practitioner: { select: { name: true } }, supervisingDoctor: { select: { name: true } },
        // Corrección (F14): el original anulado enlaza al registro bueno, y el bueno al original.
        void: { include: { voidedBy: { select: { name: true } }, replacement: { select: { id: true, lot: { select: { lotNumber: true } } } } } },
        movedTo: { select: { id: true } },
        wrongPatientOf: { select: { id: true } },
      },
      orderBy: [{ administeredAt: "desc" }, { createdAt: "desc" }],
    }),
    db.consent.findMany({ where: { patientId }, include: { template: true, informedBy: { select: { name: true } } }, orderBy: { signedAt: "desc" } }),
  ]);
  await audit(ctx, "clinical.view", "Patient", patientId);
  return {
    notes: notes.map((n) => ({ ...n, body: decrypt(n.body) })),
    injections: injections.map((i) => ({
      ...i,
      zone: decrypt(i.zone),
      void: i.void && { ...i.void, detail: decrypt(i.void.detail) },
    })),
    consents: consents.map(({ signatureData, ...c }) => ({ ...c, hasSignature: !!signatureData })),
  };
}

// ---------- Notas de tratamiento de la esteticista (ronda de pruebas 10, F19) ----------
// La esteticista de una clínica médica apunta lo que hace (producto, parámetros, cómo reaccionó la piel) sin
// acceder a la historia clínica: solo escribe y lee notas de tipo TREATMENT. Médicos y enfermería las ven
// dentro de la historia (getClinicalRecord), marcadas como «nota de tratamiento».

export async function listTreatmentNotes(ctx: Ctx, patientId: string) {
  assertCan(ctx, "treatment.note");
  await assertPatient(ctx, patientId);
  const notes = await db.clinicalNote.findMany({
    where: { patientId, kind: "TREATMENT" },
    include: { author: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
  });
  await audit(ctx, "treatment_note.view", "Patient", patientId, { count: notes.length });
  return notes.map((n) => ({ ...n, body: decrypt(n.body) }));
}

export async function createTreatmentNote(ctx: Ctx, patientId: string, body: string, appointmentId?: string | null) {
  assertCan(ctx, "treatment.note");
  await assertPatient(ctx, patientId);
  if (!body.trim()) throw new BusinessError("La nota está vacía");
  if (body.length > 10_000) throw new BusinessError("La nota es demasiado larga (máximo 10 000 caracteres)");
  if (appointmentId) await assertAppointment(ctx, appointmentId, patientId);
  const n = await db.clinicalNote.create({
    data: { patientId, appointmentId: appointmentId || null, authorId: ctx.userId, body: encrypt(body), kind: "TREATMENT" },
  });
  await audit(ctx, "treatment_note.create", "ClinicalNote", n.id, { patientId });
  return n;
}

/** La esteticista bloquea su propia nota de tratamiento (como «Firmar» en las notas clínicas). */
export async function signTreatmentNote(ctx: Ctx, noteId: string) {
  assertCan(ctx, "treatment.note");
  const n = await ownUnsignedNote(ctx, noteId);
  if (n.kind !== "TREATMENT") throw new NotFoundError("Nota");
  await db.clinicalNote.update({ where: { id: noteId }, data: { signedAt: new Date() } });
  await audit(ctx, "treatment_note.sign", "ClinicalNote", noteId);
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

/** Texto exacto que se muestra y se firma (su huella se manda con el formulario para comprobar que no cambió). */
export function consentText(t: { title: string; version: number; body: string }) {
  return `${t.title} (v${t.version})\n\n${t.body}`;
}

export async function collectConsent(
  ctx: Ctx,
  input: {
    patientId: string; templateId: string; signedByName: string; signatureData?: string | null;
    /** Huella del texto que se mostró en la tablet (obligatoria). */
    shownSha256: string;
    /** Médico que informó a la paciente: obligatorio en consentimientos de tratamiento. */
    informedById?: string | null;
  },
) {
  assertCan(ctx, "consent.collect");
  await assertPatient(ctx, input.patientId);
  const t = await db.consentTemplate.findFirst({ where: { id: input.templateId, clinicId: ctx.clinicId, active: true } });
  if (!t) throw new NotFoundError("Plantilla de consentimiento");
  const name = input.signedByName.trim();
  if (!name) throw new BusinessError("Falta el nombre de quien firma");
  // Todo consentimiento necesita prueba de la firma: un trazo real en la tablet (la base exige que exista).
  assertDrawnSignature(input.signatureData);
  const text = consentText(t);
  const textSha256 = sha256(text);
  // El texto que vio la paciente tiene que ser el que se guarda (revisión B2).
  if (input.shownSha256 !== textSha256) {
    throw new BusinessError("La plantilla ha cambiado mientras se firmaba: vuelve a abrirla y firma otra vez");
  }
  // Quien recoge la firma puede ser recepción; quien informa de riesgos tiene que ser un médico (revisión M1).
  const informedById = t.kind === "TREATMENT" ? input.informedById : input.informedById || null;
  if (t.kind === "TREATMENT") await assertActiveDoctor(ctx, informedById, "el médico que ha informado a la paciente");
  else if (informedById) await assertActiveDoctor(ctx, informedById, "un médico válido");
  const signedAt = new Date();
  // Huella de la prueba completa: si cambia cualquier parte, deja de coincidir con la del registro inalterable.
  const proofSha256 = sha256(JSON.stringify([input.patientId, text, name, signedAt.toISOString(), input.signatureData]));
  const c = await db.$transaction(async (tx) => {
    const c = await tx.consent.create({
      data: {
        patientId: input.patientId,
        templateId: t.id,
        textSnapshot: text,
        textSha256,
        signedByName: name,
        signatureData: encryptOpt(input.signatureData),
        signedAt,
        proofSha256,
        witnessUserId: ctx.userId,
        informedById,
      },
    });
    await audit(ctx, "consent.sign", "Consent", c.id, {
      patientId: input.patientId, templateId: t.id, templateVersion: t.version, sha256: textSha256, proofSha256, productIds: c.productIds, informedById,
    }, tx);
    return c;
  });
  return c;
}

export async function revokeConsent(ctx: Ctx, consentId: string) {
  assertCan(ctx, "consent.collect");
  const c = await db.consent.findFirst({ where: { id: consentId, patient: { clinicId: ctx.clinicId } } });
  if (!c) throw new NotFoundError("Consentimiento");
  if (c.revokedAt) throw new BusinessError("Este consentimiento ya está revocado");
  // updateMany con revokedAt null: si dos personas revocan a la vez, solo cuenta una (y la base impide cambiarlo después).
  const r = await db.consent.updateMany({ where: { id: consentId, revokedAt: null }, data: { revokedAt: new Date() } });
  if (r.count === 0) throw new BusinessError("Este consentimiento ya está revocado");
  await audit(ctx, "consent.revoke", "Consent", consentId);
}

export type ValidTreatmentConsent = {
  id: string; title: string; version: number; signedAt: Date; expiresAt: Date; productIds: string[];
};

/**
 * Consentimientos de tratamiento que valen hoy: firmados, no revocados, dentro del plazo de la clínica y sin una
 * versión posterior de la plantilla marcada como cambio importante. Cubren los productos copiados al firmar.
 * La base de datos aplica la misma regla al registrar la inyección.
 */
export async function validTreatmentConsents(ctx: Ctx, patientId: string, tx: Prisma.TransactionClient = db): Promise<ValidTreatmentConsent[]> {
  assertCan(ctx, "injection.create");
  const months = await consentValidityMonths(ctx);
  const now = new Date();
  const rows = await tx.consent.findMany({
    where: { patientId, patient: { clinicId: ctx.clinicId }, revokedAt: null, signatureData: { not: null }, template: { clinicId: ctx.clinicId, kind: "TREATMENT" } },
    include: { template: { select: { title: true, familyId: true, version: true } } },
    orderBy: { signedAt: "desc" },
  });
  const families = [...new Set(rows.map((r) => r.template.familyId).filter((f): f is string => !!f))];
  const changes = families.length
    ? await tx.consentTemplate.findMany({ where: { familyId: { in: families }, materialChange: true }, select: { familyId: true, version: true } })
    : [];
  return rows
    .map((r) => ({ r, expiresAt: addMonths(r.signedAt, months), version: r.templateVersion ?? r.template.version }))
    .filter(({ r, expiresAt, version }) => expiresAt >= now && !changes.some((c) => c.familyId === r.template.familyId && c.version > version))
    .map(({ r, expiresAt, version }) => ({ id: r.id, title: r.template.title, version, signedAt: r.signedAt, expiresAt, productIds: r.productIds }));
}

// ---------- Inyectables con lote ----------

export async function recordInjection(
  ctx: Ctx,
  input: {
    patientId: string; lotId: string; zone: string; quantity: number; appointmentId?: string | null; warningsReviewed?: boolean;
    /** Médico responsable: obligatorio si quien inyecta no es médico (enfermería por delegación). */
    supervisingDoctorId?: string | null;
  },
) {
  assertCan(ctx, "injection.create");
  await assertPatient(ctx, input.patientId);
  // Seguridad clínica: consentimiento firmado y vigente que cubra este producto, y avisos revisados.
  const productId = await lotProductId(ctx, input.lotId);
  const consent = (await validTreatmentConsents(ctx, input.patientId)).find((c) => c.productIds.includes(productId));
  if (!consent) throw new BusinessError("Falta el consentimiento firmado y vigente de la paciente para este producto");
  // Siempre hay algo que mirar (como mínimo, la fecha de la anamnesis o que no hay ninguna): acuse de lectura obligatorio.
  const warnings = await clinicalWarnings(ctx, input.patientId);
  if (!input.warningsReviewed) {
    throw new BusinessError("Revisa la anamnesis, las alergias y la medicación de la paciente y marca que las has revisado");
  }
  // Revisión B5: la aplicación por enfermería solo vale por delegación y bajo supervisión médica.
  const supervisingDoctorId = isPhysician(ctx) ? null : input.supervisingDoctorId ?? null;
  if (!isPhysician(ctx)) await assertActiveDoctor(ctx, supervisingDoctorId, "el médico responsable de la inyección");
  if (!(input.quantity > 0)) throw new BusinessError("La cantidad debe ser mayor que cero");
  // Límite técnico del dato (columna de 10 cifras con 2 decimales), no un límite de dosis: la dosis es decisión
  // del médico y la aplicación no la interpreta (MedDO). Sin esto, «1e9» acababa en «Error inesperado».
  if (!Number.isFinite(input.quantity) || input.quantity >= 1e6) throw new BusinessError("Cantidad no válida: revisa la cifra (unidades o ml)");
  if (Math.abs(input.quantity * 100 - Math.round(input.quantity * 100)) > 1e-9) throw new BusinessError("La cantidad admite como mucho 2 decimales");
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
        consentId: consent.id,
        supervisingDoctorId,
      },
    });
    // El stock lo gestiona su módulo; si no hay existencias o está caducado, se deshace todo.
    await consumeForInjection(tx, ctx, { lotId: input.lotId, quantity: qty, injectionId: inj.id });
    await publish(tx, ctx, "injection.recorded", {
      injectionId: inj.id, patientId: input.patientId, lotId: input.lotId, quantity: qty.toString(),
    });
    // Solo identificadores: qué producto recibió qué paciente es un dato de salud y ya está en la historia.
    await audit(ctx, "injection.create", "InjectionRecord", inj.id, {
      patientId: input.patientId, lotId: input.lotId, consentId: consent.id, warningsReviewed: true, anamnesisVersion: warnings.anamnesisVersion, supervisingDoctorId,
    }, tx);
    return inj;
  }).catch((e) => {
    // Lote inexistente u otra clínica: la FK falla antes de llegar a stock.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") throw new NotFoundError("Lote");
    // La base vuelve a comprobar el consentimiento con bloqueo: p. ej. si se ha revocado justo ahora.
    if (e instanceof Error && e.message.includes("Consentimiento no válido para esta inyección")) {
      throw new BusinessError("El consentimiento ya no es válido (revocado o caducado justo ahora): pide una firma nueva");
    }
    throw e;
  });
}

/** Datos clínicos de un paciente para la exportación nLPD. */
export async function exportClinical(ctx: Ctx, patientId: string) {
  assertCan(ctx, "clinical.view");
  await assertPatient(ctx, patientId);
  const [consents, notes, injections, photos] = await Promise.all([
    db.consent.findMany({ where: { patientId }, select: { textSnapshot: true, signedByName: true, signedAt: true, revokedAt: true } }),
    db.clinicalNote.findMany({ where: { patientId }, include: { author: { select: { name: true } } }, orderBy: { createdAt: "asc" } }),
    // Una inyección anotada en esta ficha por error, siendo de OTRA paciente (F14, C6), no es dato de esta.
    db.injectionRecord.findMany({
      where: { patientId, NOT: { void: { reasons: { has: "PACIENTE_EQUIVOCADA" } } } },
      include: { lot: { include: { product: true } }, void: true },
      orderBy: { administeredAt: "asc" },
    }),
    // Una foto retirada por ser de OTRA paciente no es dato de esta: ni imagen, ni zona, ni fecha, ni huella.
    db.clinicalPhoto.findMany({ where: { patientId, OR: [{ retractReason: null }, { retractReason: { not: "WRONG_PATIENT" } }] } }),
  ]);
  await audit(ctx, "clinical.export", "Patient", patientId);
  return {
    // Las imágenes se entregan aparte (ficheros); aquí va el inventario con su huella de integridad.
    photos: photos.map((p) => ({ id: p.id, takenAt: p.takenAt, kind: p.kind, zone: decryptOpt(p.zone), sha256: p.sha256, retractedAt: p.deletedAt, retractReason: p.retractReason, destroyedAt: p.destroyedAt })),
    consents,
    notes: notes.map((n) => ({ kind: n.kind, author: n.author.name, createdAt: n.createdAt, signedAt: n.signedAt, body: decrypt(n.body) })),
    injections: injections.map((i) => ({
      date: i.administeredAt, recordedAt: i.createdAt, product: i.lot.product.name, lot: i.lot.lotNumber, zone: decrypt(i.zone), quantity: i.quantity.toString(),
      // Las anulaciones y correcciones también son datos de la paciente (art. 25 nLPD): salen marcadas.
      ...(i.void && { voided: { at: i.void.createdAt, reasons: i.void.reasons, detail: decrypt(i.void.detail), late: i.void.late } }),
      ...(i.correctsId && { correctionOf: i.correctsId }),
      ...(i.expiredAtAdministration && { expiredAtAdministration: true }),
      id: i.id,
    })),
  };
}
