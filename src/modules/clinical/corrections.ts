// Corrección de inyecciones mal anotadas (F14), según la decisión del especialista clínico
// (revisiones/decision-f14-correccion-inyecciones.md). Principio: se corrige LO QUE SE ANOTÓ, no el tratamiento.
// Nunca se borra ni se cambia nada: el original se anula (InjectionVoid) y, si procede, se anota el registro
// bueno, que conserva paciente, quien inyectó, médico responsable, cita, consentimiento y fecha de la inyección.
// Todo se comprueba también en la base (migración «correccion_inyecciones»).
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decrypt, encrypt } from "@/lib/crypto";
import { assertCan, isPhysician } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { addMonths, consentValidityMonths } from "@/lib/clinic";
import type { Ctx } from "@/lib/context";
import { assertPatient } from "@/modules/patients";
import { consumeForInjection, lotProductId, reverseInjectionConsumption } from "@/modules/inventory";

type Tx = Prisma.TransactionClient;

/** Motivos con registro bueno (se pueden marcar varios). */
export const CORRECTION_REASONS = ["LOTE_ERRONEO", "ZONA_ERRONEA", "CANTIDAD_ERRONEA"] as const;
/** Motivos sin registro bueno (uno solo; solo un médico). */
export const VOID_REASONS = ["NO_ADMINISTRADA", "DUPLICADA", "PACIENTE_EQUIVOCADA"] as const;
export type CorrectionReason = (typeof CORRECTION_REASONS)[number];
export type VoidReason = (typeof VOID_REASONS)[number];
export const INJECTION_FIX_LABEL: Record<CorrectionReason | VoidReason, string> = {
  LOTE_ERRONEO: "lote equivocado", ZONA_ERRONEA: "zona equivocada", CANTIDAD_ERRONEA: "cantidad equivocada",
  NO_ADMINISTRADA: "no se llegó a administrar", DUPLICADA: "anotada dos veces", PACIENTE_EQUIVOCADA: "anotada en otra paciente",
};

/** Estado de una inyección para la retirada de lote (F14, C5): las anuladas siguen apareciendo, marcadas. */
export function injectionStatusLabel(v: { reasons: string[]; replacement: { lot: { lotNumber: string } } | null } | null, expiredAtAdministration = false) {
  const why = v?.reasons.map((r) => INJECTION_FIX_LABEL[r as CorrectionReason | VoidReason] ?? r).join(", ");
  const base = !v ? "Válida" : v.replacement ? `Anulada: corregida (${why}) · lote bueno ${v.replacement.lot.lotNumber}` : `Anulada: ${why}`;
  return expiredAtAdministration ? `${base} · caducado en la administración` : base;
}

/** Hasta 7 días puede corregir quien la registró; después, solo un médico («corrección tardía»). */
export const CORRECTION_WINDOW_MS = 7 * 86_400_000;

/** Lo mismo que se exige al anotar una dosis (límite técnico, PR 28; no es un límite clínico). */
function checkQuantity(q: number) {
  if (!Number.isFinite(q) || !(q > 0) || q >= 1e6) throw new BusinessError("Cantidad no válida: revisa la cifra (unidades o ml)");
  if (Math.abs(q * 100 - Math.round(q * 100)) > 1e-9) throw new BusinessError("La cantidad admite como mucho 2 decimales");
}

function checkDetail(detail: string) {
  const d = detail.trim();
  if (d.length < 10) throw new BusinessError("Explica qué pasó (al menos 10 caracteres)");
  if (d.length > 2000) throw new BusinessError("La explicación es demasiado larga (máximo 2000 caracteres)");
  return d;
}

/** Bloquea la inyección (FOR UPDATE) y comprueba que es de la clínica y que no está ya anulada. */
async function lockInjection(tx: Tx, ctx: Ctx, injectionId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT i."id" FROM "InjectionRecord" i JOIN "Patient" p ON p."id" = i."patientId"
    WHERE i."id" = ${injectionId} AND p."clinicId" = ${ctx.clinicId} FOR UPDATE OF i`;
  if (!rows.length) throw new NotFoundError("Inyección");
  const inj = await tx.injectionRecord.findUniqueOrThrow({ where: { id: injectionId }, include: { void: true, lot: true } });
  if (inj.void) throw new BusinessError("Esta inyección ya está anulada o corregida: corrige, si hace falta, el registro bueno");
  return inj;
}

/**
 * Lo que se comprueba FUERA de la transacción (paciente de la clínica, producto del lote): esas funciones usan
 * su propia conexión y, dentro de una transacción que espera un cerrojo, podrían agotar el pool con varias a la vez.
 * Son datos que no cambian (la inyección no cambia de paciente ni de lote); dentro se vuelve a bloquear y comprobar.
 */
async function preRead(ctx: Ctx, injectionId: string) {
  const pre = await db.injectionRecord.findFirst({ where: { id: injectionId, patient: { clinicId: ctx.clinicId } }, select: { patientId: true, lotId: true } });
  if (!pre) throw new NotFoundError("Inyección");
  await assertPatient(ctx, pre.patientId);
  return pre;
}

const isLate = (administeredAt: Date, now = Date.now()) => now - administeredAt.getTime() > CORRECTION_WINDOW_MS;

/** Traduce los avisos de la base sobre el consentimiento a un mensaje para la pantalla. */
function translate(e: unknown): unknown {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") return new NotFoundError("Lote");
  const msg = e instanceof Error ? e.message : "";
  if (msg.includes("Consentimiento no válido para esta inyección")) return new BusinessError("El consentimiento no era válido en la fecha de la inyección");
  if (msg.includes("solo la corrige un médico") || msg.includes("solo lo puede hacer un médico") || msg.includes("solo corrige un médico")) return new BusinessError("Esta corrección solo la puede hacer un médico");
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return new BusinessError("Otra persona acaba de corregir esta inyección: recarga la ficha");
  return e;
}

/**
 * Corregir lote, zona o cantidad: anula el original y anota el registro bueno en la misma transacción. El stock
 * vuelve al lote del original y sale del lote correcto (con la caducidad mirada en la fecha de la inyección).
 */
export async function correctInjection(
  ctx: Ctx,
  injectionId: string,
  input: { reasons: CorrectionReason[]; detail: string; lotId: string; zone: string; quantity: number },
) {
  assertCan(ctx, "injection.create");
  const reasons = [...new Set(input.reasons)];
  if (!reasons.length || reasons.some((r) => !(CORRECTION_REASONS as readonly string[]).includes(r))) throw new BusinessError("Marca qué estaba mal: lote, zona o cantidad");
  const detail = checkDetail(input.detail);
  const zone = input.zone.trim();
  if (!zone) throw new BusinessError("Indica la zona");
  checkQuantity(input.quantity);
  const physician = isPhysician(ctx);
  await preRead(ctx, injectionId);
  const productId = await lotProductId(ctx, input.lotId);

  return db.$transaction(async (tx) => {
    const orig = await lockInjection(tx, ctx, injectionId);
    const late = isLate(orig.administeredAt);
    // (a) Hasta 7 días: quien la registró o un médico. Después, solo un médico. (La base lo comprueba también.)
    if (!physician && (late || orig.practitionerId !== ctx.userId)) {
      throw new BusinessError(late ? "Han pasado más de 7 días: esta corrección solo la puede hacer un médico" : "Solo corrige quien la registró o un médico");
    }
    // Lo que cambia tiene que coincidir con lo marcado (y lo marcado tiene que cambiar).
    const changed = {
      LOTE_ERRONEO: input.lotId !== orig.lotId,
      ZONA_ERRONEA: zone !== decrypt(orig.zone).trim(),
      CANTIDAD_ERRONEA: Math.round(input.quantity * 100) !== Math.round(Number(orig.quantity) * 100),
    };
    for (const r of CORRECTION_REASONS) {
      if (changed[r] && !reasons.includes(r)) throw new BusinessError(`Has cambiado algo sin marcarlo: marca «${INJECTION_FIX_LABEL[r]}»`);
      if (!changed[r] && reasons.includes(r)) throw new BusinessError(`Has marcado «${INJECTION_FIX_LABEL[r]}» pero no lo has cambiado`);
    }
    // (b) El producto bueno tiene que estar en el consentimiento del original. Si no, no es una corrección.
    const consent = orig.consentId ? await tx.consent.findUnique({ where: { id: orig.consentId }, select: { productIds: true } }) : null;
    if (!consent || !consent.productIds.includes(productId)) {
      throw new BusinessError("Este producto no está cubierto por el consentimiento de esa fecha: es un incidente; documéntalo en una nota clínica firmada por el médico");
    }
    const qty = new Prisma.Decimal(input.quantity);
    const replacement = await tx.injectionRecord.create({
      data: {
        patientId: orig.patientId, appointmentId: orig.appointmentId, practitionerId: orig.practitionerId,
        supervisingDoctorId: orig.supervisingDoctorId, consentId: orig.consentId, administeredAt: orig.administeredAt,
        lotId: input.lotId, zone: encrypt(zone), quantity: qty, correctsId: orig.id,
      },
    });
    const voided = await tx.injectionVoid.create({
      data: { clinicId: ctx.clinicId, injectionId: orig.id, reasons, detail: encrypt(detail), voidedById: ctx.userId, replacementId: replacement.id },
    });
    await reverseInjectionConsumption(tx, ctx, { injectionId: orig.id });
    await consumeForInjection(tx, ctx, { lotId: input.lotId, quantity: qty, injectionId: replacement.id, administeredAt: orig.administeredAt, allowExpired: physician });
    const hold = await tx.clinicalHold.findFirst({ where: { patientId: orig.patientId, releasedAt: null }, select: { id: true } });
    // Solo identificadores y códigos de motivo (la explicación libre puede tener datos de salud: va cifrada).
    await audit(ctx, "injection.correct", "InjectionRecord", orig.id, {
      patientId: orig.patientId, replacementId: replacement.id, reasons, late: voided.late, hold: !!hold,
      warningsReviewedOf: orig.id, expiredAtAdministration: replacement.expiredAtAdministration,
    }, tx);
    return { replacement, voided };
  }).catch((e) => { throw translate(e); });
}

/**
 * Anular sin registro bueno (no se administró, anotada dos veces o en otra paciente). Solo un médico comprobado:
 * si se anula por error una inyección real, una retirada del lote no encontraría a esa paciente (d).
 */
export async function voidInjection(ctx: Ctx, injectionId: string, input: { reason: VoidReason; detail: string }) {
  assertCan(ctx, "injection.create");
  if (!isPhysician(ctx)) throw new BusinessError("Anular una inyección sin registro bueno solo lo puede hacer un médico");
  if (!(VOID_REASONS as readonly string[]).includes(input.reason)) throw new BusinessError("Elige el motivo de la anulación");
  const detail = checkDetail(input.detail);
  await preRead(ctx, injectionId);
  return db.$transaction((tx) => voidInTx(tx, ctx, injectionId, input.reason, detail)).catch((e) => { throw translate(e); });
}

async function voidInTx(tx: Tx, ctx: Ctx, injectionId: string, reason: VoidReason, detail: string) {
  const orig = await lockInjection(tx, ctx, injectionId);
  const voided = await tx.injectionVoid.create({
    data: { clinicId: ctx.clinicId, injectionId: orig.id, reasons: [reason], detail: encrypt(detail), voidedById: ctx.userId },
  });
  await reverseInjectionConsumption(tx, ctx, { injectionId: orig.id });
  const hold = await tx.clinicalHold.findFirst({ where: { patientId: orig.patientId, releasedAt: null }, select: { id: true } });
  await audit(ctx, "injection.void", "InjectionRecord", orig.id, { patientId: orig.patientId, reasons: [reason], late: voided.late, hold: !!hold }, tx);
  return { orig, voided };
}

/**
 * Paciente equivocada (C6): se anula en la ficha equivocada (si no lo estaba ya) y se anota la misma inyección
 * en la paciente correcta, con la fecha original. El consentimiento es el de la paciente correcta en esa fecha y
 * aquí sí se pide revisar sus avisos (probablemente se revisaron los de la otra ficha). Solo un médico.
 */
export async function moveInjectionToPatient(
  ctx: Ctx,
  injectionId: string,
  input: { patientId: string; detail: string; warningsReviewed?: boolean },
) {
  assertCan(ctx, "injection.create");
  if (!isPhysician(ctx)) throw new BusinessError("Pasar una inyección a otra paciente solo lo puede hacer un médico");
  if (!input.warningsReviewed) throw new BusinessError("Revisa la anamnesis, las alergias y la medicación de la paciente correcta y marca que las has revisado");
  const detail = checkDetail(input.detail);
  await assertPatient(ctx, input.patientId);
  const pre = await preRead(ctx, injectionId);
  const productId = await lotProductId(ctx, pre.lotId);
  const months = await consentValidityMonths(ctx);

  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT i."id" FROM "InjectionRecord" i JOIN "Patient" p ON p."id" = i."patientId"
      WHERE i."id" = ${injectionId} AND p."clinicId" = ${ctx.clinicId} FOR UPDATE OF i`;
    if (!rows.length) throw new NotFoundError("Inyección");
    let orig = await tx.injectionRecord.findUniqueOrThrow({ where: { id: injectionId }, include: { void: true, movedTo: { select: { id: true } } } });
    if (orig.patientId === input.patientId) throw new BusinessError("Elige la paciente correcta (otra ficha)");
    if (orig.movedTo) throw new BusinessError("Esta inyección ya se pasó a otra paciente");
    if (orig.void && !orig.void.reasons.includes("PACIENTE_EQUIVOCADA")) throw new BusinessError("Esta inyección ya está anulada por otro motivo");
    if (!orig.void) {
      await voidInTx(tx, ctx, injectionId, "PACIENTE_EQUIVOCADA", detail);
      orig = await tx.injectionRecord.findUniqueOrThrow({ where: { id: injectionId }, include: { void: true, movedTo: { select: { id: true } } } });
    }
    // Consentimiento de la paciente correcta, válido en la fecha de la inyección y que cubra el producto.
    const at = orig.administeredAt;
    const candidates = await tx.consent.findMany({
      where: { patientId: input.patientId, productIds: { has: productId }, signatureData: { not: null }, template: { kind: "TREATMENT" } },
      orderBy: { signedAt: "desc" },
    });
    const consent = candidates.find((c) =>
      c.signedAt.getTime() <= at.getTime() + 5 * 60_000 && (!c.revokedAt || c.revokedAt > at) && addMonths(c.signedAt, months) >= at);
    if (!consent) throw new BusinessError("La paciente correcta no tenía en esa fecha un consentimiento firmado que cubra este producto: es un incidente; documéntalo en una nota clínica firmada por el médico");
    const moved = await tx.injectionRecord.create({
      data: {
        patientId: input.patientId, practitionerId: orig.practitionerId, supervisingDoctorId: orig.supervisingDoctorId,
        consentId: consent.id, administeredAt: at, lotId: orig.lotId, zone: orig.zone, quantity: orig.quantity, wrongPatientOfId: orig.id,
      },
    });
    await consumeForInjection(tx, ctx, { lotId: orig.lotId, quantity: orig.quantity, injectionId: moved.id, administeredAt: at, allowExpired: true });
    await audit(ctx, "injection.move_patient", "InjectionRecord", moved.id, { fromInjectionId: orig.id, fromPatientId: orig.patientId, patientId: input.patientId, consentId: consent.id, warningsReviewed: true }, tx);
    return moved;
  }).catch((e) => { throw translate(e); });
}

/**
 * Anulaciones sin registro bueno de los últimos 30 días, para el aviso de inicio de dirección y médicos (d).
 * Sin datos de la paciente: fecha, quién y motivo.
 */
export async function recentInjectionVoids(ctx: Ctx) {
  if (ctx.role !== "OWNER" && !isPhysician(ctx)) return [];
  const rows = await db.injectionVoid.findMany({
    where: { clinicId: ctx.clinicId, replacementId: null, createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } },
    select: { createdAt: true, reasons: true, voidedBy: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return rows.map((r) => ({ at: r.createdAt, by: r.voidedBy.name, reason: r.reasons[0] as VoidReason }));
}
