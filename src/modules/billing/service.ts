import type { BillingType, InvoiceLineKind, Patient, PaymentMethod, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decrypt, decryptOpt, encrypt, encryptOpt } from "@/lib/crypto";
import { assertCan, GLN_VERIFICATION_VALID_MS } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { chf, invoiceTotals, lineNet } from "@/lib/money";
import type { DomainEvents } from "@/lib/events";
import type { Ctx } from "@/lib/context";
import { assertPatient, billingAddress, billsBasicInsurance, insuranceForInvoice } from "@/modules/patients";
import { clinicIssuer, clinicVatRegistered, invoiceLanguage, isInvoiceLanguage, type InvoiceLanguage } from "@/lib/clinic";
import { referenceFor } from "./qrbill";
import {
  isHealthProfessional, isPhysicianOf, NURSE_ZERO_VAT_NEEDS_CURATIVE, PRODUCT_NEVER_ZERO_VAT, serviceVatRateBp, swissDay,
  SWISS_VAT_RATES_BP, ZERO_VAT_NEEDS_HEALTH_PROFESSIONAL,
} from "@/lib/vat";
import { isoDay, nextIsoDay, parseIsoDay, swissYear, zurichDayStart } from "@/lib/format";
import { tardocConnector, validateTardoc } from "./tardoc";

type Tx = Prisma.TransactionClient;

/** Facturas por página en Caja: con miles, se pagina y se dice cuántas hay (nunca se corta en silencio). */
export const INVOICE_PAGE_SIZE = 50;
const INVOICE_STATUSES = ["DRAFT", "ISSUED", "PAID", "CANCELLED", "CREDITED"] as const;
const PAYMENT_METHODS: readonly PaymentMethod[] = ["CASH", "CARD", "TWINT", "TRANSFER"];

export interface InvoiceFilter {
  /** DRAFT, ISSUED, PAID, CANCELLED; cualquier otro valor = todas. */
  status?: string;
  /** Solo emitidas sin cobrar cuyo último día de pago ya pasó. */
  overdue?: boolean;
  /** Días «AAAA-MM-DD» (hora suiza), ambos incluidos; fecha de emisión, o de creación si es un borrador. */
  from?: string;
  to?: string;
  /**
   * Paginación por posición fija (revisión fiscal PR 23, M1): «después de» o «antes de» una factura concreta, no
   * «página N». Así, cobrar una factura mientras se recorre «Pendientes» no hace que otra se salte, y los
   * borradores nuevos no hacen que una salga dos veces. Si vienen los dos, manda `after`.
   */
  after?: string;
  before?: string;
  pageSize?: number;
}

/** Primer instante en que una factura ya está vencida: el día siguiente a su vencimiento (hora suiza; M3). */
export function overdueSince(now = new Date()): Date {
  return zurichDayStart(now.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" }));
}

/** ¿Vencida? La factura dice «pagadera hasta el día X»: durante todo ese día todavía no lo está. */
export const isOverdue = (inv: { status: string; dueAt: Date | null }, now = new Date()) =>
  inv.status === "ISSUED" && !!inv.dueAt && inv.dueAt < overdueSince(now);

type Cursor = { createdAt: Date; id: string };
const encodeCursor = (r: Cursor) => Buffer.from(`${r.createdAt.toISOString()}|${r.id}`).toString("base64url");
function decodeCursor(s: string | undefined): Cursor | null {
  if (!s || s.length > 200) return null;
  const [iso, id] = Buffer.from(s, "base64url").toString("utf8").split("|");
  const createdAt = new Date(iso ?? "");
  return id && /^[A-Za-z0-9_-]{1,80}$/.test(id) && !Number.isNaN(createdAt.getTime()) ? { createdAt, id } : null;
}

function invoiceWhere(ctx: Ctx, f: InvoiceFilter): Prisma.InvoiceWhereInput {
  const status = INVOICE_STATUSES.find((s) => s === f.status);
  const and: Prisma.InvoiceWhereInput[] = [{ clinicId: ctx.clinicId }];
  if (f.overdue) and.push({ status: "ISSUED", dueAt: { lt: overdueSince() } });
  else if (status) and.push({ status });
  const from = parseIsoDay(f.from), to = parseIsoDay(f.to);
  if (from || to) {
    const range: Prisma.DateTimeFilter = {};
    if (from) range.gte = zurichDayStart(from);
    if (to) range.lt = zurichDayStart(nextIsoDay(to));
    and.push({ OR: [{ issuedAt: range }, { issuedAt: null, createdAt: range }] });
  }
  return { AND: and };
}

/**
 * Facturas de Caja, por páginas de posición fija, con el total y las sumas del filtro (todas las que cumplen, no
 * solo la página): la ronda de 117 pruebas (110) encontró 386 pendientes de las que solo se veían 200, sin aviso.
 * Todo se lee en una sola instantánea (RepeatableRead): la lista y los totales cuadran entre sí.
 */
export async function listInvoices(ctx: Ctx, f: InvoiceFilter = {}) {
  assertCan(ctx, "billing.view");
  const pageSize = Math.min(Math.max(1, Math.floor(Number.isFinite(f.pageSize) ? f.pageSize! : INVOICE_PAGE_SIZE)), 200);
  const where = invoiceWhere(ctx, f);
  const after = decodeCursor(f.after);
  const before = after ? null : decodeCursor(f.before);
  // Orden: más recientes primero, (createdAt, id) desc. «after» = más antiguas que el cursor; «before» = más nuevas.
  const keyset: Prisma.InvoiceWhereInput | null = after
    ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] }
    : before
      ? { OR: [{ createdAt: { gt: before.createdAt } }, { createdAt: before.createdAt, id: { gt: before.id } }] }
      : null;
  const dir = before ? "asc" : "desc";
  const live = { AND: [where, { status: { in: ["ISSUED", "PAID", "CREDITED"] as ("ISSUED" | "PAID" | "CREDITED")[] } }] };
  const issuedOnly = { AND: [where, { status: "ISSUED" as const }] };
  const [found, count, billed, issued, paidOfIssued, creditedLive, creditOfIssued] = await db.$transaction(
    [
      db.invoice.findMany({
        where: keyset ? { AND: [where, keyset] } : where,
        include: { patient: { select: { firstName: true, lastName: true } }, payments: true },
        orderBy: [{ createdAt: dir }, { id: dir }],
        take: pageSize + 1, // una de más: ¿hay otra página en esa dirección?
      }),
      db.invoice.count({ where }),
      // Facturado = emitidas + pagadas; las anuladas y los borradores no cuentan (M2).
      db.invoice.aggregate({ where: live, _sum: { totalRappen: true } }),
      // Pendiente de cobro = emitidas del filtro menos lo ya cobrado de ellas (cobros parciales).
      db.invoice.aggregate({ where: { AND: [where, { status: "ISSUED" }] }, _sum: { totalRappen: true } }),
      db.payment.aggregate({ where: { invoice: { AND: [where, { status: "ISSUED" }] } }, _sum: { amountRappen: true } }),
      // Abonos: restan de lo facturado; en las pendientes, restan de lo que falta (y lo devuelto vuelve a faltar).
      db.creditNote.aggregate({ where: { invoice: live }, _sum: { totalRappen: true } }),
      db.creditNote.aggregate({ where: { invoice: issuedOnly }, _sum: { totalRappen: true, refundRappen: true } }),
    ],
    { isolationLevel: "RepeatableRead" },
  );
  const more = found.length > pageSize;
  const page = found.slice(0, pageSize);
  const rows = before ? page.reverse() : page;
  const first = rows[0], last = rows[rows.length - 1];
  // Siguiente (más antiguas): si al ir hacia atrás llegamos aquí desde una posterior, o si sobró una fila.
  const nextCursor = last && (before ? true : more) ? encodeCursor(last) : null;
  // Anterior (más nuevas): si veníamos de un cursor «after», o si al ir hacia atrás sobró una fila.
  const prevCursor = first && (after ? true : before ? more : false) ? encodeCursor(first) : null;
  await audit(ctx, "invoice.list", "Invoice", null, { status: f.status ?? null, overdue: !!f.overdue, count: rows.length, total: count, cursor: !!(after || before) });
  return {
    rows,
    total: count,
    pageSize,
    nextCursor,
    prevCursor,
    /** Facturado: emitidas, pagadas y abonadas del filtro, menos sus abonos (sin anuladas ni borradores). */
    billedRappen: (billed._sum.totalRappen ?? 0) - (creditedLive._sum.totalRappen ?? 0),
    /** Pendiente de cobro: emitidas del filtro menos lo ya cobrado y lo abonado de ellas. */
    openRappen: Math.max(0, (issued._sum.totalRappen ?? 0) - (paidOfIssued._sum.amountRappen ?? 0) - (creditOfIssued._sum.totalRappen ?? 0) + (creditOfIssued._sum.refundRappen ?? 0)),
  };
}

/** Cuántas facturas quedan por cerrar (borradores y emitidas sin cobrar), sin límite. */
export async function openInvoiceCount(ctx: Ctx) {
  assertCan(ctx, "billing.view");
  return db.invoice.count({ where: { clinicId: ctx.clinicId, status: { in: ["DRAFT", "ISSUED"] } } });
}

export async function getInvoice(ctx: Ctx, id: string) {
  assertCan(ctx, "billing.view");
  const inv = await db.invoice.findFirst({
    where: { id, clinicId: ctx.clinicId },
    include: {
      lines: { include: { creditNoteLines: { select: { quantity: true } } } }, payments: true, patient: true,
      provider: { select: { id: true, name: true, gln: true } }, appointment: { include: { practitioner: true, service: true } }, clinic: true,
      creditNotes: { orderBy: { issuedAt: "asc" }, select: { id: true, number: true, issuedAt: true, totalRappen: true, refundRappen: true, refundMethod: true } },
    },
  });
  if (!inv) throw new NotFoundError("Factura");
  await audit(ctx, "invoice.view", "Invoice", id, { patientId: inv.patientId });
  const lines = inv.lines.map(({ creditNoteLines, ...l }) => ({ ...l, creditedQuantity: hundredths(creditNoteLines.reduce((q, c) => q + toHundredths(c.quantity), 0)) }));
  return {
    ...inv, lines, cancelReason: decryptOpt(inv.cancelReason), billedInsurer: decryptOpt(inv.billedInsurer),
    totals: invoiceTotals(inv.lines.map((l) => ({ ...l, quantity: Number(l.quantity) }))),
    balance: invoiceBalance(inv),
  };
}

/** Cantidad con 2 decimales → centésimas enteras (para comparar sin errores de coma flotante). */
const toHundredths = (q: Prisma.Decimal | number) => Math.round(Number(q) * 100);
const hundredths = (h: number) => h / 100;

/**
 * Lo que debe la paciente: total − abonado − (cobrado − devuelto). Abonos y devoluciones salen de los abonos
 * (notas de crédito); una factura emitida nunca cambia su total.
 */
export function invoiceBalance(inv: { totalRappen: number; payments: { amountRappen: number }[]; creditNotes: { totalRappen: number; refundRappen: number }[] }) {
  const paid = inv.payments.reduce((s, p) => s + p.amountRappen, 0);
  const credited = inv.creditNotes.reduce((s, c) => s + c.totalRappen, 0);
  const refunded = inv.creditNotes.reduce((s, c) => s + c.refundRappen, 0);
  return { paid, credited, refunded, due: inv.totalRappen - credited - (paid - refunded) };
}

export async function listPatientInvoices(ctx: Ctx, patientId: string) {
  assertCan(ctx, "billing.view");
  const rows = await db.invoice.findMany({ where: { patientId, clinicId: ctx.clinicId }, orderBy: { createdAt: "desc" } });
  await audit(ctx, "invoice.list_patient", "Patient", patientId, { count: rows.length });
  return rows;
}

export async function invoiceForAppointment(ctx: Ctx, appointmentId: string) {
  assertCan(ctx, "billing.view");
  const inv = await db.invoice.findFirst({ where: { appointmentId, clinicId: ctx.clinicId } });
  if (inv) await audit(ctx, "invoice.view_appointment", "Invoice", inv.id, { patientId: inv.patientId });
  return inv ? { ...inv, cancelReason: decryptOpt(inv.cancelReason) } : null;
}

/**
 * Reacción a «appointment.completed»: crea la factura en borrador con el servicio.
 * Corre dentro de la transacción de la agenda. Es idempotente: si ya hay factura, no duplica.
 */
export async function onAppointmentCompleted(tx: Tx, ctx: Ctx, e: DomainEvents["appointment.completed"]) {
  const existing = await tx.invoice.findUnique({ where: { appointmentId: e.appointmentId } });
  if (existing) return;
  // El IVA del tratamiento estético depende de quién lo hace (src/lib/vat.ts), no de quién factura.
  const performer = await tx.user.findUnique({ where: { id: e.practitionerId }, select: { role: true, gln: true, glnVerifiedAt: true } });
  // Un centro no inscrito en el IVA lo factura todo sin IVA.
  const vatRegistered = await clinicVatRegistered(ctx.clinicId, tx);
  const vatRateBp = vatRegistered ? serviceVatRateBp(e.service, performer) : 0;
  // «Asistencia sanitaria curativa» es un dato de salud: solo en la edición médica y en un centro inscrito en el IVA
  // (mismo criterio que la casilla de caja). En un salón o un centro sin IVA todo va al 0 % y la marca sería falsa
  // (revisión PR 37, C1). Solo un servicio clasificado expresamente como curativo la marca (revisión fiscal PR 26/27).
  const curative = ctx.edition === "MEDICAL" && vatRegistered && vatRateBp === 0 && e.service.vatRule === "CURATIVE";
  const t = invoiceTotals([{ quantity: 1, unitPriceRappen: e.service.priceRappen, vatRateBp }]);
  const inv = await tx.invoice.create({
    data: {
      clinicId: ctx.clinicId,
      patientId: e.patientId,
      appointmentId: e.appointmentId,
      providerId: e.practitionerId,
      serviceDate: swissDay(e.startsAt),
      billingType: e.service.billingType,
      subtotalRappen: t.subtotal,
      vatRappen: t.vat,
      totalRappen: t.total,
      lines: {
        create: {
          description: e.service.name,
          quantity: 1,
          unitPriceRappen: e.service.priceRappen,
          vatRateBp,
          // Solo un servicio clasificado expresamente como curativo marca la línea (revisión fiscal PR 26); un
          // «sin IVA fijo» no basta. Lo estético del médico sale al 0 % por la regla AESTHETIC sin marca.
          curative,
          tardocCode: e.service.tardocCode,
          lineTotalRappen: e.service.priceRappen,
        },
      },
    },
  });
  await audit(ctx, "invoice.create", "Invoice", inv.id, { from: "appointment.completed", vatRateBp, curative }, tx);
}

export async function exportBilling(ctx: Ctx, patientId: string) {
  assertCan(ctx, "billing.view");
  const rows = await db.invoice.findMany({ where: { patientId, clinicId: ctx.clinicId }, include: { lines: true, payments: true, creditNotes: { include: { lines: true } } } });
  await audit(ctx, "invoice.export", "Patient", patientId, { count: rows.length });
  return rows.map((r) => ({
    ...r, cancelReason: decryptOpt(r.cancelReason),
    creditNotes: r.creditNotes.map((c) => ({ ...c, reason: decrypt(c.reason) })),
    billedInsurer: decryptOpt(r.billedInsurer), billedInsuranceNumber: decryptOpt(r.billedInsuranceNumber), billedAhvNumber: decryptOpt(r.billedAhvNumber),
  }));
}

export async function createInvoice(ctx: Ctx, patientId: string, billingType: BillingType = "PRIVATE") {
  assertCan(ctx, "billing.edit");
  if (billingType === "TARDOC" && ctx.edition !== "MEDICAL") throw new BusinessError("Esta edición no factura por TARDOC");
  await assertPatient(ctx, patientId);
  if (billingType === "TARDOC" && !(await billsBasicInsurance(ctx, patientId))) {
    throw new BusinessError("Para facturar por TARDOC marca en la ficha que factura al seguro básico y completa caja y AVS");
  }
  const inv = await db.invoice.create({ data: { clinicId: ctx.clinicId, patientId, billingType } });
  await audit(ctx, "invoice.create", "Invoice", inv.id);
  return inv;
}

async function draft(ctx: Ctx, id: string) {
  const inv = await db.invoice.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!inv) throw new NotFoundError("Factura");
  if (inv.status !== "DRAFT") throw new BusinessError("Solo se pueden cambiar facturas en borrador");
  return inv;
}

/**
 * Bloquea la factura (SELECT … FOR UPDATE) dentro de la transacción y comprueba que sigue en borrador.
 * Emitir y cambiar líneas pasan siempre por aquí: si dos personas lo hacen a la vez, una espera a la otra.
 */
async function lockDraft(tx: Tx, ctx: Ctx, id: string) {
  const rows = await tx.$queryRaw<{ status: string }[]>`SELECT "status"::text AS status FROM "Invoice" WHERE "id" = ${id} AND "clinicId" = ${ctx.clinicId} FOR UPDATE`;
  if (!rows.length) throw new NotFoundError("Factura");
  if (rows[0].status !== "DRAFT") throw new BusinessError("Solo se pueden cambiar facturas en borrador");
}

async function recompute(tx: Tx, invoiceId: string) {
  const lines = await tx.invoiceLine.findMany({ where: { invoiceId } });
  const t = invoiceTotals(lines.map((l) => ({ ...l, quantity: Number(l.quantity) })));
  if (t.total > MAX_INVOICE_RAPPEN) throw new BusinessError("El total de la factura supera el máximo de 1 000 000 CHF");
  await tx.invoice.update({
    where: { id: invoiceId },
    data: { subtotalRappen: t.subtotal, vatRappen: t.vat, totalRappen: t.total },
  });
}

const MAX_LINE_RAPPEN = 50_000_000; // 500 000 CHF por línea
const MAX_INVOICE_RAPPEN = 100_000_000; // 1 000 000 CHF por factura (muy por debajo del límite int4)

export async function addLine(
  ctx: Ctx,
  invoiceId: string,
  line: {
    description: string; quantity: number; unitPriceRappen: number; vatRateBp: number; tardocCode?: string | null;
    kind?: InvoiceLineKind; curative?: boolean; discountBp?: number;
  },
) {
  assertCan(ctx, "billing.edit");
  if (!line.description.trim()) throw new BusinessError("Falta la descripción");
  if (!Number.isFinite(line.quantity) || !(line.quantity > 0) || line.quantity > 10_000) throw new BusinessError("La cantidad debe ser un número mayor que cero");
  // La cantidad se guarda con 2 decimales: con más, la línea impresa no cuadraría con su importe.
  if (Math.abs(line.quantity * 100 - Math.round(line.quantity * 100)) > 1e-9) throw new BusinessError("La cantidad admite como mucho 2 decimales");
  if (!Number.isInteger(line.unitPriceRappen) || line.unitPriceRappen < 0) throw new BusinessError("Precio no válido");
  // Ronda de 117 pruebas, 68: una línea de 0 CHF casi siempre es un precio olvidado.
  if (line.unitPriceRappen === 0) throw new BusinessError("Falta el precio: una línea de 0 CHF no se factura (si es un regalo, no hace falta ponerlo en la factura)");
  if (!(SWISS_VAT_RATES_BP as readonly number[]).includes(line.vatRateBp)) throw new BusinessError("Tipo de IVA no válido en Suiza");
  // Un centro no inscrito en el IVA no puede cobrar IVA: la línea va sin IVA (la base lo comprueba también).
  const vatRegistered = await clinicVatRegistered(ctx.clinicId);
  if (!vatRegistered) line = { ...line, vatRateBp: 0 };
  const kind: InvoiceLineKind = line.kind ?? "SERVICE";
  if (kind !== "SERVICE" && kind !== "PRODUCT") throw new BusinessError("Tipo de línea no válido");
  if (vatRegistered && kind === "PRODUCT" && line.vatRateBp === 0) throw new BusinessError(PRODUCT_NEVER_ZERO_VAT);
  // «Curativa» solo existe en un tratamiento sin IVA; en cualquier otra línea no significa nada.
  if (line.curative && (kind !== "SERVICE" || line.vatRateBp !== 0)) throw new BusinessError("«Asistencia sanitaria curativa» solo se marca en un tratamiento sin IVA");
  if (line.curative && (ctx.edition !== "MEDICAL" || !vatRegistered)) throw new BusinessError("«Asistencia sanitaria curativa» solo se marca en una clínica inscrita en el IVA");
  const curative = !!line.curative;
  // Descuento (ronda de pruebas 76): por línea, en %, para que el IVA se calcule sobre lo rebajado en cada tipo.
  const discountBp = line.discountBp ?? 0;
  if (!Number.isInteger(discountBp) || discountBp < 0 || discountBp >= 10000) throw new BusinessError("Descuento no válido: entre 0 y 99,99 %");
  if (discountBp && line.tardocCode) throw new BusinessError("Una prestación TARDOC no lleva descuento: su precio lo fija la tarifa");
  line = { ...line, discountBp };
  const net = lineNet(line);
  if (net <= 0) throw new BusinessError("Con ese descuento la línea queda a 0 CHF");
  if (line.unitPriceRappen > MAX_LINE_RAPPEN || net > MAX_LINE_RAPPEN) throw new BusinessError("Importe demasiado alto para una línea (máximo 500 000 CHF)");
  await db.$transaction(async (tx) => {
    await lockDraft(tx, ctx, invoiceId);
    if (discountBp && (await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { billingType: true } })).billingType === "TARDOC") {
      throw new BusinessError("Una factura TARDOC no lleva descuentos: su precio lo fija la tarifa");
    }
    // Aviso temprano (la regla de verdad se aplica al emitir, también en la base): línea sin IVA en un centro
    // inscrito, con el tratamiento ya asignado a alguien que no es profesional sanitario.
    if (vatRegistered && line.vatRateBp === 0) {
      const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { billingType: true, provider: { select: { role: true, gln: true, glnVerifiedAt: true, clinicId: true } } } });
      if (inv.billingType === "PRIVATE" && inv.provider) {
        if (!isHealthProfessional(inv.provider, ctx.clinicId)) throw new BusinessError(ZERO_VAT_NEEDS_HEALTH_PROFESSIONAL);
        if (!isPhysicianOf(inv.provider, ctx.clinicId) && !curative) throw new BusinessError(NURSE_ZERO_VAT_NEEDS_CURATIVE);
      }
    }
    const created = await tx.invoiceLine.create({ data: { ...line, kind, curative, invoiceId, lineTotalRappen: net } });
    await recompute(tx, invoiceId);
    // Quién puso el 0 % y con qué justificación queda en el registro (revisión fiscal PR 24, R3).
    await audit(ctx, "invoice.line.add", "Invoice", invoiceId, { lineId: created.id, vatRateBp: line.vatRateBp, kind, curative, discountBp }, tx);
  });
}

export async function removeLine(ctx: Ctx, invoiceId: string, lineId: string) {
  assertCan(ctx, "billing.edit");
  await db.$transaction(async (tx) => {
    await lockDraft(tx, ctx, invoiceId);
    await tx.invoiceLine.deleteMany({ where: { id: lineId, invoiceId } });
    await recompute(tx, invoiceId);
  });
}

/** Profesionales que pueden constar como quien hizo el tratamiento (no recepción). */
export async function listProviders(ctx: Ctx) {
  assertCan(ctx, "billing.view");
  // En la clínica médica, dirección sin GLN es gerencia: no trata. En un salón, la dueña sí puede trabajar.
  return db.user.findMany({
    where: {
      clinicId: ctx.clinicId, active: true,
      OR: [{ role: { in: ["DOCTOR", "NURSE", "THERAPIST"] } }, { role: "OWNER", ...(ctx.edition === "MEDICAL" ? { gln: { not: null }, glnVerifiedAt: { gt: new Date(Date.now() - GLN_VERIFICATION_VALID_MS) } } : {}) }],
    },
    select: { id: true, name: true, role: true, gln: true },
    orderBy: { name: "asc" },
  });
}

/**
 * Borrador sin cita: fecha de la prestación y profesional que hizo el tratamiento (art. 26 al. 2 LIVA).
 * En las facturas de una cita los dos vienen de la cita y no se cambian aquí.
 */
export async function setInvoiceService(ctx: Ctx, invoiceId: string, input: { serviceDate: string; providerId: string | null }) {
  assertCan(ctx, "billing.edit");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.serviceDate)) throw new BusinessError("Fecha del tratamiento no válida");
  const serviceDate = new Date(`${input.serviceDate}T00:00:00Z`);
  if (Number.isNaN(serviceDate.getTime()) || serviceDate > swissDay(new Date())) throw new BusinessError("La fecha del tratamiento no puede ser futura");
  if (input.providerId) {
    const ok = await db.user.count({ where: { id: input.providerId, clinicId: ctx.clinicId, active: true, role: { in: ["OWNER", "DOCTOR", "NURSE", "THERAPIST"] } } });
    if (!ok) throw new BusinessError("Elige un profesional de la clínica");
  }
  await db.$transaction(async (tx) => {
    await lockDraft(tx, ctx, invoiceId);
    const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    if (inv.appointmentId) throw new BusinessError("La fecha y el profesional de esta factura vienen de la cita");
    await tx.invoice.update({ where: { id: invoiceId }, data: { serviceDate, providerId: input.providerId } });
    await audit(ctx, "invoice.service", "Invoice", invoiceId, { providerId: input.providerId }, tx);
  });
}

/**
 * Idioma de la factura impresa (S3): por defecto el del cantón; en cantones bilingües o para una paciente de
 * otra lengua se elige en el borrador. Se copia al emitir y ya no cambia.
 */
export async function setInvoiceLanguage(ctx: Ctx, invoiceId: string, language: InvoiceLanguage | null) {
  assertCan(ctx, "billing.edit");
  if (language !== null && !isInvoiceLanguage(language)) throw new BusinessError("Idioma no válido");
  await db.$transaction(async (tx) => {
    await lockDraft(tx, ctx, invoiceId);
    await tx.invoice.update({ where: { id: invoiceId }, data: { language } });
    await audit(ctx, "invoice.language", "Invoice", invoiceId, { language }, tx);
  });
}

/**
 * Emitir: asigna número correlativo por año (sin huecos) y, si es TARDOC, la envía al conector.
 * Todo se comprueba DENTRO de la transacción con la factura bloqueada (FOR UPDATE): nadie puede añadir
 * una línea entre la comprobación y la emisión (revisión fiscal M3).
 */
export async function issueInvoice(ctx: Ctx, id: string) {
  assertCan(ctx, "billing.edit");
  await draft(ctx, id);
  const issuer = await clinicIssuer(ctx);
  const year = swissYear(new Date());

  const issued = await db.$transaction(async (tx) => {
    await lockDraft(tx, ctx, id);
    const full = await tx.invoice.findUniqueOrThrow({
      where: { id },
      include: { lines: true, patient: true, provider: true, appointment: { include: { practitioner: true } } },
    });
    if (full.lines.length === 0) throw new BusinessError("La factura no tiene líneas");
    // Quien hizo el tratamiento (nunca quien emite): el de la cita o el elegido en el borrador.
    const provider = full.provider ?? full.appointment?.practitioner ?? null;

    // TARDOC: se valida ANTES de numerar, para no dejar facturas emitidas que la caja rechazaría.
    if (full.billingType === "TARDOC") {
      if (!provider) throw new BusinessError("Indica el profesional que hizo el tratamiento");
      const errors = validateTardoc({ invoice: full, patient: full.patient, provider });
      if (errors.length) throw new BusinessError(errors.join(". "));
    }

    // Factura válida (art. 26 LIVA y QR-factura): quién factura, a quién, IVA, fecha, vencimiento y referencia.
    if (full.lines.some((l) => l.vatRateBp > 0) && !(issuer.vatRegistered && issuer.vatNumber)) {
      throw new BusinessError("Este centro no está inscrito en el IVA y la factura tiene líneas con IVA: quítalas y vuelve a añadirlas (irán sin IVA), o pon el nº de IVA en Ajustes › Facturación");
    }
    // IVA 0 % solo en asistencia sanitaria (médico o enfermería). La base lo comprueba también al emitir.
    if (issuer.vatRegistered && full.lines.some((l) => l.kind === "PRODUCT" && l.vatRateBp === 0)) throw new BusinessError(PRODUCT_NEVER_ZERO_VAT);
    if (full.billingType === "PRIVATE" && issuer.vatRegistered && full.lines.some((l) => l.vatRateBp === 0)) {
      if (!isHealthProfessional(provider, ctx.clinicId)) throw new BusinessError(ZERO_VAT_NEEDS_HEALTH_PROFESSIONAL);
      if (!isPhysicianOf(provider, ctx.clinicId) && full.lines.some((l) => l.vatRateBp === 0 && !l.curative)) throw new BusinessError(NURSE_ZERO_VAT_NEEDS_CURATIVE);
    }
    const totals = invoiceTotals(full.lines.map((l) => ({ ...l, quantity: Number(l.quantity) })));
    if (totals.total <= 0) throw new BusinessError("Una factura de 0 CHF no se emite: quita la factura o añade el importe");
    if (totals.total > MAX_INVOICE_RAPPEN) throw new BusinessError("El total de la factura supera el máximo de 1 000 000 CHF");
    const debtor = await billingAddress(full.patientId, tx);
    // Hasta 400 CHF basta un tique sin destinatario (art. 26 al. 3 LIVA + art. 57 OIVA); por encima, su dirección.
    if (!debtor.address && totals.total > 40_000) {
      throw new BusinessError("Falta la dirección completa de la paciente (calle, código postal y población) para una factura de más de 400 CHF");
    }
    // Fecha de la prestación (art. 26 al. 2 d LIVA): la de la cita, la indicada en el borrador o, si no, hoy.
    const serviceDate = full.serviceDate ?? swissDay(new Date());

    const counter = await tx.invoiceCounter.upsert({
      where: { clinicId_year: { clinicId: ctx.clinicId, year } },
      create: { clinicId: ctx.clinicId, year, last: 1 },
      update: { last: { increment: 1 } },
    });
    const number = `${year}-${String(counter.last).padStart(5, "0")}`;
    // TARDOC: copia de los datos de seguro con los que se emite (la ficha puede cambiar después).
    const billed = full.billingType === "TARDOC" ? await billedInsuranceCopy(tx, full.patientId) : {};
    const issuedAt = new Date();
    const dueAt = new Date(issuedAt.getTime() + issuer.paymentTermDays * 86_400_000);
    const creditorSnapshot = {
      name: issuer.name, street: issuer.street, houseNumber: issuer.houseNumber, postalCode: issuer.postalCode, town: issuer.town,
      country: issuer.country, iban: issuer.iban, vatNumber: issuer.vatNumber, language: isInvoiceLanguage(full.language) ? full.language : invoiceLanguage(issuer.canton),
      provider: provider ? { name: provider.name, gln: provider.gln ?? null } : null,
    };
    const debtorSnapshot = { name: debtor.name, address: debtor.address };
    const out = await tx.invoice.update({
      where: { id },
      data: {
        status: "ISSUED", number, issuedAt, dueAt, paymentReference: referenceFor(issuer.iban, number).value,
        serviceDate, providerId: provider?.id ?? null,
        subtotalRappen: totals.subtotal, vatRappen: totals.vat, totalRappen: totals.total,
        creditorSnapshot, debtorSnapshot, ...billed,
      },
    });
    await audit(ctx, "invoice.issue", "Invoice", id, { number }, tx);
    return out;
  });

  if (issued.billingType === "TARDOC") {
    const full = await db.invoice.findUniqueOrThrow({ where: { id }, include: { lines: true, patient: true, provider: true } });
    const res = await tardocConnector().submit({ invoice: full, patient: billedPatient(full), provider: full.provider! });
    await db.invoice.update({ where: { id }, data: { externalRef: res.externalRef } });
    await audit(ctx, "invoice.tardoc_submit", "Invoice", id, res);
  }
  return issued;
}

export async function registerPayment(ctx: Ctx, invoiceId: string, method: PaymentMethod, amountRappen: number) {
  assertCan(ctx, "billing.edit");
  if (!Number.isInteger(amountRappen) || !(amountRappen > 0)) throw new BusinessError("El importe debe ser mayor que cero");
  await db.$transaction(async (tx) => {
    // Bloqueada: dos cobros a la vez no pueden superar el total.
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} AND "clinicId" = ${ctx.clinicId} FOR UPDATE`;
    if (!rows.length) throw new NotFoundError("Factura");
    const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { payments: true, creditNotes: true } });
    if (inv.status !== "ISSUED") throw new BusinessError("Solo se cobran facturas emitidas y pendientes");
    if (!PAYMENT_METHODS.includes(method)) throw new BusinessError("Forma de pago no válida");
    // Lo que queda por pagar ya descuenta los abonos (revisión fiscal PR 13: abonos, art. 41 LIVA).
    const { due } = invoiceBalance(inv);
    if (amountRappen > due) throw new BusinessError(`El cobro supera lo que queda por pagar (${chf(due)})`);
    await tx.payment.create({ data: { invoiceId, method, amountRappen, userId: ctx.userId } });
    if (amountRappen === due) await tx.invoice.update({ where: { id: invoiceId }, data: { status: "PAID" } });
    await audit(ctx, "invoice.payment", "Invoice", invoiceId, { method, amountRappen }, tx);
  });
}

/** Una factura emitida nunca se borra: se anula y queda en el registro. */
export async function cancelInvoice(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, "billing.edit");
  if (!reason.trim()) throw new BusinessError("Indica el motivo de la anulación");
  await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Invoice" WHERE "id" = ${id} AND "clinicId" = ${ctx.clinicId} FOR UPDATE`;
    if (!rows.length) throw new NotFoundError("Factura");
    const inv = await tx.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true, creditNotes: { select: { id: true } } } });
    if (inv.status === "CANCELLED") return;
    // R1: con cobros o abonos ya no se anula (la base lo impide también): se corrige con un abono.
    if (inv.status === "PAID" || inv.status === "CREDITED" || inv.payments.length || inv.creditNotes.length) {
      throw new BusinessError("Tiene cobros o abonos: corrígela con un abono (y la devolución, si ya se cobró)");
    }
    await tx.invoice.update({ where: { id }, data: { status: "CANCELLED", cancelReason: encryptOpt(reason.trim()) } });
    await audit(ctx, "invoice.cancel", "Invoice", id, { hasReason: true }, tx);
  });
}

/** Qué se abona: líneas de la factura con la cantidad, o «ALL» = todo lo que queda sin abonar. */
export type CreditSelection = "ALL" | { invoiceLineId: string; quantity: number }[];

/**
 * Abono (nota de crédito, art. 41 LIVA): corrige una factura emitida o cobrada sin tocarla. Documento propio con
 * número de su serie (C-AAAA-00001), referencia a la factura y lo abonado con el mismo precio e IVA. Si con el
 * abono queda cobrado de más, registra la devolución (y hay que decir cómo se devuelve). Todo dentro de una
 * transacción con la factura bloqueada; la base comprueba las mismas reglas (migración «abonos»).
 */
export async function creditInvoice(ctx: Ctx, invoiceId: string, input: { lines: CreditSelection; reason: string; refundMethod?: PaymentMethod | null }) {
  // Solo dirección: separar quien cobra de quien corrige (revisión fiscal PR 31, M3).
  assertCan(ctx, "billing.credit");
  const reason = input.reason.trim();
  if (!reason) throw new BusinessError("Indica el motivo del abono");
  if (reason.length > 500) throw new BusinessError("El motivo es demasiado largo (máximo 500 caracteres)");
  const refundMethod = input.refundMethod ?? null;
  if (refundMethod && !PAYMENT_METHODS.includes(refundMethod)) throw new BusinessError("Forma de devolución no válida");
  const year = swissYear(new Date());

  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} AND "clinicId" = ${ctx.clinicId} FOR UPDATE`;
    if (!rows.length) throw new NotFoundError("Factura");
    const inv = await tx.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { lines: { include: { creditNoteLines: { select: { quantity: true, lineTotalRappen: true } } } }, payments: true, creditNotes: true },
    });
    if (inv.status !== "ISSUED" && inv.status !== "PAID") throw new BusinessError("Solo se abonan facturas emitidas o cobradas");
    if (inv.billingType !== "PRIVATE") throw new BusinessError("Una factura TARDOC se corrige con la caja de enfermedad, no con un abono");

    // Lo que queda por abonar de cada línea, en centésimas.
    const left = new Map(inv.lines.map((l) => [l.id, toHundredths(l.quantity) - l.creditNoteLines.reduce((q, c) => q + toHundredths(c.quantity), 0)]));
    let wanted: { line: (typeof inv.lines)[number]; q: number }[];
    if (input.lines === "ALL") {
      wanted = inv.lines.filter((l) => left.get(l.id)! > 0).map((line) => ({ line, q: left.get(line.id)! }));
    } else {
      const seen = new Set<string>();
      wanted = [];
      for (const w of input.lines) {
        if (w.quantity === 0) continue;
        const line = inv.lines.find((l) => l.id === w.invoiceLineId);
        if (!line || seen.has(line.id)) throw new BusinessError("Línea no válida");
        seen.add(line.id);
        if (!Number.isFinite(w.quantity) || !(w.quantity > 0)) throw new BusinessError("La cantidad a abonar debe ser mayor que cero");
        if (Math.abs(w.quantity * 100 - Math.round(w.quantity * 100)) > 1e-9) throw new BusinessError("La cantidad admite como mucho 2 decimales");
        const q = Math.round(w.quantity * 100);
        if (q > left.get(line.id)!) throw new BusinessError(`No se puede abonar más de lo facturado en «${line.description}»`);
        wanted.push({ line, q });
      }
    }
    if (!wanted.length) throw new BusinessError(input.lines === "ALL" ? "Esta factura ya está abonada entera" : "Indica qué cantidad abonas de cada línea");

    const creditLines = wanted.map(({ line, q }) => {
      const quantity = hundredths(q);
      // Lo que deja a cero una línea lleva el RESTO de su importe, no el cálculo: con descuento o cantidades con
      // decimales, la suma de los redondeos parciales no da el importe de la línea (revisión PR 36, O2).
      if (q === left.get(line.id)) {
        const before = line.creditNoteLines.reduce((s, c) => s + c.lineTotalRappen, 0);
        return { invoiceLineId: line.id, description: line.description, quantity, unitPriceRappen: line.unitPriceRappen, vatRateBp: line.vatRateBp, discountBp: line.discountBp, lineTotalRappen: line.lineTotalRappen - before };
      }
      return { invoiceLineId: line.id, description: line.description, quantity, unitPriceRappen: line.unitPriceRappen, vatRateBp: line.vatRateBp, discountBp: line.discountBp, lineTotalRappen: lineNet({ quantity, unitPriceRappen: line.unitPriceRappen, vatRateBp: line.vatRateBp, discountBp: line.discountBp }) };
    });
    const prev = inv.creditNotes.reduce((a, c) => ({ sub: a.sub + c.subtotalRappen, vat: a.vat + c.vatRappen, total: a.total + c.totalRappen }), { sub: 0, vat: 0, total: 0 });
    const all = inv.lines.every((l) => left.get(l.id)! === (wanted.find((w) => w.line.id === l.id)?.q ?? 0));
    const subtotal = creditLines.reduce((s, l) => s + l.lineTotalRappen, 0);
    let vat: number, total: number;
    if (all) {
      // Lo último que queda: exactamente lo que falta para cuadrar con la factura (sin restos de redondeo).
      vat = inv.vatRappen - prev.vat;
      total = inv.totalRappen - prev.total;
    } else {
      const t = invoiceTotals(creditLines.map((l) => ({ ...l })));
      vat = t.vat;
      total = t.total;
      if (prev.total + total >= inv.totalRappen) throw new BusinessError("Con este abono se abonaría todo el total: abona la factura entera");
    }
    if (subtotal <= 0 || total <= 0 || vat < 0) throw new BusinessError("El abono tiene que ser de un importe mayor que cero");

    // Dinero: si tras el abono lo cobrado supera lo que se debe, se devuelve la diferencia.
    const { paid, refunded } = invoiceBalance(inv);
    const dueAfter = inv.totalRappen - prev.total - total;
    const refund = Math.max(0, paid - refunded - dueAfter);
    if (refund > 0 && !refundMethod) throw new BusinessError(`Ya se había cobrado: hay que devolver ${chf(refund)} a la paciente. Indica cómo se devuelve`);

    const counter = await tx.creditNoteCounter.upsert({
      where: { clinicId_year: { clinicId: ctx.clinicId, year } },
      create: { clinicId: ctx.clinicId, year, last: 1 },
      update: { last: { increment: 1 } },
    });
    const number = `C-${year}-${String(counter.last).padStart(5, "0")}`;
    const note = await tx.creditNote.create({
      data: {
        clinicId: ctx.clinicId, invoiceId, number, reason: encrypt(reason), subtotalRappen: subtotal, vatRappen: vat, totalRappen: total,
        refundRappen: refund, refundMethod: refund > 0 ? refundMethod : null, userId: ctx.userId,
        lines: { create: creditLines },
      },
    });
    if (dueAfter === 0) await tx.invoice.update({ where: { id: invoiceId }, data: { status: "CREDITED" } });
    else if (inv.status === "ISSUED" && paid - refunded - refund === dueAfter) await tx.invoice.update({ where: { id: invoiceId }, data: { status: "PAID" } });
    // El motivo no va al registro (puede contener datos de salud): está cifrado en el abono.
    await audit(ctx, "invoice.credit", "Invoice", invoiceId, { creditNoteId: note.id, number, totalRappen: total, refundRappen: refund, full: dueAfter === 0 }, tx);
    return note;
  });
}

/** Un abono con su factura (para verlo e imprimirlo), con el IVA por tipo tal como lo comprueba la base. */
export async function getCreditNote(ctx: Ctx, invoiceId: string, creditNoteId: string) {
  assertCan(ctx, "billing.view");
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId, invoiceId, clinicId: ctx.clinicId },
    include: {
      lines: true,
      invoice: {
        select: {
          id: true, number: true, issuedAt: true, serviceDate: true, patientId: true, creditorSnapshot: true, debtorSnapshot: true, totalRappen: true,
          lines: { select: { quantity: true, unitPriceRappen: true, vatRateBp: true, discountBp: true, lineTotalRappen: true } },
          creditNotes: { select: { id: true, number: true, totalRappen: true, lines: { select: { quantity: true, unitPriceRappen: true, vatRateBp: true, discountBp: true, lineTotalRappen: true } } } },
        },
      },
    },
  });
  if (!note) throw new NotFoundError("Abono");
  await audit(ctx, "invoice.credit.view", "Invoice", invoiceId, { creditNoteId, patientId: note.invoice.patientId });
  const own = invoiceTotals(note.lines.map((l) => ({ ...l, quantity: Number(l.quantity) })));
  // El último abono (el que deja la factura a cero) lleva, por tipo, el IVA facturado menos el ya abonado (M1, R2).
  const others = note.invoice.creditNotes.filter((c) => c.id !== note.id);
  const isFinal = others.every((c) => c.number < note.number) && others.reduce((s, c) => s + c.totalRappen, 0) + note.totalRappen === note.invoice.totalRappen;
  let vatBreakdown = own.vatBreakdown;
  if (isFinal) {
    const billed = invoiceTotals(note.invoice.lines.map((l) => ({ ...l, quantity: Number(l.quantity) }))).vatBreakdown;
    const before = others.flatMap((c) => invoiceTotals(c.lines.map((l) => ({ ...l, quantity: Number(l.quantity) }))).vatBreakdown);
    vatBreakdown = own.vatBreakdown.map((b) => ({
      ...b,
      vatRappen: (billed.find((x) => x.rateBp === b.rateBp)?.vatRappen ?? 0) - before.filter((x) => x.rateBp === b.rateBp).reduce((s, x) => s + x.vatRappen, 0),
    }));
  }
  const { invoice, ...rest } = note;
  return { ...rest, invoice: { id: invoice.id, number: invoice.number, issuedAt: invoice.issuedAt, serviceDate: invoice.serviceDate, creditorSnapshot: invoice.creditorSnapshot, debtorSnapshot: invoice.debtorSnapshot }, reason: decrypt(note.reason), vatBreakdown };
}

/** Cierre de caja del día: cobros por método, menos lo devuelto con abonos ese día. */
export async function dailyCash(ctx: Ctx, day: Date) {
  assertCan(ctx, "billing.view");
  // Día en hora de Zúrich, sin depender de la TZ del proceso (revisión PR 37, C2).
  const d = isoDay(day);
  const from = zurichDayStart(d);
  const to = zurichDayStart(nextIsoDay(d));
  const [payments, refunds] = await Promise.all([
    db.payment.findMany({ where: { receivedAt: { gte: from, lt: to }, invoice: { clinicId: ctx.clinicId } } }),
    db.creditNote.findMany({ where: { clinicId: ctx.clinicId, issuedAt: { gte: from, lt: to }, refundRappen: { gt: 0 } }, select: { refundRappen: true, refundMethod: true } }),
  ]);
  const byMethod: Record<string, number> = {};
  for (const p of payments) byMethod[p.method] = (byMethod[p.method] ?? 0) + p.amountRappen;
  for (const r of refunds) if (r.refundMethod) byMethod[r.refundMethod] = (byMethod[r.refundMethod] ?? 0) - r.refundRappen;
  const refundedRappen = refunds.reduce((s, r) => s + r.refundRappen, 0);
  return { byMethod, total: payments.reduce((s, p) => s + p.amountRappen, 0) - refundedRappen, count: payments.length, refundedRappen };
}

/** Para el fin de conservación: pacientes con una factura creada o emitida, o un pago recibido, desde `since`. */
export async function patientsWithActivitySince(clinicId: string, since: Date): Promise<string[]> {
  const rows = await db.invoice.findMany({
    where: { clinicId, OR: [{ createdAt: { gte: since } }, { issuedAt: { gte: since } }, { payments: { some: { receivedAt: { gte: since } } } }, { creditNotes: { some: { issuedAt: { gte: since } } } }] },
    select: { patientId: true },
    distinct: ["patientId"],
  });
  return rows.map((r) => r.patientId);
}

/** Caja, nº de asegurado y AVS de la ficha en el momento de emitir, cifrados para guardarlos en la factura. */
async function billedInsuranceCopy(tx: Tx, patientId: string) {
  const p = await insuranceForInvoice(patientId, tx);
  return { billedInsurer: encryptOpt(p.insurer), billedInsuranceNumber: encryptOpt(p.insuranceNumber), billedAhvNumber: encryptOpt(p.ahvNumber) };
}

/** Lo que recibe el conector: los datos de seguro de la FACTURA, no los actuales de la ficha. */
function billedPatient<T extends { patient: Patient; billedInsurer: string | null; billedInsuranceNumber: string | null; billedAhvNumber: string | null }>(full: T): Patient {
  return { ...full.patient, basicInsurance: true, insurer: decryptOpt(full.billedInsurer), insuranceNumber: full.billedInsuranceNumber, ahvNumber: full.billedAhvNumber };
}
